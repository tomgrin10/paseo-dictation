// A stand-in cloud provider for tests and renders (PASEO_DICTATION_FAKE_CLOUD=1): no network, invented words only.
// Each audio write adds the word for its first byte as partial text; every second write makes the partials final;
// end() answers with every word. Never registered unless that variable is set.
import type { CloudProvider, CloudStream, CloudStreamOptions } from "./cloud.ts";

export const WORDS = ["amber", "kettle", "orbit", "velvet", "lantern", "pebble", "meadow", "copper", "harbor", "sparrow"];
export const wordFor = (pcm: Uint8Array) => WORDS[pcm[0]! % WORDS.length]!;

export interface FakeCloud extends CloudProvider {
  /** Every stream opened, with what it was given. */
  opened: { key: string; language: string; writes: Uint8Array[]; ended: boolean; closed: boolean }[];
  failOpen: boolean;
  /** The stream errors after this many writes. */
  failAfterWrites: number | null;
  /** end() never answers. */
  hangEnd: boolean;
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
    async open(options: CloudStreamOptions): Promise<CloudStream> {
      if (fake.failOpen) throw new Error("invented provider refused the connection");
      const record = { key: options.key, language: options.language, writes: [] as Uint8Array[], ended: false, closed: false };
      fake.opened.push(record);
      const final: string[] = [];
      let partial: string[] = [];
      return {
        meta: { provider: id, model: "invented-1" },
        write(pcm) {
          if (record.closed) return;
          record.writes.push(pcm);
          if (fake.failAfterWrites !== null && record.writes.length > fake.failAfterWrites) {
            queueMicrotask(() => options.onError(new Error("invented provider dropped the stream")));
            return;
          }
          partial.push(wordFor(pcm));
          if (partial.length >= 2) { final.push(...partial); partial = []; }
          options.onText({ final: final.join(" "), partial: partial.join(" ") });
        },
        async end() {
          record.ended = true;
          if (fake.hangEnd) return new Promise<string>(() => undefined);
          return [...final, ...partial].join(" ");
        },
        close() { record.closed = true; },
      };
    },
  };
  return fake;
}
