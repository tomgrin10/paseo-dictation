// Audio helpers shared by the recorder (client) and the engine (server). No Paseo, DOM or node: imports.

export const SAMPLE_RATE = 16_000;
/** A chunk is cut at the first pause after this many seconds... */
export const CHUNK_MIN_SECONDS = 6;
/** ...and at this many seconds when nobody pauses. */
export const CHUNK_MAX_SECONDS = 10;
const PAUSE_WINDOW_SECONDS = 0.1;
const PAUSE_RMS = 0.012;
/** How far past the first quiet window the cutter looks for the quietest place to cut. */
const PAUSE_LOOKAHEAD_SECONDS = 0.5;

/** Linear-interpolation resample of mono float audio to 16 kHz. 16 kHz input is returned as is. */
export function resampleTo16k(input: Float32Array, rate: number): Float32Array {
  if (rate === SAMPLE_RATE) return input;
  const ratio = rate / SAMPLE_RATE;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const at = i * ratio;
    const left = Math.floor(at);
    const right = Math.min(left + 1, input.length - 1);
    const frac = at - left;
    out[i] = input[left] * (1 - frac) + input[right] * frac;
  }
  return out;
}

export function floatToPcm16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

export function pcm16ToFloat(input: Int16Array): Float32Array {
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) out[i] = input[i] / 32768;
  return out;
}

/** Wraps raw 16 kHz mono PCM16 bytes in a WAV header. */
export function pcm16ToWav(pcm: Uint8Array, rate = SAMPLE_RATE): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  const view = new DataView(out.buffer);
  const ascii = (at: number, text: string) => { for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i); };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.length, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

function rms(samples: Float32Array, from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, to - from));
}

/** Below this, a 100 ms window is room noise, not speech (about -44 dBFS). */
const SILENT_RMS = 0.006;

/**
 * True when no 100 ms window of the PCM16 part rises above room noise. Whisper makes up text for silence ("Thank
 * you."), so silent parts never reach the engine.
 */
export function isSilent(pcm: Uint8Array): boolean {
  const bytes = pcm.byteOffset % 2 ? pcm.slice() : pcm;
  const samples = pcm16ToFloat(new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2)));
  const window = SAMPLE_RATE / 10;
  for (let at = 0; at < samples.length; at += window) {
    if (rms(samples, at, Math.min(samples.length, at + window)) >= SILENT_RMS) return false;
  }
  return true;
}

/**
 * Cuts 16 kHz audio into chunks for transcription while recording: at the first pause after
 * CHUNK_MIN_SECONDS, or at CHUNK_MAX_SECONDS. Cutting at a pause keeps words whole, so each chunk
 * transcribes on its own and stop-to-text is only the last chunk.
 */
export class ChunkCutter {
  private buffer = new Float32Array(0);

  *push(samples: Float32Array): Generator<Float32Array> {
    const next = new Float32Array(this.buffer.length + samples.length);
    next.set(this.buffer);
    next.set(samples, this.buffer.length);
    this.buffer = next;
    for (;;) {
      const cut = this.findCut();
      if (cut === null) return;
      yield this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut);
    }
  }

  /** What's buffered and not cut yet (a copy), for the session's periodic tail write. */
  peek(): Float32Array {
    return this.buffer.slice();
  }

  /** What's left after stop, or null when nothing is. */
  flush(): Float32Array | null {
    const rest = this.buffer;
    this.buffer = new Float32Array(0);
    return rest.length ? rest : null;
  }

  private findCut(): number | null {
    const min = CHUNK_MIN_SECONDS * SAMPLE_RATE;
    const max = CHUNK_MAX_SECONDS * SAMPLE_RATE;
    const window = Math.round(PAUSE_WINDOW_SECONDS * SAMPLE_RATE);
    const end = Math.min(this.buffer.length, max);
    for (let at = min; at + window <= end; at += window) {
      if (rms(this.buffer, at, at + window) >= PAUSE_RMS) continue;
      // A pause starts while the last word is still fading. Cut at the quietest window of the next PAUSE_LOOKAHEAD
      // seconds, so the fade stays with its word and the next part doesn't start with a scrap of it (Whisper makes up
      // text for a scrap: "Thank you.", "… … …"). Wait for that audio unless the part is at its longest.
      const last = at + Math.round(PAUSE_LOOKAHEAD_SECONDS * SAMPLE_RATE);
      if (last + window > this.buffer.length && this.buffer.length < max) return null;
      let best = at;
      let quietest = Infinity;
      for (let probe = at; probe <= last && probe + window <= end; probe += window) {
        const level = rms(this.buffer, probe, probe + window);
        if (level < quietest) { quietest = level; best = probe; }
      }
      return best + Math.floor(window / 2);
    }
    return this.buffer.length >= max ? max : null;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
