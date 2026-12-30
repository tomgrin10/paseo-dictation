import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Icon, SettingsCard, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { base64ToBytes } from "../shared/audio.ts";
import { listRpc, removeRpc, retryRpc, statusRpc, transcribeOnGetRpc, transcribeOnSetRpc, wavRpc, type EngineStatusInfo, type RecordingSummary, type TranscribeOn } from "../shared/contracts.ts";
import { canRecord } from "./capture";
import { deviceName, findThisDevice, movedLeftovers, onCopiesChange, type DeviceEngine, type RegisteredCopy } from "./devices";
import { Button, errorText, SettingsGroup, text } from "./kit";
import { SETTINGS_GROUP_GAP } from "./settings-group/index.ts";
import { raised, tabular, type Theme } from "./theme";
import { canSaveFiles, desktopHost, downloadFile, isWeb } from "./web";
import { modelRows, useDictationSettings } from "./models";
import { fallbackWords, transcribeOnRow } from "./choices";
import type { DesktopHost } from "./devices";
import { PaseoDictationRow } from "./paseo-dictation-row";
import { useCloudRows } from "./cloud-key";
import { UsageSection } from "./usage";

const STATE: Record<RecordingSummary["state"], { label: string; icon: string; tone: "muted" | "warning" | "danger" | "fg" }> = {
  recording: { label: "Interrupted", icon: "CirclePause", tone: "warning" },
  transcribing: { label: "Transcribing", icon: "Loader", tone: "muted" },
  done: { label: "Transcribed", icon: "Check", tone: "muted" },
  failed: { label: "Couldn't transcribe", icon: "TriangleAlert", tone: "warning" },
  cancelled: { label: "Cancelled", icon: "X", tone: "muted" },
};

function when(at: number): string {
  const date = new Date(at);
  const today = new Date();
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return date.toDateString() === today.toDateString() ? time : `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}
const length = (seconds: number) => (seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`);
const mb = (bytes: number | null) => (bytes ? `${Math.round(bytes / 1_048_576)} MB` : "");

export function engineLine(status: EngineStatusInfo | undefined): string {
  if (!status) return "Loading…";
  if (status.problem) return status.problem;
  switch (status.state) {
    case "ready": return `Loaded (${mb(status.rssBytes)}). It's unloaded after 10 minutes without dictation.`;
    case "loading": return "Loading…";
    default: return "Loads when you press the mic.";
  }
}

/** Retry, Delete and Download go to the copy that holds the recording. */
type RowApi = Pick<DeviceEngine, "retry" | "remove" | "wav">;

