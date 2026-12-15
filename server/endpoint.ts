// A local OpenAI-style transcription endpoint, so Paseo's own dictation (the phone apps too) uses this engine.
//
// The one exception to "no network code" in this plugin (AGENTS.md): it listens on 127.0.0.1 only, never sends
// anything anywhere, and answers only POST /v1/audio/transcriptions with the right key. Paseo's daemon on this
// host is the only intended caller.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ChunkCutter, floatToPcm16, pcm16ToFloat, resampleTo16k, SAMPLE_RATE } from "../shared/audio.ts";
import type { DictationCore, Recording } from "./dictation-core/index.ts";

export const LOOPBACK = "127.0.0.1";
export const DEFAULT_PORT = 6790;
export const SOURCE = "paseo";
const MAX_BODY = 64 * 1024 * 1024;
const DEDUPE_MS = 10 * 60_000;
/** Segments up to this long go to the engine whole (Whisper's window is 30 s). */
export const WHOLE_SECONDS = 28;

export function endpointPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PASEO_DICTATION_PORT?.trim();
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("PASEO_DICTATION_PORT must be a port number from 1024 to 65535.");
  return port;
}

export const baseUrlFor = (port: number) => `http://${LOOPBACK}:${port}/v1`;

export interface EndpointOptions {
  core: DictationCore;
  key: string;
  port: number;
  /** Why the engine can't transcribe right now, or null when it can. Checked before anything is queued. */
  problem: () => Promise<string | null>;
  log?: (message: string) => void;
}

export interface Endpoint {
  readonly port: number;
  readonly baseUrl: string;
  close(): Promise<void>;
}

/** Thrown by startEndpoint with a sentence a person can act on. */
export class EndpointError extends Error {}

export async function startEndpoint(options: EndpointOptions): Promise<Endpoint> {
  const log = options.log ?? (() => undefined);
  const recent = new Map<string, { at: number; result: Promise<{ text: string }> }>();
  const server: Server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      log(`endpoint: ${(error as Error).message}`);
      if (!res.headersSent) reply(res, 500, { error: { message: (error as Error).message, type: "server_error" } });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "POST" || path !== "/v1/audio/transcriptions") return reply(res, 404, { error: { message: "Not found", type: "invalid_request_error" } });
    if (!authorized(req.headers.authorization, options.key)) return reply(res, 401, { error: { message: "Wrong key", type: "invalid_request_error" } });
    const body = await readBody(req);
    const form = parseMultipart(body, req.headers["content-type"] ?? "");
    const file = form.files.get("file");
    if (!file) return reply(res, 400, { error: { message: "No audio file", type: "invalid_request_error" } });
    const problem = await options.problem();
    if (problem) return reply(res, 503, { error: { message: problem, type: "server_error" } });
    const pcm = wavToPcm16k(file);
    const hash = createHash("sha256").update(pcm).digest("hex");
    const now = Date.now();
    for (const [key, entry] of recent) if (now - entry.at > DEDUPE_MS) recent.delete(key);
    let entry = recent.get(hash);
    if (!entry) {
      // The OpenAI SDK retries a request it thinks failed; the same audio gets the same recording.
      entry = { at: now, result: transcribe(options.core, pcm) };
      recent.set(hash, entry);
      entry.result.catch(() => recent.delete(hash));
    }
    try {
      reply(res, 200, await entry.result);
    } catch (error) {
      reply(res, 500, { error: { message: (error as Error).message, type: "server_error" } });
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(new EndpointError(error.code === "EADDRINUSE"
        ? `Port ${options.port} on this host is taken by another program. Set PASEO_DICTATION_PORT for Paseo's daemon to a free port.`
        : `Couldn't listen on ${LOOPBACK}:${options.port}: ${error.message}`));
    });
    server.listen(options.port, LOOPBACK, () => resolve());
  });
  log(`endpoint listening on ${LOOPBACK}:${options.port}`);
  return {
    port: options.port,
    baseUrl: baseUrlFor(options.port),
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
  res.end(json);
}

export function authorized(header: string | undefined, key: string): boolean {
  const given = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
  const wanted = Buffer.from(key);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += (part as Buffer).length;
    if (size > MAX_BODY) throw new Error("The audio is too large.");
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}

