// A stand-in cloud provider for tests and renders (PASEO_DICTATION_FAKE_CLOUD=1): no network, invented words only.
// Each audio write adds the word for its first byte as partial text; every second write makes the partials final;
// end() answers with every word. Never registered unless that variable is set.
import type { CloudProvider, CloudStream, CloudStreamOptions } from "./cloud.ts";

export const WORDS = ["amber", "kettle", "orbit", "velvet", "lantern", "pebble", "meadow", "copper", "harbor", "sparrow"];
export const wordFor = (pcm: Uint8Array) => WORDS[pcm[0]! % WORDS.length]!;

export interface FakeCloud extends CloudProvider {
  /** Every stream opened, with what it was given. */
  opened: { key: string; language: string; terms?: string[]; writes: Uint8Array[]; ended: boolean; closed: boolean }[];
  /** What check(key) answers. */
  checkResult: { ok: boolean; message: string; refused?: boolean };
  failOpen: boolean;
  /** The stream errors after this many writes. */
  failAfterWrites: number | null;
  /** end() never answers. */
  hangEnd: boolean;
  /** end() keeps answering (its text again, every 50 ms) for this long before the final text: a slow provider. */
  slowEndMs: number;
  /** Hears no words at all: no text while streaming, and end() answers "" (a provider that hears nothing). */
  silent: boolean;
}

export function fakeCloud(id = "fake", label = "Invented Cloud"): FakeCloud {
  const fake: FakeCloud = {
    id,
    label,
    languages: ["auto", "en", "he", "he+en"],
    opened: [],
    failOpen: false,
    failAfterWrites: null,
    hangEnd: false,
    slowEndMs: 0,
    silent: false,
    checkResult: { ok: true, message: "Key works." },
    async check() { return fake.checkResult; },
    async open(options: CloudStreamOptions): Promise<CloudStream> {
      if (fake.failOpen) throw new Error("invented provider refused the connection");
      const record = { key: options.key, language: options.language, ...(options.terms ? { terms: options.terms } : {}), ...(options.languages ? { languages: options.languages } : {}), writes: [] as Uint8Array[], ended: false, closed: false };
      fake.opened.push(record);
      const final: string[] = [];
      const finalTokens: { text: string; endMs: number }[] = [];
      let partial: { text: string; endMs: number }[] = [];
      let ms = 0;
      return {
        meta: { provider: id, model: "invented-1" },
        write(pcm) {
          if (record.closed) return;
          record.writes.push(pcm);
          if (fake.failAfterWrites !== null && record.writes.length > fake.failAfterWrites) {
            queueMicrotask(() => options.onError(new Error("invented provider dropped the stream")));
            return;
          }
          ms += pcm.length / 32;
          if (fake.silent) return;
          partial.push({ text: wordFor(pcm), endMs: ms });
          // Tokens carry their own spacing, like the real thing: joined with "" they read right.
          if (partial.length >= 2) { final.push(...partial.map((word) => word.text)); finalTokens.push(...partial.map((word) => ({ text: ` ${word.text}`, endMs: word.endMs }))); partial = []; }
          // Bytes of 200 and up stand for Hebrew words: the language tags say right to left.
          options.onText({ final: final.join(" "), partial: partial.map((word) => word.text).join(" "), finalTokens: [...finalTokens], dir: pcm[0]! >= 200 ? "rtl" : "ltr" });
        },
        async end() {
          record.ended = true;
          if (fake.hangEnd) return new Promise<string>(() => undefined);
          if (fake.silent) return "";
          for (let waited = 0; waited < fake.slowEndMs && !record.closed; waited += 50) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            options.onText({ final: final.join(" "), partial: partial.map((word) => word.text).join(" "), finalTokens: [...finalTokens] });
          }
          return [...final, ...partial.map((word) => word.text)].join(" ");
        },
        close() { record.closed = true; },
      };
    },
  };
  return fake;
}
