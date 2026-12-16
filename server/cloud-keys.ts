// The cloud engine's keys: one file per provider in `<PASEO_HOME>/dictation/cloud/<provider>.key`, mode 0600 in a
// 0700 folder. Read only to open a stream. Never sent to a client, never logged, never in an error (AGENTS.md
// "The cloud engine").
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,39}$/;
/** One line of printable characters, no spaces: what an API key looks like. Checked without quoting it back. */
const KEY_SHAPE = /^[\x21-\x7e]{8,4096}$/;

/** The key, trimmed, if it has a key's shape; the error never quotes it. */
export function keyShape(key: string): string {
  const value = key.trim();
  if (!KEY_SHAPE.test(value)) throw new Error("That doesn't look like an API key: one line, no spaces, 8 to 4096 characters.");
  return value;
}

export class CloudKeys {
  readonly dir: string;
  private readonly known = new Set<string>();

  constructor(root: string) {
    this.dir = join(root, "cloud");
  }

  private file(provider: string): string {
    if (!PROVIDER_ID.test(provider)) throw new Error("That provider id isn't valid.");
    return join(this.dir, `${provider}.key`);
  }

  /** Which of these providers have a key on disk (read once at start; kept current by set and clear). */
  async load(providers: string[]): Promise<void> {
    for (const provider of providers) {
      if (await stat(this.file(provider)).then((info) => info.isFile(), () => false)) this.known.add(provider);
    }
  }

  has(provider: string): boolean {
    return this.known.has(provider);
  }

  async read(provider: string): Promise<string> {
    return (await readFile(this.file(provider), "utf8")).trim();
  }

  /** Writes the key atomically, 0600 from the first byte. */
  async set(provider: string, key: string): Promise<void> {
    const value = keyShape(key);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = this.file(provider);
    const tmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
    const handle = await open(tmp, "w", 0o600);
    try {
      await handle.writeFile(`${value}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, target);
    this.known.add(provider);
  }

  async clear(provider: string): Promise<void> {
    await rm(this.file(provider), { force: true });
    this.known.delete(provider);
  }
}

/** A key from a file an agent names (dictation_settings): a regular file of one line, never quoted in an error. */
export async function readKeyFile(path: string): Promise<string> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new Error("That key file doesn't exist or isn't a file.");
  if (info.size > 8192) throw new Error("That key file is too big to be one API key.");
  return (await readFile(path, "utf8")).trim();
}
