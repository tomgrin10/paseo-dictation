// The engine's local socket: other plugins on this host (Follow-up's text boxes) dictate through the
// same saved-recording pipeline and the same loaded model, never a second copy. See docs/socket.md.
import { chmod, mkdir, rm } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import type { DictationCore } from "./index.ts";

/**
 * 2: `start` takes the caller's own recording id (`recording`); `warm`.
 * 3: the recording queue: `finish` takes `intent` and `target`; `queue`, `watchQueue`, `claim`, `fallback`, `park`.
 */
export const SOCKET_VERSION = 3;
/** The same shape the plugin's own client uses for its recording ids (shared/contracts.ts recordingId). */
const RECORDING_ID = /^[A-Za-z0-9_-]{6,64}$/;

export interface SocketExtras {
  /** The engine's state for the "status" op. */
  status(): Promise<unknown>;
  /** Loads the model now, so the first part doesn't wait for it. */
  warm(): Promise<{ ok: boolean; problem: string | null }>;
}

type Request = { id?: unknown; op?: unknown; [key: string]: unknown };

const str = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value) throw new Error(`"${name}" is required`);
  return value;
};
const int = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error(`"${name}" must be a whole number`);
  return value;
};

const INTENTS = new Set(["send", "edit"]);
const FALLBACKS = new Set(["attachments", "send-failed"]);
const optional = (value: unknown, name: string, allowed?: Set<string>): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value || value.length > 200 || (allowed && !allowed.has(value))) throw new Error(`"${name}" isn't valid`);
  return value;
};

async function handle(core: DictationCore, extras: SocketExtras, request: Request, socket: Socket, watches: (() => void)[], owner: string): Promise<unknown> {
  switch (request.op) {
    case "hello":
      return { version: SOCKET_VERSION };
    case "start": {
      const source = typeof request.source === "string" ? request.source.slice(0, 40) : "socket";
      const stampedAt = typeof request.stampedAt === "number" ? request.stampedAt : undefined;
      if (request.recording === undefined || request.recording === null) return core.start({ source, stampedAt });
      if (typeof request.recording !== "string" || !RECORDING_ID.test(request.recording)) throw new Error('"recording" must be 6 to 64 letters, digits, "-" or "_"');
      return core.start({ id: request.recording, source, stampedAt });
    }
    case "warm":
      return extras.warm();
    case "chunk": {
      const pcm = Buffer.from(str(request.pcm, "pcm"), "base64");
      return core.addChunk(str(request.recording, "recording"), int(request.seq, "seq"), new Uint8Array(pcm));
    }
    case "finish":
      return core.finish(str(request.recording, "recording"), int(request.total, "total"), {
        intent: optional(request.intent, "intent", INTENTS) as "send" | "edit" | undefined,
        target: optional(request.target, "target"),
      });
    case "queue":
      return core.queue();
    case "watchQueue":
      watches.push(core.subscribeQueue((queue) => { if (!socket.destroyed) socket.write(`${JSON.stringify({ queue })}\n`); }));
      return core.queue();
    // A claim is this connection's: it ends when the connection closes, or after the lease.
    case "claim":
      return core.claim(str(request.recording, "recording"), owner);
    case "fallback":
      return core.fallback(str(request.recording, "recording"), optional(request.reason, "reason", FALLBACKS) as "attachments" | "send-failed" ?? (() => { throw new Error('"reason" is required'); })());
    case "park":
      return core.park(str(request.recording, "recording"));
    case "cancel":
      return core.cancel(str(request.recording, "recording"));
    case "retry":
      return core.retry(str(request.recording, "recording"));
    case "inserted":
      return core.markInserted(str(request.recording, "recording"));
    case "get":
      return core.get(str(request.recording, "recording")) ?? null;
    case "list":
      return core.list();
    case "wav":
      return { wav: Buffer.from(await core.wav(str(request.recording, "recording"))).toString("base64") };
    case "status":
      return extras.status();
    case "watch": {
      const recording = request.recording === undefined || request.recording === null ? null : str(request.recording, "recording");
      watches.push(core.subscribe(recording, (event) => { if (!socket.destroyed) socket.write(`${JSON.stringify({ event })}\n`); }));
      return { watching: recording };
    }
    default:
      throw new Error(`Unknown op ${JSON.stringify(request.op)}`);
  }
}

export interface SocketServer {
  path: string;
  close(): Promise<void>;
}

/** Is someone already answering on this socket? */
function alive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => resolve(false));
  });
}

/**
 * Serves `core` on a unix socket (0600, only this user). Returns null when another live engine
 * already owns the path: there's one engine per Paseo home.
 */
export async function serveSocket(path: string, core: DictationCore, extras: SocketExtras, log: (message: string) => void = () => undefined): Promise<SocketServer | null> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (await alive(path)) {
    log(`another engine already answers on ${path}`);
    return null;
  }
  await rm(path, { force: true });
  const sockets = new Set<Socket>();
  let connections = 0;
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    const watches: (() => void)[] = [];
    const owner = `socket:${process.pid}:${++connections}`;
    socket.on("error", () => undefined);
    socket.on("close", () => { sockets.delete(socket); for (const stop of watches) stop(); core.release(owner); });
    createInterface({ input: socket, crlfDelay: Infinity }).on("line", (line) => {
      let request: Request;
      try { request = JSON.parse(line) as Request; } catch { socket.write(`${JSON.stringify({ ok: false, error: "Each line must be one JSON object" })}\n`); return; }
      handle(core, extras, request, socket, watches, owner).then(
        (result) => { if (!socket.destroyed) socket.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`); },
        (error: Error) => { if (!socket.destroyed) socket.write(`${JSON.stringify({ id: request.id, ok: false, error: error.message })}\n`); },
      );
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, () => resolve()); });
  await chmod(path, 0o600);
  return {
    path,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(path, { force: true });
    },
  };
}
