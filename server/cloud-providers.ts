// The cloud engine's providers (server/dictation-core/cloud.ts). None ships yet: Tom picks one (Q299), and each
// provider is one adapter added here with its own NETWORK_EXCEPTIONS row in tests/plugin.test.ts.
// PASEO_DICTATION_FAKE_CLOUD=1 adds the invented stand-in for renders and end-to-end runs; it never touches the network.
// PASEO_DICTATION_FAKE_CLOUD=drop: the same, dropping each stream after a few writes (renders the fallback).
import type { CloudProvider } from "./dictation-core/cloud.ts";
import { fakeCloud } from "./dictation-core/fake-cloud.ts";

export function cloudProviders(env: NodeJS.ProcessEnv = process.env): CloudProvider[] {
  const mode = env.PASEO_DICTATION_FAKE_CLOUD;
  if (mode !== "1" && mode !== "drop") return [];
  const fake = fakeCloud();
  if (mode === "drop") fake.failAfterWrites = 8;
  return [fake];
}
