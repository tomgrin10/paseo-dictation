// "Use for Paseo's dictation": one switch at the end of Settings → Engine.
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { linkSetRpc, linkStatusRpc, type LinkStatusInfo } from "../shared/paseo-dictation.ts";
import { errorText } from "./kit";

export function linkHint(status: LinkStatusInfo | undefined): string {
  if (!status) return "Loading…";
  if (status.wanted && status.active) {
    return `Paseo's own dictation, on the phone apps too, uses this engine, and every recording is saved here. Turning it off puts back ${status.previous ?? "Paseo's previous setting"}.`;
  }
  if (status.wanted) return "On, waiting for the engine. Paseo's dictation keeps its own setting until this engine can run.";
  return "Paseo's own dictation, on the phone apps too, would use this engine and save every recording here.";
}

export function PaseoDictationRow() {
  const get = useRpc(linkStatusRpc);
  const set = useRpc(linkSetRpc);
  const status = useQuery({ queryKey: ["dictation", "paseoLink"], queryFn: () => get({}), refetchInterval: 5_000 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onValueChange = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try { await set({ on }); } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); void status.refetch(); }
  };
  const problem = error ?? status.data?.problem ?? (status.error ? errorText(status.error) : null);
  return <SettingsSwitch
    label="Use for Paseo's dictation"
    hint={linkHint(status.data)}
    error={problem}
    value={status.data?.wanted ?? false}
    disabled={busy || !status.data}
    onValueChange={(on) => void onValueChange(on)}
    testID="dictation-use-for-paseo"
  />;
}