/** Just enough multipart/form-data for the OpenAI SDK's transcription upload. */
export function parseMultipart(body: Buffer, contentType: string): { fields: Map<string, string>; files: Map<string, Buffer> } {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!match) throw new Error("Expected multipart/form-data");
  const boundary = Buffer.from(`--${match[1] ?? match[2]}`);
  const fields = new Map<string, string>();
  const files = new Map<string, Buffer>();
  let at = body.indexOf(boundary);
  while (at !== -1) {
    const start = at + boundary.length;
    if (body.subarray(start, start + 2).toString() === "--") break;
    const next = body.indexOf(boundary, start);
    if (next === -1) break;
    const part = body.subarray(start + 2, next - 2); // skip the CRLF after the boundary and before the next one
    const split = part.indexOf("\r\n\r\n");
    if (split !== -1) {
      const head = part.subarray(0, split).toString("utf8");
      const content = part.subarray(split + 4);
      const name = /name="([^"]*)"/i.exec(head)?.[1];
      if (name) {
        if (/filename="/i.test(head)) files.set(name, Buffer.from(content));
        else fields.set(name, content.toString("utf8"));
      }
    }
    at = next;
  }
  return { fields, files };
}

/** PCM WAV (any rate, mono or stereo, 16-bit) → 16 kHz mono PCM16 bytes. Paseo's daemon sends 24 kHz mono. */
export function wavToPcm16k(wav: Buffer): Uint8Array {
  if (wav.length < 12 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("Expected a WAV file");
  let at = 12;
  let rate = 0;
  let channels = 0;
  let bits = 0;
  let format = 0;
  while (at + 8 <= wav.length) {
    const id = wav.toString("ascii", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt ") {
      format = wav.readUInt16LE(body);
      channels = wav.readUInt16LE(body + 2);
      rate = wav.readUInt32LE(body + 4);
      bits = wav.readUInt16LE(body + 14);
    } else if (id === "data") {
      if (format !== 1 || bits !== 16 || channels < 1 || !rate) throw new Error("Expected 16-bit PCM WAV audio");
      const end = Math.min(wav.length, body + size);
      const frames = Math.floor((end - body) / (2 * channels));
      const mono = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let ch = 0; ch < channels; ch++) sum += wav.readInt16LE(body + (i * channels + ch) * 2);
        mono[i] = sum / channels / 32768;
      }
      const pcm = floatToPcm16(resampleTo16k(mono, rate));
      return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    }
    at = body + size + (size % 2);
  }
  throw new Error("The WAV file has no audio");
}

/** Saves the audio as a recording (on disk before it's queued), waits for the shared queue, returns its text. */
export async function transcribe(core: DictationCore, pcm: Uint8Array): Promise<{ text: string }> {
  // Paseo's dictation gets the text from this request, so the composer's delivery queue must never pick it up.
  const rec = await core.start({ source: SOURCE, delivery: "caller" });
  const bytes = pcm.byteOffset % 2 ? pcm.slice() : pcm;
  const samples = pcm16ToFloat(new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2)));
  // Paseo already cut the audio into segments (about 15 s). Whisper reads a whole segment best: cutting it again left
  // short tails that Whisper filled with made-up words. Only a segment too long for one Whisper window is cut.
  const parts: Float32Array[] = [];
  if (samples.length <= WHOLE_SECONDS * SAMPLE_RATE) parts.push(samples);
  else {
    const cutter = new ChunkCutter();
    for (const part of cutter.push(samples)) parts.push(part);
    const rest = cutter.flush();
    if (rest) parts.push(rest);
  }
  const done = waitForEnd(core, rec.id);
  for (let seq = 0; seq < parts.length; seq++) {
    const pcmPart = floatToPcm16(parts[seq]);
    await core.addChunk(rec.id, seq, new Uint8Array(pcmPart.buffer, pcmPart.byteOffset, pcmPart.byteLength));
  }
  await core.finish(rec.id, parts.length);
  const end = await done;
  if (end.state !== "done") throw new Error(end.error ?? "The speech engine couldn't transcribe this. The recording is saved in Settings → Plugins → Dictation.");
  await core.markInserted(rec.id);
  return { text: end.text };
}

function waitForEnd(core: DictationCore, id: string): Promise<Recording> {
  return new Promise((resolve) => {
    const check = () => {
      const rec = core.get(id);
      if (rec && (rec.state === "done" || rec.state === "failed" || rec.state === "cancelled")) {
        stop();
        resolve(rec);
      }
    };
    const stop = core.subscribe(id, check);
    queueMicrotask(check);
  });
}

export { SAMPLE_RATE };
