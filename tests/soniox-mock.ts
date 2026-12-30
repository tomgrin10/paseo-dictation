// A stand-in Soniox real-time server on 127.0.0.1 for tests: a minimal WebSocket (RFC 6455) speaking the protocol
// as documented (~/paseo-harness/scratch/dictation-cloud/providers.md, "Soniox protocol", read 2026-12-16): key in
// the subprotocol, a JSON start message, binary PCM, {"type":"finalize"} -> final tokens + "<fin>", "" ends with
// {"finished":true}, {"type":"ping"} -> pong, enable_reconnect -> reconnect token, seq, and replay. Invented words only.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";

export const MOCK_WORDS = ["amber", "kettle", "orbit", "velvet", "lantern", "pebble", "meadow", "copper", "harbor", "sparrow"];
/** Hebrew-looking invented words for language tags (letters only, no meaning). */
export const MOCK_HE = ["אבג", "דהו", "זחט", "יכל", "מנס"];

export interface MockOptions {
  key: string;
  /** Drop the socket (no close frame) after this many audio frames on the first connection. */
  dropAfterFrames?: number;
  /** Refuse reconnects. */
  noReconnect?: boolean;
  /** Wait this long before answering a reconnect: a real round trip, while the person keeps talking. */
  reconnectedMs?: number;
  /** Cut this many connections after the first one before they're answered, as a network still down would. */
  cutReconnects?: number;
  /** Audio frames whose first byte is >= 100 are tagged Hebrew. */
  hebrewFrom?: number;
  /** Never answer finalize or end. */
  hang?: boolean;
  /** Answer the start message with this error, as Soniox does past auth (billing 402, 403, rate 429). */
  startReply?: { code: number; type: string; message: string };
  /** Wait this long before answering the WebSocket handshake. */
  handshakeMs?: number;
  /** Answer the end of the stream with this error instead of the final words. */
  endReply?: { code: number; type: string; message: string };
}

/**
 * Soniox's own reply to a stream with no audio: the message is what the real service answered on 12-16 (the code and
 * type are assumed; the check doesn't depend on them). It means the key got past auth.
 */
export const RECORDED = {
  NO_AUDIO: { code: 400, type: "invalid_request", message: "No audio received." },
}

interface Session {
  start: Record<string, unknown>;
  /** Final tokens sent, partial tokens pending (one per audio frame), and the audio position in ms. */
  pending: { text: string; language: string; start_ms: number; end_ms: number }[];
  ms: number;
  seq: number;
  /** Client messages counted after the start message (pings excluded), for reconnect's last_request. */
  requests: number;
  sent: string[];
  token: string;
}

export interface Mock {
  url: string;
  server: Server;
  /** Every start message, every connection. */
  starts: Record<string, unknown>[];
  /** Text control messages received (finalize, ping, reconnect, ""), in order. */
  controls: string[];
  audioFrames: number;
  /** The first byte of every audio frame received, in order. */
  heard: number[];
  connections: number;
  close(): Promise<void>;
}

function frame(op: number, payload: Buffer): Buffer {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | op, len]) : len < 65536 ? Buffer.from([0x80 | op, 126, len >> 8, len & 255]) : Buffer.concat([Buffer.from([0x80 | op, 127, 0, 0, 0, 0]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(len); return b; })()]);
  return Buffer.concat([head, payload]);
}

/** Reads client frames (masked) from a socket. */
function reader(socket: Duplex, onFrame: (op: number, data: Buffer) => void) {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0]! & 15;
      let len = buf[1]! & 127;
      let at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; } else if (len === 127) { if (buf.length < 10) return; len = buf.readUInt32BE(6); at = 10; }
      const masked = (buf[1]! & 128) !== 0;
      const need = at + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(at, at + 4) : null;
      const data = Buffer.from(buf.subarray(at + (masked ? 4 : 0), need));
      if (mask) for (let i = 0; i < data.length; i++) data[i]! ^= mask[i % 4]!;
      buf = buf.subarray(need);
      onFrame(op, data);
    }
  });
}

