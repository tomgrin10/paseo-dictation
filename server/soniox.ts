// The Soniox adapter for the cloud engine (server/dictation-core/cloud.ts). Real-time socket API as documented
// on 2026-12-16 (soniox.com/docs/stt/api-reference/websocket-api): the key goes in the connection's subprotocol,
// never in a message; a JSON start message; 16 kHz PCM16 audio; {"type":"finalize"} then "" ends at once (Done);
// enable_reconnect with seq replay; a JSON ping only during pauses. Logs never carry the key, audio or words.
// AGENTS.md "The cloud engine". The one network exception for it is in tests/plugin.test.ts.
import type { CloudProvider, CloudStream, CloudStreamOptions, CloudText, KeyCheck } from "./dictation-core/cloud.ts";

const SocketClass = globalThis.WebSocket;
type Socket = InstanceType<typeof SocketClass>;

/** The catalog data: one place to change the model or the rate. */
export const SONIOX = {
  id: "soniox",
  label: "Soniox",
  model: "stt-rt-v6",
  url: "wss://stt-rt.soniox.com/transcribe-websocket",
  rate: { usdPerHour: 0.12, source: "soniox.com/pricing, read 2026-12-16" },
  /** Language choices: detect (hinting Hebrew and English), or one language. */
  languages: ["auto", "he", "en"],
  /**
   * The mixed Hebrew + English check (12-16, detect with he + en hints, the 12-15 sets and scorer). Kept as data only:
   * a saved key makes Soniox the default whatever these say (orchestrator 12-16); they don't pass `MIXED_PASS`.
   */
  checks: [
    { set: "mid-sentence", clips: 30, wer: 53.9, kept: 18.2, source: "12-16 check, synthetic Hebrew sentences with English terms" },
    { set: "joined", clips: 60, wer: 16.5, kept: 84.5, source: "12-16 check, FLEURS he + en clips 0.35 s apart" },
  ],
} as const;

/** Soniox closes a stream after 20 s with no message; a ping every 5 s of quiet keeps it (pauses only). */
const PING_MS = 5_000;
/** Send at most this far ahead of real time (Soniox asks for real-time pace; bursts may disconnect). */
const BURST_MS = 2_000;
/** Messages kept for a reconnect's replay; past this the stream can't reconnect and falls back instead. */
const REPLAY_LIMIT = 64 * 1024 * 1024;
const MAX_RECONNECTS = 3;

export interface SonioxOptions {
  /** Tests only: a stand-in server on 127.0.0.1. Production always uses SONIOX.url. */
  url?: string;
  pingMs?: number;
  log?: (line: string) => void;
}

interface Token { text: string; is_final?: boolean; end_ms?: number; language?: string }
interface Response { tokens?: Token[]; finished?: boolean; error_code?: number; error_type?: string; error_message?: string; type?: string; reconnect_token?: string; reconnect_url?: string; last_request?: number; seq?: number }

/**
 * Language hints: a forced language, else the person's languages (their order), else none (Soniox detects any). With
 * the person's list they're strict, so the text stays in their languages (soniox.com/docs/stt/concepts/language-restrictions).
 * No language is built in: the list is the person's (Tom 12-18).
 */
function languageHints(language: string, listed: readonly string[] = []): { language_hints?: string[]; language_hints_strict?: true } {
  const hints = language !== "auto" ? [language] : [...listed];
  if (!hints.length) return {};
  return { language_hints: hints, ...(listed.length ? { language_hints_strict: true as const } : {}) };
}

