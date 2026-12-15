// One shared, long-lived engine worker. Loaded on first use, kept warm while there's work,
// unloaded after IDLE_MS of nothing. A crash fails only the job in flight; the next one respawns it.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Engine } from "./index.ts";
import type { ModelSpec } from "./model.ts";
import { WORKER_SOURCE } from "./worker-source.ts";

export const IDLE_MS = 10 * 60_000;
export const THREADS = 4;

export interface EngineTarget {
  spec: ModelSpec | null;
  language: string;
  sherpa: string | null;
  problem?: string;
}

export type EngineState = "unloaded" | "loading" | "ready" | "failed";

export interface EngineStatus {
  state: EngineState;
  model: string | null;
  pid: number | null;
  rssBytes: number | null;
  loadMs: number | null;
  lastMs: number | null;
  problem: string | null;
}

export interface WorkerEngineOptions {
  /** Folder the worker script is written to. */
  dir: string;
  /** Read each time the worker starts, so a model change in Paseo's Settings applies on the next load. */
  target: () => EngineTarget;
  threads?: number;
  idleMs?: number;
  /** True while something will need the engine soon (a recording in progress): stay loaded. */
  busy?: () => boolean;
  /** A command prefix to start the worker under, like a systemd-run with a CPU weight. */
  launch?: string[];
  /** Tests run a stand-in worker. */
  script?: string;
  log?: (message: string) => void;
}

export interface WorkerEngine extends Engine {
  status(): Promise<EngineStatus>;
  /** Loads the model now, so the first chunk doesn't wait for it. */
  warm(): Promise<void>;
  unload(): void;
}

interface Worker {
  child: ChildProcess;
  ready: Promise<number>;
  pending: Map<number, { resolve: (text: string) => void; reject: (error: Error) => void }>;
  model: string;
}

export function createWorkerEngine(options: WorkerEngineOptions): WorkerEngine {
  const idleMs = options.idleMs ?? IDLE_MS;
  const log = options.log ?? (() => undefined);
  let worker: Worker | null = null;
  let nextId = 1;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let loadMs: number | null = null;
  let lastMs: number | null = null;
  let problem: string | null = null;
  let state: EngineState = "unloaded";
  let scriptPath: Promise<string> | null = null;

  function writeScript(): Promise<string> {
    scriptPath ??= (async () => {
      if (options.script) return options.script;
      await mkdir(options.dir, { recursive: true, mode: 0o700 });
      const path = join(options.dir, "engine-worker.cjs");
      const current = await readFile(path, "utf8").catch(() => "");
      if (current !== WORKER_SOURCE) await writeFile(path, WORKER_SOURCE, { mode: 0o600 });
      return path;
    })().catch((error) => { scriptPath = null; throw error; });
    return scriptPath;
  }

  function armIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (worker && worker.pending.size === 0 && !(options.busy?.() ?? false)) {
        log("engine idle, unloading the model");
        stop();
      } else armIdle();
    }, idleMs);
    idleTimer.unref?.();
  }

  function stop() {
    const current = worker;
    worker = null;
    state = "unloaded";
    if (current) {
      current.child.stdin?.end();
      current.child.kill("SIGTERM");
    }
  }

  let starting: Promise<Worker> | null = null;
  /** Single flight: jobs that arrive together share one worker. */
  function start(): Promise<Worker> {
    if (worker) return Promise.resolve(worker);
    starting ??= spawnWorker().finally(() => { starting = null; });
    return starting;
  }

  async function spawnWorker(): Promise<Worker> {
    const target = options.target();
    if (!target.spec) {
      problem = target.problem ?? "No local speech model is set up.";
      state = "failed";
      throw new Error(problem);
    }
    if (!target.sherpa && !options.script) {
      problem = "Paseo's speech engine (sherpa-onnx-node) wasn't found next to this Paseo. Update Paseo, or set PASEO_DICTATION_SHERPA.";
      state = "failed";
      throw new Error(problem);
    }
    const script = await writeScript();
    const config = { ...target.spec, language: target.language, sherpa: target.sherpa, threads: options.threads ?? THREADS, dataDir: options.dir };
    const [command, ...args] = [...(options.launch ?? []), process.execPath, script];
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, DICTATION_WORKER_CONFIG: JSON.stringify(config), ELECTRON_RUN_AS_NODE: "1" },
    });
    const pending: Worker["pending"] = new Map();
    let settleReady!: { resolve: (ms: number) => void; reject: (error: Error) => void };
    const ready = new Promise<number>((resolve, reject) => { settleReady = { resolve, reject }; });
    ready.catch(() => undefined);
    const current: Worker = { child, ready, pending, model: target.spec.label };
    worker = current;
    state = "loading";
    problem = null;
    let stderr = "";
    child.stderr?.on("data", (data) => { stderr = (stderr + String(data)).slice(-2000); });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      let message: { ready?: boolean; loadMs?: number; fatal?: string; id?: number; text?: string; error?: string };
      try { message = JSON.parse(line); } catch { return; }
      if (message.ready) { loadMs = message.loadMs ?? null; if (worker === current) state = "ready"; settleReady.resolve(message.loadMs ?? 0); return; }
      if (message.fatal) { problem = `The speech model didn't load: ${firstLine(message.fatal)}`; settleReady.reject(new Error(problem)); return; }
      const job = message.id !== undefined ? pending.get(message.id) : undefined;
      if (!job) return;
      pending.delete(message.id!);
      if (message.error !== undefined) job.reject(new Error(message.error));
      else job.resolve(message.text ?? "");
    });
    child.on("error", (error) => { problem = `The speech engine didn't start: ${error.message}`; settleReady.reject(new Error(problem)); });
    child.on("exit", (code, signal) => {
      const reason = problem ?? `The speech engine stopped (${signal ?? `code ${code}`})${stderr.trim() ? `: ${stderr.trim().split("\n").at(-1)}` : ""}.`;
      settleReady.reject(new Error(reason));
      for (const job of pending.values()) job.reject(new Error(reason));
      pending.clear();
      if (worker === current) {
        worker = null;
        state = problem ? "failed" : "unloaded";
      }
    });
    armIdle();
    return current;
  }

  async function rss(pid: number): Promise<number | null> {
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const kb = /VmRSS:\s+(\d+)/.exec(status)?.[1];
      return kb ? Number(kb) * 1024 : null;
    } catch { return null; }
  }

  return {
    async transcribe(pcm) {
      const current = await start();
      await current.ready;
      const id = nextId++;
      const started = Date.now();
      const text = await new Promise<string>((resolve, reject) => {
        current.pending.set(id, { resolve, reject });
        current.child.stdin!.write(`${JSON.stringify({ id, pcm: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64") })}\n`);
      });
      lastMs = Date.now() - started;
      armIdle();
      return text;
    },
    async warm() {
      const current = await start();
      await current.ready;
    },
    unload: stop,
    async status() {
      const pid = worker?.child.pid ?? null;
      return { state, model: worker?.model ?? options.target().spec?.label ?? null, pid, rssBytes: pid ? await rss(pid) : null, loadMs, lastMs, problem };
    },
  };
}

/** The first line of a loader error: Node's "Require stack" and file paths below it mean nothing on screen. */
export function firstLine(text: string): string {
  return text.split(/\r?\n/)[0].trim().replace(/[.:]$/, "") || text;
}