export async function startMock(options: MockOptions): Promise<Mock> {
  const sessions = new Map<string, Session>();
  const mock: Mock = { url: "", server: createServer(), starts: [], controls: [], audioFrames: 0, heard: [], connections: 0, close: async () => undefined };
  const sockets = new Set<Duplex>();
  const onUpgrade = (req: IncomingMessage, socket: Duplex) => {
    if (mock.connections >= 1 && mock.connections <= (options.cutReconnects ?? 0)) { mock.connections++; socket.destroy(); return; }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const protocols = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((part) => part.trim());
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: soniox-api-key\r\n\r\n`);
    mock.connections++;
    const connection = mock.connections;
    /** While a slow reconnect answer is on its way, everything after it waits behind it, as on a real connection. */
    let behind: (() => void)[] | null = null;
    const inOrder = (write: () => void) => { if (behind) behind.push(write); else write(); };
    const put = (text: string) => inOrder(() => socket.write(frame(1, Buffer.from(text))));
    const bye = () => inOrder(() => socket.end(frame(8, Buffer.alloc(0))));
    const send = (value: unknown, session?: Session) => {
      const text = JSON.stringify(session ? { ...(value as object), seq: ++session.seq } : value);
      if (session) session.sent.push(text);
      put(text);
    };
    const fail = (code: number, type: string, message: string) => { send({ tokens: [], error_code: code, error_type: type, error_message: message }); bye(); };
    // A bad key doesn't fail the handshake: the socket opens, then an error frame arrives and it closes.
    const key = protocols[0] === "soniox-api-key" ? protocols[1] : undefined;
    let session: Session | null = null;
    let audioHere = 0;
    reader(socket, (op, data) => {
      if (op === 8) { socket.end(frame(8, Buffer.alloc(0))); return; }
      if (op === 9) { socket.write(frame(10, data)); return; }
      if (op === 2) {
        if (!session) return;
        session.requests++;
        mock.audioFrames++;
        mock.heard.push(data[0] ?? 0);
        audioHere++;
        const ms = (data.length / 32) | 0;
        const word = (data[0] ?? 0) >= (options.hebrewFrom ?? 256) ? MOCK_HE[data[0]! % MOCK_HE.length]! : MOCK_WORDS[data[0]! % MOCK_WORDS.length]!;
        session.pending.push({ text: ` ${word}`, language: (data[0] ?? 0) >= (options.hebrewFrom ?? 256) ? "he" : "en", start_ms: session.ms, end_ms: session.ms + ms });
        session.ms += ms;
        // Every second pending word turns final on its own, like real-time results.
        const finals = session.pending.length >= 2 ? session.pending.splice(0, session.pending.length) : [];
        send({ tokens: [...finals.map((t) => ({ ...t, is_final: true, confidence: 0.9 })), ...session.pending.map((t) => ({ ...t, is_final: false, confidence: 0.5 }))], final_audio_proc_ms: session.ms, total_audio_proc_ms: session.ms }, session);
        if (connection === 1 && options.dropAfterFrames !== undefined && audioHere >= options.dropAfterFrames) socket.destroy();
        return;
      }
      if (op !== 1) return;
      const text = data.toString("utf8");
      if (!session && text !== "") {
        const message = JSON.parse(text) as Record<string, unknown>;
        if (key !== options.key) { fail(401, "unauthenticated", "Incorrect API key provided. (invented mock text)"); return; }
        if (message.type === "reconnect") {
          mock.controls.push("reconnect");
          const found = [...sessions.values()].find((item) => item.token === message.reconnect_token);
          if (!found || options.noReconnect) { fail(400, "reconnect_failed", "Reconnect refused (invented mock text)."); return; }
          session = found;
          session.token = randomBytes(6).toString("hex");
          // What it has at this moment; anything the client sends before the answer reaches it is counted after this.
          const replay = found.sent.slice(Number(message.last_seq ?? 0));
          const answer = { type: "reconnected", reconnect_token: found.token, last_request: found.requests };
          if (options.reconnectedMs) {
            behind = [];
            setTimeout(() => { const late = behind ?? []; behind = null; for (const write of late) write(); }, options.reconnectedMs);
          }
          send(answer);
          for (const old of replay) put(old);
          return;
        }
        if (options.startReply) { fail(options.startReply.code, options.startReply.type, options.startReply.message); return; }
        mock.starts.push(message);
        session = { start: message, pending: [], ms: 0, seq: 0, requests: 0, sent: [], token: randomBytes(6).toString("hex") };
        sessions.set(session.token, session);
        if (message.enable_reconnect) send({ type: "reconnect", reconnect_token: session.token, reconnect_url: mock.url });
        return;
      }
      if (!session) return;
      if (text !== "") {
        const message = JSON.parse(text) as Record<string, unknown>;
        if (message.type === "ping") { mock.controls.push("ping"); send({ type: "pong", id: message.id }); return; }
        session.requests++;
        mock.controls.push(String(message.type));
        if (message.type === "finalize" && !options.hang) {
          const finals = session.pending.splice(0, session.pending.length);
          send({ tokens: [...finals.map((t) => ({ ...t, is_final: true, confidence: 0.9 })), { text: "<fin>", is_final: true }], final_audio_proc_ms: session.ms, total_audio_proc_ms: session.ms }, session);
        }
        return;
      }
      session.requests++;
      mock.controls.push("end");
      if (options.hang) return;
      // Real Soniox refuses a stream that ended with no audio at all.
      const reply = options.endReply ?? (session.ms === 0 ? RECORDED.NO_AUDIO : undefined);
      if (reply) { fail(reply.code, reply.type, reply.message); return; }
      const finals = session.pending.splice(0, session.pending.length);
      send({ tokens: finals.map((t) => ({ ...t, is_final: true, confidence: 0.9 })), final_audio_proc_ms: session.ms, total_audio_proc_ms: session.ms, finished: true }, session);
      bye();
    });
  };
  // A slow handshake (handshakeMs): the 101 answer waits, as a far or busy server would.
  mock.server.on("upgrade", (req, socket) => { if (options.handshakeMs) setTimeout(() => onUpgrade(req, socket), options.handshakeMs); else onUpgrade(req, socket); });
  await new Promise<void>((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
  const address = mock.server.address();
  mock.url = `ws://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/transcribe-websocket`;
  mock.close = async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => mock.server.close(() => resolve())); };
  return mock;
}
