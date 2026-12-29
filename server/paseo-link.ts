// "Use for Paseo's dictation": points Paseo's own dictation provider at this plugin's local endpoint, and back.
//
// The only place this plugin writes Paseo's config, and only `features.dictation.stt` (AGENTS.md). Paseo's dictation
// must never stay pointed at an endpoint that can't answer, so the previous provider is restored when the switch is
// turned off, when the plugin stops, when the engine can't run, and on the next start after a crash.
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { modelLabel } from "./dictation-core/model.ts";
import { baseUrlFor, EndpointError, LOOPBACK, type Endpoint } from "./endpoint.ts";

/** Paseo's dictation provider as the daemon's config RPC reports it (an API key shows only as hasApiKey). */
export interface SttSetting {
  provider: string;
  model?: string;
  language?: string;
  baseUrl?: string;
  hasApiKey?: boolean;
  [key: string]: unknown;
}

/** The two config calls this needs, from the PaseoApi a handler, hook or tool receives. */
export interface ConfigApi {
  get(): Promise<{ config: { features?: { dictation?: { stt?: SttSetting } } } }>;
  patch(patch: { features: { dictation: { stt: Record<string, unknown> } } }): Promise<unknown>;
}

interface LinkFile {
  /** The person's (or an agent's) choice. Survives restarts. */
  wanted: boolean;
  /** Paseo's provider before ours, restored when we let go. Null when Paseo had none set. */
  previous: SttSetting | null;
  /** True while we believe Paseo points at us. */
  applied: boolean;
}

export interface LinkStatus {
  wanted: boolean;
  active: boolean;
  baseUrl: string;
  /** Why it's off or can't stay on, in words a person can act on. */
  problem: string | null;
  /** What Paseo's dictation goes back to when this is off. */
  previous: string | null;
}

export interface LinkPlan {
  on: boolean;
  /** Would anything change? */
  changes: boolean;
  summary: string;
  problem: string | null;
}

export interface PaseoLinkOptions {
  root: string;
  port: number;
  /** Why the engine can't transcribe right now, or null. */
  engineProblem: () => Promise<string | null>;
  /** Starts the local endpoint with this key; throws EndpointError with a sentence a person can act on. */
  listen: (key: string) => Promise<Endpoint>;
  log?: (message: string) => void;
  /** At most one background re-check per this long (each handler call offers one). */
  recheckMs?: number;
  now?: () => number;
}

const FILE = "paseo-link.json";
const KEY_FILE = "endpoint.key";
const AUDIT_FILE = "audit.jsonl";

export function isOurs(stt: SttSetting | undefined, baseUrl: string): boolean {
  return stt?.provider === "openai" && stt.baseUrl === baseUrl;
}

export function describeProvider(stt: SttSetting | null | undefined): string {
  if (!stt) return "Paseo's default";
  if (stt.provider === "local") return stt.model ? `Paseo's own ${modelLabel(stt.model)}` : "Paseo's own local model";
  if (stt.provider === "openai") return stt.baseUrl ? `an OpenAI-compatible service at ${stt.baseUrl}` : "OpenAI";
  return `the "${stt.provider}" provider`;
}

/** The patch that puts `previous` back. Fields we set and it didn't have are cleared (null). */
export function restorePatch(previous: SttSetting | null): Record<string, unknown> {
  if (!previous || previous.provider === "local") {
    return { provider: "local", model: previous?.model ?? null, language: previous?.language ?? null };
  }
  if (previous.provider === "openai") {
    // Its saved key (if any) was never overwritten: enabling refuses when there is one.
    return { provider: "openai", baseUrl: previous.baseUrl ?? null, apiKey: null, model: previous.model ?? null, language: previous.language ?? null };
  }
  return { provider: previous.provider };
}

/** The patch that points Paseo's dictation at us. The model and language stay what Paseo had. */
export function oursPatch(baseUrl: string, key: string, previous: SttSetting | null): Record<string, unknown> {
  return {
    provider: "openai",
    baseUrl,
    apiKey: key,
    model: previous?.provider === "local" && previous.model ? previous.model : "local",
    language: previous?.language ?? null,
  };
}

/** Why turning it on can't be undone cleanly, or null. */
export function refusal(current: SttSetting | undefined, baseUrl: string): string | null {
  if (current && !isOurs(current, baseUrl) && current.provider === "openai" && current.hasApiKey) {
    return "Paseo's dictation uses an OpenAI-compatible service with a saved key, and this plugin couldn't put that key back. Switch Paseo's dictation to a local model in Settings → Voice first.";
  }
  return null;
}

