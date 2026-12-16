// The cloud engine's providers (server/dictation-core/cloud.ts). Each provider is one adapter added here with its own
// NETWORK_EXCEPTIONS row in tests/plugin.test.ts.
// Soniox (Q300) is staged (CloudProvider.staged): nothing shows until a key is saved, and it's the default only once
// cloudDefault is set, after Tom's mixed Hebrew + English check.
// PASEO_DICTATION_FAKE_CLOUD=1 adds the invented stand-in for renders and end-to-end runs; it never touches the network.
// PASEO_DICTATION_FAKE_CLOUD=drop: the same, dropping each stream after a few writes (renders the fallback).
// PASEO_DICTATION_FAKE_CLOUD=staged: the same, staged like Soniox (renders the stages).
import type { CloudProvider } from "./dictation-core/cloud.ts";
import { fakeCloud } from "./dictation-core/fake-cloud.ts";
import { sonioxProvider } from "./soniox.ts";

export function cloudProviders(env: NodeJS.ProcessEnv = process.env, log?: (line: string) => void): CloudProvider[] {
  const providers: CloudProvider[] = [];
  providers.push(sonioxProvider({ ...(log ? { log } : {}) }));
  const mode = env.PASEO_DICTATION_FAKE_CLOUD;
  if (mode === "1" || mode === "drop" || mode === "staged") {
    // An invented name as short as a real one ("Soniox"), so the bar's notes render as they will.
    const fake = fakeCloud("fake", "Zorbel");
    if (mode === "drop") fake.failAfterWrites = 8;
    if (mode === "staged") fake.staged = true;
    providers.push(fake);
  }
  return providers;
}
