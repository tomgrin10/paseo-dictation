import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cancelRpc,
  claimRpc,
  fallbackRpc,
  parkRpc,
  queueRpc,
  queueSubscription,
  chunkRpc,
  deviceRpc,
  getRpc,
  transcribeOnGetRpc,
  transcribeOnSetRpc,
  finishRpc,
  insertedRpc,
  listRpc,
  removeRpc,
  retryRpc,
  startRpc,
  statusRpc,
  warmRpc,
  watchSubscription,
  wavRpc,
  settingsGetRpc,
  settingsSetRpc,
  modelDownloadRpc,
  modelDeleteRpc,
  cloudKeyRpc,
  streamRpc,
  usageGetRpc,
  usageSetRpc,
} from "./shared/contracts.ts";
import { base64ToBytes, bytesToBase64 } from "./shared/audio.ts";
import { DictationService, summarize } from "./server/service.ts";
import { dictationTools } from "./server/tools.ts";
import { paseoDictationTools } from "./server/paseo-dictation-tools.ts";
import type { ConfigApi } from "./server/paseo-link.ts";
import { linkSetRpc, linkStatusRpc } from "./shared/paseo-dictation.ts";

export default function contribute(server: PluginServerContext) {
  const service = new DictationService({ log: (message) => console.error(`[dictation] ${message}`) });
  const started = service.start().catch((error) => console.error(`[dictation] start: ${error.message}`));
  const ready = async () => { await started; };
  // Paseo hands a plugin its API only inside calls, so every call offers it for the "Use for Paseo's dictation" re-check.
  const configOf = (context: { paseo: { config: unknown } }) => context.paseo.config as ConfigApi;
  const offer = (context: { paseo: { config: unknown } }) => { void started.then(() => service.link.offer(configOf(context))); };
  const handle = ((contract: never, handler: (input: unknown, context: { paseo: { config: unknown } }) => unknown) =>
    server.handle(contract, (input: unknown, context: { paseo: { config: unknown } }) => { offer(context); return handler(input, context); })) as unknown as typeof server.handle;

  handle(startRpc, async ({ id, stampedAt, ageMs }) => { await ready(); return summarize(await service.core.start({ id, source: "composer", stampedAt, ageMs })); });
  handle(chunkRpc, async ({ id, seq, pcm }) => { await ready(); return service.core.addChunk(id, seq, base64ToBytes(pcm)); });
  handle(finishRpc, async ({ id, total, intent, target }) => { await ready(); return summarize(await service.core.finish(id, total, { intent, target })); });
  handle(queueRpc, async () => { await ready(); return { items: service.core.queue() }; });
  handle(claimRpc, async ({ id, owner }) => { await ready(); return service.core.claim(id, owner); });
  handle(fallbackRpc, async ({ id, reason }) => { await ready(); return summarize(await service.core.fallback(id, reason)); });
  handle(parkRpc, async ({ id }) => { await ready(); return summarize(await service.core.park(id)); });
  handle(cancelRpc, async ({ id }) => { await ready(); return summarize(await service.core.cancel(id)); });
  handle(retryRpc, async ({ id }) => { await ready(); return summarize(await service.core.retry(id)); });
  handle(insertedRpc, async ({ id }) => { await ready(); return summarize(await service.core.markInserted(id)); });
  handle(removeRpc, async ({ id }) => { await ready(); await service.core.remove(id); return { ok: true }; });
  handle(listRpc, async () => { await ready(); return { recordings: service.list() }; });
  handle(wavRpc, async ({ id }) => {
    await ready();
    const rec = service.require(id);
    const stamp = new Date(rec.createdAt).toISOString().slice(0, 16).replace(/[-:T]/g, "");
    return { wav: bytesToBase64(await service.core.wav(id)), name: `dictation-${stamp}.wav` };
  });
  handle(statusRpc, async () => { await ready(); return service.status(); });
  handle(warmRpc, async () => { await ready(); return service.warm(); });
  handle(settingsGetRpc, async () => { await ready(); return service.dictationSettings(); });
  handle(settingsSetRpc, async (patch) => { await ready(); return service.setDictationSettings(patch); });
  handle(modelDownloadRpc, async ({ id }) => { await ready(); return service.downloadModel(id, "settings"); });
  handle(modelDeleteRpc, async ({ id }) => { await ready(); return service.deleteModel(id, "settings"); });
  handle(cloudKeyRpc, async ({ provider, key }) => { await ready(); return service.setCloudKey(provider, key, "settings"); });
  handle(usageGetRpc, async () => { await ready(); return { usage: await service.dictationUsage() }; });
  handle(usageSetRpc, async (patch) => { await ready(); return { usage: await service.setUsage(patch, "settings") }; });
  handle(streamRpc, async ({ id, at, pcm }) => { await ready(); await service.core.stream(id, at, base64ToBytes(pcm)); return { ok: true }; });
  handle(getRpc, async ({ id }) => { await ready(); const rec = service.core.get(id); return { recording: rec ? summarize(rec) : null }; });
  handle(deviceRpc, async () => service.device());
  handle(transcribeOnGetRpc, async () => ({ transcribeOn: await service.transcribeOn() }));
  handle(transcribeOnSetRpc, async ({ transcribeOn }) => ({ transcribeOn: await service.setTranscribeOn(transcribeOn) }));
  handle(watchSubscription, async ({ id }, { push }) => {
    await ready();
    const rec = service.core.get(id);
    if (rec) void push({ id: rec.id, state: rec.state, text: rec.text, pending: rec.chunks.filter((chunk) => chunk.state === "pending").length, ...(rec.error ? { error: rec.error } : {}) });
    return service.core.subscribe(id, (event) => void push(event));
  });

  handle(queueSubscription, async (_input, { push }) => {
    await ready();
    void push({ items: service.core.queue() });
    return service.core.subscribeQueue((items) => void push({ items }));
  });

  handle(linkStatusRpc, async () => { await ready(); return service.link.status(); });
  handle(linkSetRpc, async ({ on }, context) => { await ready(); return service.link.set(on, configOf(context), { by: "settings" }); });

  const tools = [...dictationTools(service), ...paseoDictationTools(service.link)];
  server.addHook("agent.open.before", async ({ request }, context) => {
    offer(context);
    if (request.purpose === "history" || !request.capabilities.tools) return;
    return { ...request, tools: [...request.tools, ...tools] };
  });

  return async () => {
    await started;
    await service.stop();
  };
}