export class PaseoLink {
  private state: LinkFile = { wanted: false, previous: null, applied: false };
  private key = "";
  private endpoint: Endpoint | null = null;
  private problem: string | null = null;
  /** The last API a call brought. On Paseo 0.23 it's closed once that call returns. */
  private api: ConfigApi | null = null;
  /** The plugin's own API (Paseo 0.23), which outlives any call. */
  own: ConfigApi | null = null;
  private lastCheck = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly options: PaseoLinkOptions;
  readonly baseUrl: string;

  constructor(options: PaseoLinkOptions) {
    this.options = options;
    this.baseUrl = baseUrlFor(options.port);
  }

  private log(message: string) { this.options.log?.(message); }
  private now() { return (this.options.now ?? Date.now)(); }

  /** Runs one change at a time, so a stop can't race a toggle. */
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async load(): Promise<void> {
    await mkdir(this.options.root, { recursive: true, mode: 0o700 });
    try { this.state = { ...this.state, ...JSON.parse(await readFile(join(this.options.root, FILE), "utf8")) }; } catch { /* first run */ }
    try { this.key = (await readFile(join(this.options.root, KEY_FILE), "utf8")).trim(); } catch { /* made on first use */ }
    // After a crash Paseo may still point here: answer at once (the endpoint fails fast when the engine can't run)
    // until a handler call brings the Paseo API and the re-check restores or keeps it.
    if (this.state.wanted || this.state.applied) await this.listen().catch(() => undefined);
  }