function Row({ rec, api, where, hostLabel, theme, compact, onChange }: { rec: RecordingSummary; api: RowApi; where: string | null; hostLabel: string; theme: Theme; compact: boolean; onChange: () => void }) {
  const local = useDictationSettings().data?.effective.label ?? "the local model";
  const c = theme.colors;
  const t = text(c);
  const { retry, remove, wav } = api;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const state = STATE[rec.state];
  const tone = state.tone === "warning" ? c.statusWarning : state.tone === "danger" ? c.statusDanger : c.foregroundMuted;
  const act = (name: string, run: () => Promise<unknown>) => async () => {
    setBusy(name);
    setError(null);
    try { await run(); onChange(); } catch (failure) { setError(errorText(failure)); } finally { setBusy(null); }
  };
  const kept = rec.deletesAt ? `Deletes ${when(rec.deletesAt)}` : "Kept until you delete it";
  return <View style={{ ...raised(c), backgroundColor: c.surface1, borderRadius: 8, padding: 12, gap: 8 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <Icon name={state.icon} size={14} color={tone} />
      <Text style={{ ...t.label }}>{state.label}</Text>
      <Text style={{ ...t.meta, ...tabular }}>{when(rec.createdAt)} · {length(rec.seconds)}{where ? ` · on ${where}` : ""}{rec.insertedAt ? " · text used" : ""}</Text>
    </View>
    {rec.text ? <Text selectable numberOfLines={3} style={t.body}>{rec.text}</Text> : null}
    {rec.state === "done" && rec.cloudFallback ? <Text style={t.meta}>{fallbackWords(rec.cloudFallback, { local, host: where ?? hostLabel, done: true })}</Text> : null}
    {rec.state === "failed" && rec.error ? <Text style={{ ...t.meta, color: c.statusWarning }}>{rec.error}</Text> : null}
    {error ? <Text style={{ ...t.meta, color: c.statusDanger }}>{error}</Text> : null}
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
      {rec.state === "failed" || rec.state === "recording" || rec.state === "cancelled" ? <Button title={rec.state === "failed" ? "Retry" : "Transcribe"} icon="RotateCw" small compact={compact} loading={busy === "retry"} onPress={act("retry", () => retry({ id: rec.id }))} theme={theme} /> : null}
      {rec.text ? <Button title="Copy text" icon="Copy" small compact={compact} kind="ghost" onPress={act("copy", () => copyText(rec.text))} theme={theme} /> : null}
      {canSaveFiles() ? <Button title="Download" icon="Download" small compact={compact} kind="ghost" loading={busy === "download"} accessibilityLabel="Download the recording (.wav)" onPress={act("download", async () => { const file = await wav({ id: rec.id }); downloadFile(base64ToBytes(file.wav), file.name); })} theme={theme} /> : null}
      <View style={{ flexGrow: 1 }} />
      <Text style={{ ...t.small }}>{kept}</Text>
      {confirm
        ? <Button title="Delete for good" icon="Trash2" small compact={compact} loading={busy === "delete"} onPress={act("delete", () => remove({ id: rec.id }))} theme={theme} />
        : <Button title="Delete" small compact={compact} kind="ghost" onPress={() => setConfirm(true)} theme={theme} accessibilityLabel="Delete this recording and its audio" />}
    </View>
  </View>;
}

/** This computer's copy, when this screen belongs to another host (so its recordings are listed here too). */
function useThisDeviceCopy(hostId: string): RegisteredCopy | null {
  const [copy, setCopy] = useState<RegisteredCopy | null>(null);
  useEffect(() => {
    let live = true;
    const look = () => void desktopHost().then((desktop) => {
      if (!live) return;
      setCopy(desktop && desktop.serverId !== hostId ? findThisDevice(desktop) : null);
    });
    look();
    const stop = onCopiesChange(look);
    return () => { live = false; stop(); };
  }, [hostId]);
  return copy;
}

/** The desktop app's own host, or null on a phone or in a browser. */
function useDesktop(): DesktopHost | null | undefined {
  const [desktop, setDesktop] = useState<DesktopHost | null | undefined>(undefined);
  useEffect(() => { let live = true; void desktopHost().then((found) => { if (live) setDesktop(found); }); return () => { live = false; }; }, []);
  return desktop;
}

/** #7's "Transcribe on" for this host's message boxes: Auto, this computer, or the host by its label. Null when there's nothing to choose. */
function useTranscribeOnRow({ hostId, hostLabel, installed }: { hostId: string; hostLabel: string; installed: boolean }): ReactNode {
  const desktop = useDesktop();
  const get = useRpc(transcribeOnGetRpc);
  const set = useRpc(transcribeOnSetRpc);
  const saved = useQuery({ queryKey: ["dictation", "transcribe-on", hostId], queryFn: () => get({}) });
  const [value, setValue] = useState<TranscribeOn | null>(null);
  const row = transcribeOnRow({ desktopPlatform: desktop?.platform ?? null, hostIsThisDevice: desktop?.serverId === hostId, hostLabel, installed });
  if (!row || !saved.data) return null;
  const current = value ?? saved.data.transcribeOn;
  return <SettingsSelect label="Transcribe on" hint={row.hint(current)} value={current} options={row.options}
    onValueChange={(next) => { setValue(next as TranscribeOn); void set({ transcribeOn: next as TranscribeOn }).then(() => saved.refetch(), () => setValue(null)); }} />;
}

export function SettingsScreen({ theme, host, layout }: PluginSurfaceProps) {
  const t = text(theme.colors);
  const list = useRpc(listRpc);
  const status = useRpc(statusRpc);
  const hostApi: RowApi = { retry: useRpc(retryRpc), remove: useRpc(removeRpc), wav: useRpc(wavRpc) };
  const device = useThisDeviceCopy(host.id);
  const settings = useDictationSettings();
  const cloudRows = useCloudRows({ theme, compact: layout.compact, hostLabel: host.label, api: settings });
  const transcribeOn = useTranscribeOnRow({ hostId: host.id, hostLabel: host.label, installed: Boolean(device) });
  const recordings = useQuery({ queryKey: ["dictation", "list"], queryFn: () => list({}), refetchInterval: 5_000 });
  const deviceRecordings = useQuery({ queryKey: ["dictation", "list", "this-device", device ? "on" : "off"], queryFn: () => device ? device.engine.list({}) : Promise.resolve({ recordings: [] }), refetchInterval: 5_000, enabled: Boolean(device) });
  const engine = useQuery({ queryKey: ["dictation", "status"], queryFn: () => status({}), refetchInterval: 5_000 });
  const deviceLabel = device ? deviceName(device.device.platform) : null;
  // Both lists, newest first; a recording that moved to this host mid-way shows once, from this host.
  const hostItems = recordings.data?.recordings ?? [];
  const seen = new Set(hostItems.map((rec) => rec.id));
  const items: { rec: RecordingSummary; api: RowApi; where: string | null }[] = [
    ...hostItems.map((rec) => ({ rec, api: hostApi, where: deviceLabel ? host.label : null })),
    ...(device ? (deviceRecordings.data?.recordings ?? []).filter((rec) => !seen.has(rec.id)).map((rec) => ({ rec, api: device.engine as RowApi, where: deviceLabel })) : []),
  ].sort((a, b) => b.rec.createdAt - a.rec.createdAt);
  const refresh = () => { void recordings.refetch(); void deviceRecordings.refetch(); void engine.refetch(); };
  // A recording that moved to this host leaves its first parts on this computer: once it's done here, cancel the
  // leftover there so its 24 h cleanup deletes it (best effort; the next refresh tries again).
  const leftovers = device ? movedLeftovers(hostItems, deviceRecordings.data?.recordings ?? []) : [];
  const leftoverKey = leftovers.join(",");
  useEffect(() => {
    if (!device || !leftovers.length) return;
    for (const id of leftovers) void device.engine.cancel({ id }).catch(() => undefined);
  }, [device, leftoverKey]);
  // The page leaves a group's distance at its end too: with one host, Paseo puts its "Details" heading right under it.
  return <View style={{ gap: SETTINGS_GROUP_GAP, paddingBottom: SETTINGS_GROUP_GAP }}>
    <SettingsGroup title="Engine" theme={theme} compact={layout.compact}><SettingsCard>
      <SettingsRow label={engine.data?.model ?? "Local speech model"} hint={engine.error ? errorText(engine.error) : engineLine(engine.data)} />
      {cloudRows}
      {modelRows({ theme, api: settings, compact: layout.compact })}
      {transcribeOn}
      <SettingsRow label="On this device" hint={canRecord() ? "The mic is in the message box. Press it, or Cmd+Alt+D (Ctrl+Alt+D), to dictate; Esc cancels. You can change the keys in Settings → Shortcuts." : "This app doesn't give plugins the microphone yet. Turn on \"Use for Paseo's dictation\" below and Paseo's own mic uses this engine."} />
      <PaseoDictationRow />
    </SettingsCard></SettingsGroup>
    <UsageSection theme={theme} compact={layout.compact} />
    <SettingsGroup title="Recent recordings" theme={theme} compact={layout.compact}>
      <Text style={t.meta}>Every recording is saved before it's transcribed. It's deleted 24 hours after its text is used; anything else stays until you delete it.</Text>
      {recordings.error ? <Text style={{ ...t.meta, color: theme.colors.statusDanger }}>{errorText(recordings.error)}</Text> : null}
      {recordings.isLoading ? <Text style={t.meta}>Loading…</Text> : items.length === 0 ? <Text style={t.meta}>No recordings yet.</Text> : null}
      <View style={{ gap: 8 }}>{items.map((item) => <Row key={`${item.where ?? ""}/${item.rec.id}`} rec={item.rec} api={item.api} where={item.where} hostLabel={host.label} theme={theme} compact={layout.compact} onChange={refresh} />)}</View>
    </SettingsGroup>
  </View>;
}