/** The provider's words, with the key scrubbed out in case a message ever quotes it. */
function plain(message: string | undefined, key: string): string {
  const text = (message ?? "Soniox closed the stream.").split(key).join("…").trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

function direction(tokens: Token[]): "rtl" | "ltr" | undefined {
  let he = 0, other = 0;
  for (const token of tokens) {
    const letters = token.text.replace(/[^\p{L}]/gu, "").length;
    if (token.language === "he" || token.language === "yi" || token.language === "ar") he += letters; else other += letters;
  }
  if (!he && !other) return undefined;
  return he > other ? "rtl" : "ltr";
}

/** The key check's audio: 100 ms of silence (16 kHz PCM16). */
const CHECK_SILENCE_BYTES = 3200;

/**
 * What an error reply to the key check means. Only an auth reply (401, 403, unauthenticated) says the key is wrong, so
 * it isn't saved; 402 and 429 are about the account and 5xx is Soniox's own trouble, so the key is kept and Settings shows Soniox's words. Anything else
 * came after the key passed auth (12-16: "No audio received." was read as a failure), so the key works.
 */
export function checkReply(response: { error_code?: number; error_type?: string; error_message?: string }, key: string): KeyCheck {
  const code = response.error_code;
  const words = `Soniox: ${plain(response.error_message, key)}`;
  if (code === 401 || code === 403 || response.error_type === "unauthenticated") return { ok: false, message: words, refused: true };
  if (code === 402 || code === 429 || (code !== undefined && code >= 500)) return { ok: false, message: words };
  return { ok: true, message: "Key works." };
}

export function sonioxProvider(options: SonioxOptions = {}): CloudProvider & { check(key: string): Promise<KeyCheck> } {
  const url = options.url ?? SONIOX.url;
  if (!/^wss:\/\/stt-rt\.soniox\.com\//.test(url) && !/^ws:\/\/127\.0\.0\.1:\d+\//.test(url)) throw new Error("Soniox's address is fixed.");
  const pingMs = options.pingMs ?? PING_MS;
  const log = options.log ?? (() => undefined);

  function connect(target: string, key: string): Socket {
    const socket = new SocketClass(target, ["soniox-api-key", key]);
    socket.binaryType = "arraybuffer";
    return socket;
  }

  /** Context terms: only the person's list from Settings (`CloudStreamOptions.terms`); nothing else is ever sent. */
  function startMessage(language: string, listed: string[] = [], languages: readonly string[] = []): string {
    const terms = listed.map((term) => term.trim()).filter(Boolean);
    return JSON.stringify({
      model: SONIOX.model, audio_format: "pcm_s16le", sample_rate: 16000, num_channels: 1, ...languageHints(language, languages),
      enable_language_identification: true, enable_reconnect: true, ...(terms.length ? { context: { terms } } : {}),
    });
  }

  async function open(stream: CloudStreamOptions): Promise<CloudStream> {
    if (!SocketClass) throw new Error("This Node has no web sockets.");
    const key = stream.key;
    /** Metered from the start message (Soniox bills the stream from there, waits included), not the connect before it. */
    let openedAt: number | null = null;
    let closedAt: number | null = null;
    let socket = connect(url, key);
    let closed = false;
    let failed = false;
    let finished = false;
    let reconnectToken: string | null = null;
    let reconnectUrl: string | null = null;
    let reconnects = 0;
    /** False from a drop until Soniox says what it already has: until then counted messages only join the replay. */
    let caughtUp = true;
    let lastSeq = 0;
    /** Messages after the start message, numbered from 1, for a reconnect's replay. */
    const sentLog: (string | Uint8Array)[] = [];
    let logBytes = 0;
    let replayable = true;
    let endSent = false;
    const finals: Token[] = [];
    let partials: Token[] = [];
    let lastSentAt = Date.now();
    let pingId = 0;
    let waitingPong: number | null = null;
    let ending: { resolve: (text: string) => void; reject: (error: Error) => void } | null = null;
    // Pacing: audio queued here goes out no faster than real time plus BURST_MS.
    const queue: Uint8Array[] = [];
    let sentAudioMs = 0;
    const paceStart = Date.now();
    let paceTimer: ReturnType<typeof setTimeout> | null = null;
    /** Waiting for the queue to empty (`sent()`): the core's end deadline starts only then. */
    const drainWaiters: (() => void)[] = [];
    const drained = () => { for (const resolve of drainWaiters.splice(0)) resolve(); };

    const finalText = () => finals.map((token) => token.text).join("").trim();
    const fail = (message: string) => {
      if (failed || closed) return;
      failed = true;
      log(`soniox: stream stopped (${message.length} chars of provider words, not logged)`);
      stream.onError(new Error(message));
      ending?.reject(new Error(message));
      shut();
    };
    const shut = () => {
      if (closedAt === null) closedAt = Date.now();
      clearInterval(pinger);
      if (paceTimer) clearTimeout(paceTimer);
      drained();
      try { socket.close(); } catch { /* already closed */ }
    };

    const raw = (message: string | Uint8Array) => {
      if (socket.readyState === SocketClass.OPEN) { socket.send(message); lastSentAt = Date.now(); }
    };
    /**
     * A counted message: kept for replay, and sent now only on a stream that's caught up. The socket is open before
     * Soniox's "reconnected" answer; sent in that gap, a message arrives ahead of the lost ones and again in the replay (#55).
     */
    const send = (message: string | Uint8Array) => {
      if (replayable) {
        sentLog.push(message);
        logBytes += message.length;
        if (logBytes > REPLAY_LIMIT) { replayable = false; reconnectToken = null; sentLog.length = 0; }
      }
      if (caughtUp) raw(message);
    };

    const pump = () => {
      paceTimer = null;
      while (queue.length) {
        const ahead = sentAudioMs - (Date.now() - paceStart);
        if (ahead > BURST_MS) { paceTimer = setTimeout(pump, ahead - BURST_MS); return; }
        const pcm = queue.shift()!;
        sentAudioMs += pcm.length / 32;
        send(pcm);
      }
      drained();
      // Done: finalize what's heard, then end the stream right away (it closes after the final tokens).
      if (ending && !finished && !endSent) { endSent = true; send(JSON.stringify({ type: "finalize" })); send(""); }
    };

    const onMessage = (event: { data: unknown }) => {
      let response: Response;
      try { response = JSON.parse(String(event.data)) as Response; } catch { return; }
      if (response.error_code) { fail(`Soniox: ${plain(response.error_message, key)}`); return; }
      if (response.type === "pong") { waitingPong = null; return; }
      if (response.type === "reconnect") { reconnectToken = response.reconnect_token ?? null; reconnectUrl = response.reconnect_url ?? null; return; }
      if (response.type === "reconnected") {
        reconnectToken = response.reconnect_token ?? reconnectToken;
        // The replay log overflowed during the wait: what was lost can't be sent again, so the saved parts take over.
        if (!replayable) { fail("Soniox dropped the stream."); return; }
        // Resend everything the server hadn't processed yet, in order; from here on messages go out as they come.
        for (const message of sentLog.slice(response.last_request ?? 0)) raw(message);
        caughtUp = true;
        return;
      }
      if (typeof response.seq === "number") { if (response.seq <= lastSeq) return; lastSeq = response.seq; }
      let fin = false;
      if (response.tokens) {
        partials = [];
        for (const token of response.tokens) {
          if (token.text === "<fin>") { fin = true; continue; }
          if (token.text === "<end>") continue;
          if (token.is_final) finals.push(token); else partials.push(token);
        }
        const text: CloudText = {
          final: finalText(),
          partial: partials.map((token) => token.text).join("").trim(),
          finalTokens: finals.map((token) => ({ text: token.text, endMs: token.end_ms ?? 0 })),
          ...(direction([...finals, ...partials]) ? { dir: direction([...finals, ...partials]) } : {}),
        };
        stream.onText(text);
      }
      if (response.finished || fin) {
        if (response.finished) finished = true;
        if (ending) { const done = ending; ending = null; done.resolve(finalText()); }
        if (response.finished) { closed = true; shut(); }
      }
    };

    const wire = (target: Socket, first: string) => new Promise<void>((resolve, reject) => {
      target.onopen = () => { target.send(first); lastSentAt = Date.now(); openedAt ??= lastSentAt; resolve(); };
      target.onmessage = onMessage as unknown as typeof target.onmessage;
      target.onerror = () => reject(new Error("Soniox couldn't be reached."));
      target.onclose = () => {
        reject(new Error("Soniox closed the connection."));
        if (target !== socket || closed || failed || finished) return;
        void reconnect();
      };
    });

    async function reconnect() {
      if (!reconnectToken || !reconnectUrl || reconnects >= MAX_RECONNECTS) { fail("Soniox dropped the stream."); return; }
      reconnects++;
      caughtUp = false;
      waitingPong = null; // that answer died with the old connection
      log("soniox: reconnecting");
      const target = reconnectUrl === url || /^wss:\/\/[a-z0-9.-]+\.soniox\.com\//.test(reconnectUrl) ? reconnectUrl : null;
      if (!target) { fail("Soniox sent a reconnect address that isn't Soniox's."); return; }
      socket = connect(target, key);
      try { await wire(socket, JSON.stringify({ type: "reconnect", reconnect_token: reconnectToken, last_seq: lastSeq })); } catch { /* its onclose tries again; a second try from here would run beside it */ }
    }

    const pinger = setInterval(() => {
      if (closed || failed || ending || finished) return;
      if (waitingPong !== null && Date.now() - waitingPong > pingMs) { waitingPong = null; try { socket.close(); } catch { /* reconnect follows */ } return; }
      if (Date.now() - lastSentAt < pingMs) return;
      waitingPong = Date.now();
      raw(JSON.stringify({ type: "ping", id: ++pingId }));
    }, Math.max(10, Math.floor(pingMs / 4)));
    pinger.unref?.();

    await wire(socket, startMessage(stream.language, stream.terms, stream.languages)).catch((error) => { shut(); throw error; });

    return {
      meta: { provider: SONIOX.id, model: SONIOX.model },
      usage: () => ({ seconds: openedAt === null ? 0 : ((closedAt ?? Date.now()) - openedAt) / 1000, source: "metered" }),
      write(pcm) {
        if (closed || failed || ending) return;
        queue.push(pcm);
        if (!paceTimer) pump();
      },
      sent() {
        if (!queue.length || closed || failed) return Promise.resolve();
        return new Promise<void>((resolve) => drainWaiters.push(resolve));
      },
      end() {
        if (failed) return Promise.reject(new Error("Soniox stopped."));
        if (finished) return Promise.resolve(finalText());
        return new Promise<string>((resolve, reject) => {
          ending = { resolve, reject };
          if (!paceTimer) pump();
        });
      },
      close() {
        if (closed) return;
        closed = true;
        shut();
      },
    };
  }

  /** Opens a stream with no audio and ends it at once: "Key works." or Soniox's own words. Never the key. */
  async function check(key: string): Promise<KeyCheck> {
    let socket: Socket;
    try { socket = connect(url, key); } catch { return { ok: false, message: "Soniox couldn't be reached." }; }
    return new Promise((resolve) => {
      let settled = false;
      const done = (result: KeyCheck) => { if (settled) return; settled = true; clearTimeout(timer); try { socket.close(); } catch { /* closed */ } resolve(result); };
      const timer = setTimeout(() => done({ ok: false, message: "Soniox didn't answer in 10 seconds." }), 10_000);
      // 100 ms of silence, then the end: Soniox finishes a stream only when it got some audio (an empty one is refused).
      socket.onopen = () => {
        socket.send(JSON.stringify({ model: SONIOX.model, audio_format: "pcm_s16le", sample_rate: 16000, num_channels: 1 }));
        socket.send(new Uint8Array(CHECK_SILENCE_BYTES));
        socket.send("");
      };
      socket.onmessage = (event) => {
        let response: Response;
        try { response = JSON.parse(String(event.data)) as Response; } catch { return; }
        if (response.error_code) done(checkReply(response, key));
        else if (response.finished) done({ ok: true, message: "Key works." });
      };
      socket.onerror = () => done({ ok: false, message: "Soniox couldn't be reached." });
      socket.onclose = () => done({ ok: false, message: "Soniox closed the connection before answering." });
    });
  }

  return { id: SONIOX.id, label: SONIOX.label, languages: [...SONIOX.languages], rate: SONIOX.rate, hiddenWithoutKey: true, open, check };
}