  private async save(): Promise<void> {
    const path = join(this.options.root, FILE);
    await writeFile(`${path}.tmp`, JSON.stringify(this.state), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }

  private async ensureKey(): Promise<string> {
    if (this.key) return this.key;
    this.key = randomBytes(32).toString("hex");
    await writeFile(join(this.options.root, KEY_FILE), this.key, { mode: 0o600 });
    return this.key;
  }

  private async listen(): Promise<void> {
    if (this.endpoint) return;
    try {
      this.endpoint = await this.options.listen(await this.ensureKey());
      this.problem = null;
    } catch (error) {
      this.problem = error instanceof EndpointError ? error.message : `The local endpoint couldn't start: ${(error as Error).message}`;
      throw error;
    }
  }

  private async unlisten(): Promise<void> {
    const endpoint = this.endpoint;
    this.endpoint = null;
    await endpoint?.close();
  }

  /** The previous provider while Paseo points at us: the engine runs that model, with Paseo's current language. */
  modelSetting(current: SttSetting | undefined): SttSetting | undefined {
    if (!isOurs(current, this.baseUrl)) return current;
    const previous = this.state.previous ?? { provider: "local" };
    return { ...previous, ...(current?.language ? { language: current.language } : {}) };
  }

  /** It's on, or Paseo still points here: worth re-checking on a timer. */
  get engaged(): boolean { return this.state.wanted || this.state.applied; }

  status(): LinkStatus {
    return {
      wanted: this.state.wanted,
      active: this.state.applied,
      baseUrl: this.baseUrl,
      problem: this.problem,
      previous: this.state.wanted || this.state.applied ? describeProvider(this.state.previous) : null,
    };
  }

  /** What turning it on or off would do, without doing it. */
  async plan(on: boolean, api: ConfigApi): Promise<LinkPlan> {
    const current = (await api.get()).config.features?.dictation?.stt;
    if (on) {
      const problem = refusal(current, this.baseUrl) ?? (await this.options.engineProblem());
      const changes = !isOurs(current, this.baseUrl) || !this.state.wanted;
      return {
        on,
        changes: changes && !problem,
        problem,
        summary: problem
          ? `Can't turn it on: ${problem}`
          : isOurs(current, this.baseUrl)
            ? "Paseo's dictation already uses this plugin's engine."
            : `Paseo's dictation (on every device, the phone apps too) will use this plugin's local engine through ${this.baseUrl}, instead of ${describeProvider(current)}. Every recording is saved here. Turning it off puts ${describeProvider(current)} back.`,
      };
    }
    const ours = isOurs(current, this.baseUrl);
    return {
      on,
      changes: ours || this.state.wanted,
      problem: null,
      summary: ours
        ? `Paseo's dictation goes back to ${describeProvider(this.state.previous)}.`
        : this.state.wanted ? "It's on but Paseo doesn't point here right now; this only turns it off." : "It's already off.",
    };
  }

  /** Turns it on or off. Throws with a sentence a person can act on when it can't. */
  set(on: boolean, api: ConfigApi, audit?: { by: string }): Promise<LinkStatus> {
    this.api = api;
    return this.serial(async () => {
      if (on) await this.enable(api);
      else {
        this.state.wanted = false;
        await this.save();
        await this.release(api);
        this.problem = null;
      }
      if (audit) await this.audit({ action: on ? "on" : "off", by: audit.by });
      return this.status();
    });
  }

  private async enable(api: ConfigApi): Promise<void> {
    const current = (await api.get()).config.features?.dictation?.stt;
    const problem = refusal(current, this.baseUrl) ?? (await this.options.engineProblem());
    if (problem) { this.problem = problem; throw new Error(problem); }
    await this.listen();
    if (!isOurs(current, this.baseUrl)) this.state.previous = current ?? null;
    this.state.wanted = true;
    this.state.applied = true;
    // Saved before Paseo's config changes, so a crash right after still knows what to put back.
    await this.save();
    try {
      await api.patch({ features: { dictation: { stt: oursPatch(this.baseUrl, this.key, this.state.previous) } } });
    } catch (error) {
      this.state.applied = false;
      this.state.wanted = false;
      await this.save();
      await this.unlisten();
      throw error;
    }
    this.problem = null;
    this.log("Paseo's dictation now uses this engine");
  }

  /** Puts Paseo's previous provider back if Paseo still points at us; closes the endpoint. Keeps `wanted`. */
  private async release(api: ConfigApi | null): Promise<void> {
    if (this.state.applied || this.state.wanted) {
      if (!api) throw new Error("No connection to Paseo to restore its dictation setting");
      const current = (await api.get()).config.features?.dictation?.stt;
      // Someone changed Paseo's setting since: theirs wins, nothing to restore.
      if (isOurs(current, this.baseUrl)) {
        await api.patch({ features: { dictation: { stt: restorePatch(this.state.previous) } } });
        this.log(`Paseo's dictation is back on ${describeProvider(this.state.previous)}`);
      }
      this.state.applied = false;
      await this.save();
    }
    await this.unlisten();
  }

  /**
   * Called at start and on a timer with the plugin's own Paseo API, and on every handler and hook call. At most once
   * per recheckMs it makes Paseo match: on and pointing here when wanted and the engine can run, else restored.
   */
  offer(api: ConfigApi): void {
    this.api = api;
    const now = this.now();
    if (now - this.lastCheck < (this.options.recheckMs ?? 30_000)) return;
    this.lastCheck = now;
    void this.reconcile(this.own ?? api).catch((error) => this.log(`re-check: ${(error as Error).message}`));
  }

  reconcile(api: ConfigApi): Promise<void> {
    this.api = api;
    return this.serial(async () => {
      const current = (await api.get()).config.features?.dictation?.stt;
      const ours = isOurs(current, this.baseUrl);
      if (!this.state.wanted) {
        if (ours) { this.state.applied = true; await this.release(api); }
        else if (this.state.applied) { this.state.applied = false; await this.save(); await this.unlisten(); }
        return;
      }
      const problem = refusal(current, this.baseUrl) ?? (await this.options.engineProblem());
      if (problem) {
        this.problem = problem;
        if (ours || this.state.applied) { this.state.applied = true; await this.release(api); }
        return;
      }
      if (!ours) {
        // Wanted, and Paseo doesn't point here: after a restart (stop restores) or someone changed it in Paseo.
        // A provider someone picked by hand while it was applied wins: then the switch goes off.
        if (this.state.applied) {
          this.state.wanted = false;
          this.state.applied = false;
          await this.save();
          await this.unlisten();
          this.problem = `Paseo's dictation was changed to ${describeProvider(current)} in Paseo's settings, so this is off.`;
          return;
        }
        await this.enable(api);
        return;
      }
      await this.listen();
      if (!this.state.applied) { this.state.applied = true; await this.save(); }
    });
  }

  /** The engine failed to start: let go of Paseo's dictation right away (the switch stays on for next time). */
  engineDown(reason: string): Promise<void> {
    return this.serial(async () => {
      this.problem = reason;
      if (this.state.applied) await this.release(this.own ?? this.api);
    }).catch((error) => this.log(`engine down: ${(error as Error).message}`));
  }

  /** Plugin stopping or disabled: restore Paseo's provider (the switch stays on and re-applies on the next start). */
  stop(): Promise<void> {
    return this.serial(async () => {
      try { await this.release(this.own ?? this.api); } catch (error) {
        this.log(`stop: ${(error as Error).message}; the next start puts it back`);
        await this.unlisten();
      }
    });
  }

  private async audit(entry: Record<string, unknown>): Promise<void> {
    const line = JSON.stringify({ at: new Date(this.now()).toISOString(), what: "use-for-paseo-dictation", ...entry });
    await appendFile(join(this.options.root, AUDIT_FILE), `${line}\n`, { mode: 0o600 });
  }
}

export { LOOPBACK };
