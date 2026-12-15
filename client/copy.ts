// This copy's side of the rendezvous (client/devices.ts): it offers its own host's engine to the other copies in the
// app, through the `rpc` Paseo bound to that host. Every copy does this; the message box picks the one on this
// computer.
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { cancelRpc, chunkRpc, deviceRpc, finishRpc, getRpc, insertedRpc, listRpc, removeRpc, retryRpc, startRpc, statusRpc, warmRpc, wavRpc } from "../shared/contracts.ts";
import { registerCopy, type DeviceEngine } from "./devices";

type Rpc = PluginClientContext["rpc"];

export function engineOn(rpc: Rpc): DeviceEngine {
  return {
    start: (input) => rpc(startRpc, input),
    chunk: (input) => rpc(chunkRpc, input),
    finish: (input) => rpc(finishRpc, input),
    cancel: (input) => rpc(cancelRpc, input),
    retry: (input) => rpc(retryRpc, input),
    inserted: (input) => rpc(insertedRpc, input),
    warm: () => rpc(warmRpc, {}),
    get: (input) => rpc(getRpc, input),
    list: () => rpc(listRpc, {}),
    remove: (input) => rpc(removeRpc, input),
    wav: (input) => rpc(wavRpc, input),
    status: () => rpc(statusRpc, {}),
  };
}

/** Registers once this copy's host says which computer it's on; the returned cleanup unregisters. */
export function joinRendezvous(rpc: Rpc, retryMs = (attempt: number) => Math.min(60_000, 1_000 * 2 ** attempt)): () => void {
  let stopped = false;
  let leave: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const attempt = (n: number) => {
    rpc(deviceRpc, {}).then((device) => {
      if (stopped) return;
      leave = registerCopy({ device, engine: engineOn(rpc) });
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
