// This copy's side of the rendezvous (client/devices.ts): it offers its own host's engine to the other copies in the
// app, through the `rpc` Paseo bound to that host. Every copy does this; the message box picks the one on this
// computer.
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  cancelRpc, chunkRpc, claimRpc, deviceRpc, fallbackRpc, finishRpc, getRpc, insertedRpc, listRpc, parkRpc, queueRpc, queueSubscription,
  removeRpc, retryRpc, startRpc, statusRpc, streamRpc, warmRpc, wavRpc, type QueueItem,
} from "../shared/contracts.ts";
import { registerCopy, type DeviceEngine } from "./devices.ts";

type Rpc = PluginClientContext["rpc"];
/** The setup context's own subscribe (not the hook), bound to this copy's host. Older Paseo: absent. */
export type Subscribe = (contract: typeof queueSubscription, input: Record<string, never>, onEvent: (event: { items: QueueItem[] }) => void) => (() => void) & { ready?: Promise<void> };

export interface EngineOptions {
  subscribe?: Subscribe | null;
  pollMs?: number;
}

export function engineOn(rpc: Rpc, options: EngineOptions = {}): DeviceEngine {
  // Recordings started through this engine and not finished or cancelled yet: the line is read while any is going.
  const going = new Set<string>();
  const kicks = new Set<() => void>();
  const kick = () => { for (const wake of [...kicks]) wake(); };
  return {
    start: (input) => { going.add(input.id); kick(); return rpc(startRpc, input); },
    chunk: (input) => rpc(chunkRpc, input),
    stream: (input) => rpc(streamRpc, input),
    finish: (input) => rpc(finishRpc, input).finally(() => { going.delete(input.id); kick(); }),
    cancel: (input) => rpc(cancelRpc, input).finally(() => { going.delete(input.id); kick(); }),
    retry: (input) => rpc(retryRpc, input).finally(kick),
    inserted: (input) => rpc(insertedRpc, input),
    warm: () => rpc(warmRpc, {}),
    get: (input) => rpc(getRpc, input),
    list: () => rpc(listRpc, {}),
    remove: (input) => rpc(removeRpc, input),
    wav: (input) => rpc(wavRpc, input),
    status: () => rpc(statusRpc, {}),
    queue: () => rpc(queueRpc, {}),
    claim: (input) => rpc(claimRpc, input),
    fallback: (input) => rpc(fallbackRpc, input),
    park: (input) => rpc(parkRpc, input),
    watchQueue(listener) {
      let stopped = false;
      if (options.subscribe) {
        try {
          const handle = options.subscribe(queueSubscription, {}, (event) => { if (!stopped) listener(event.items); });
          handle.ready?.catch(() => { if (!stopped) listener(null); });
          return () => { stopped = true; handle(); };
        } catch { /* no subscription here: read the line instead */ }
      }
      return pollQueue(() => rpc(queueRpc, {}), listener, () => going.size > 0, kicks, options.pollMs ?? 1_000, () => stopped, () => { stopped = true; });
    },
  };
}

/** Reads the line now, then every `ms` while it has items or `busy()`; idle otherwise until `kicks` wakes it. */
function pollQueue(read: () => Promise<{ items: QueueItem[] }>, listener: (items: QueueItem[] | null) => void, busy: () => boolean, kicks: Set<() => void>, ms: number, stopped: () => boolean, stop: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let reading = false;
  let keepGoing = true;
  const tick = () => {
    timer = null;
    if (stopped() || reading) return;
    reading = true;
    read().then(({ items }) => { keepGoing = items.length > 0; if (!stopped()) listener(items); }, () => { keepGoing = true; if (!stopped()) listener(null); })
      .finally(() => { reading = false; if (!stopped() && (keepGoing || busy()) && !timer) timer = setTimeout(tick, ms); });
  };
  const wake = () => { if (!stopped() && !timer && !reading) timer = setTimeout(tick, 0); };
  kicks.add(wake);
  tick();
  return () => { stop(); kicks.delete(wake); if (timer) clearTimeout(timer); timer = null; };
}

/** Registers once this copy's host says which computer it's on; the returned cleanup unregisters. */
export function joinRendezvous(rpc: Rpc, retryMs = (attempt: number) => Math.min(60_000, 1_000 * 2 ** attempt), subscribe: Subscribe | null = null): () => void {
  let stopped = false;
  let leave: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const attempt = (n: number) => {
    rpc(deviceRpc, {}).then((device) => {
      if (stopped) return;
      leave = registerCopy({ device, engine: engineOn(rpc, { subscribe }) });
    }, () => {
      // An older host without dictation.device, or not connected yet: try again later.
      if (!stopped) timer = setTimeout(() => attempt(n + 1), retryMs(n));
    });
  };
  attempt(0);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    leave?.();
  };
}
