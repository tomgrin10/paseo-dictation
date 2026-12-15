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
} from "./shared/contracts.ts";
import { base64ToBytes, bytesToBase64 } from "./shared/audio.ts";
import { DictationService, summarize } from "./server/service.ts";
import { dictationTools } from "./server/tools.ts";

export default function contribute(server: PluginServerContext) {
  const service = new DictationService({ log: (message) => console.error(`[dictation] ${message}`) });
  const started = service.start().catch((error) => console.error(`[dictation] start: ${error.message}`));
  const ready = async () => { await started; };

  server.handle(startRpc, async ({ id, stampedAt, ageMs }) => { await ready(); return summarize(await service.core.start({ id, source: "composer", stampedAt, ageMs })); });
  server.handle(chunkRpc, async ({ id, seq, pcm }) => { await ready(); return service.core.addChunk(id, seq, base64ToBytes(pcm)); });
  server.handle(finishRpc, async ({ id, total, intent, target }) => { await ready(); return summarize(await service.core.finish(id, total, { intent, target })); });
  server.handle(queueRpc, async () => { await ready(); return { items: service.core.queue() }; });
  server.handle(claimRpc, async ({ id, owner }) => { await ready(); return service.core.claim(id, owner); });
  server.handle(fallbackRpc, async ({ id, reason }) => { await ready(); return summarize(await service.core.fallback(id, reason)); });
  server.handle(parkRpc, async ({ id }) => { await ready(); return summarize(await service.core.park(id)); });
  server.handle(cancelRpc, async ({ id }) => { await ready(); return summarize(await service.core.cancel(id)); });
  server.handle(retryRpc, async ({ id }) => { await ready(); return summarize(await service.core.retry(id)); });
  server.handle(insertedRpc, async ({ id }) => { await ready(); return summarize(await service.core.markInserted(id)); });
  server.handle(removeRpc, async ({ id }) => { await ready(); await service.core.remove(id); return { ok: true }; });
  server.handle(listRpc, async () => { await ready(); return { recordings: service.list() }; });
  server.handle(wavRpc, async ({ id }) => {
    await ready();
    const rec = service.require(id);
    const stamp = new Date(rec.createdAt).toISOString().slice(0, 16).replace(/[-:T]/g, "");
    return { wav: bytesToBase64(await service.core.wav(id)), name: `dictation-${stamp}.wav` };
  });
  server.handle(statusRpc, async () => { await ready(); return service.status(); });
  server.handle(warmRpc, async () => { await ready(); return service.warm(); });
  server.handle(settingsGetRpc, async () => { await ready(); return service.dictationSettings(); });
  server.handle(settingsSetRpc, async (patch) => { await ready(); return service.setDictationSettings(patch); });
  server.handle(modelDownloadRpc, async ({ id }) => { await ready(); return service.downloadModel(id, "settings"); });
  server.handle(modelDeleteRpc, async ({ id }) => { await ready(); return service.deleteModel(id, "settings"); });
  server.handle(getRpc, async ({ id }) => { await ready(); const rec = service.core.get(id); return { recording: rec ? summarize(rec) : null }; });
  server.handle(deviceRpc, async () => service.device());
  server.handle(transcribeOnGetRpc, async () => ({ transcribeOn: await service.transcribeOn() }));
  server.handle(transcribeOnSetRpc, async ({ transcribeOn }) => ({ transcribeOn: await service.setTranscribeOn(transcribeOn) }));
  server.handle(watchSubscription, async ({ id }, { push }) => {
    await ready();
    const rec = service.core.get(id);
    if (rec) void push({ id: rec.id, state: rec.state, text: rec.text, pending: rec.chunks.filter((chunk) => chunk.state === "pending").length, ...(rec.error ? { error: rec.error } : {}) });
    return service.core.subscribe(id, (event) => void push(event));
  });

  server.handle(queueSubscription, async (_input, { push }) => {
    await ready();
    void push({ items: service.core.queue() });
    return service.core.subscribeQueue((items) => void push({ items }));
  });

  const tools = dictationTools(service);
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose === "history" || !request.capabilities.tools) return;
    return { ...request, tools: [...request.tools, ...tools] };
  });

  return async () => {
    await started;
    await service.stop();
  };
}
