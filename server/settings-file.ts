// The plugin's own settings on this host: one JSON object in `<PASEO_HOME>/dictation/settings.json`.
// Every caller (Transcribe on, and later the model, language and buttons) goes through here, so a write never drops
// keys another caller owns: read, merge the patch, then write atomically (tmp, fsync, rename, fsync the folder).
// Writes to one file run one at a time in this process (even through separate SettingsFile objects), so two updates
// never race to lose each other's keys.
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export type SettingsValues = Record<string, unknown>;

/** One queue per file path, shared by every SettingsFile in the process. */
const queues = new Map<string, Promise<unknown>>();

export class SettingsFile {
  readonly path: string;

  constructor(path: string) {
    this.path = resolve(path);
  }

  /** Every saved key, known or not. A missing or unreadable file reads as {}. */
  async read(): Promise<SettingsValues> {
    return (await this.load()).values;
  }

  /** Merges `patch` over what's saved (keys set to undefined are removed) and returns the result. */
  update(patch: SettingsValues): Promise<SettingsValues> {
    const run = (queues.get(this.path) ?? Promise.resolve()).then(async () => {
      const { values, broken } = await this.load();
      // A file that isn't valid JSON is kept beside the new one, never silently overwritten.
      if (broken !== null) await this.writeAtomic(`${this.path}.unreadable-${Date.now()}`, broken);
      const next: SettingsValues = { ...values };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
      await this.writeAtomic(this.path, `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
    const settled = run.catch(() => undefined);
    queues.set(this.path, settled);
    void settled.then(() => { if (queues.get(this.path) === settled) queues.delete(this.path); });
    return run;
  }

  private async load(): Promise<{ values: SettingsValues; broken: string | null }> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch {
      return { values: {}, broken: null };
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { values: parsed as SettingsValues, broken: null };
    } catch { /* fall through */ }
    return { values: {}, broken: raw };
  }

  private async writeAtomic(path: string, content: string): Promise<void> {
    const dir = dirname(path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const handle = await open(temp, "w", 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
    try {
      const folder = await open(dir, "r");
      try { await folder.sync(); } finally { await folder.close(); }
    } catch { /* not every platform can fsync a folder */ }
  }
}
