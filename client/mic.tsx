import { useActionHandler, useActionScope, useComposer, useComposers, useRpc, useSubscription, type PluginChatFooterItemProps, type PluginComposer, type PluginComposerItemProps, type PluginNewWorkspaceItemProps } from "@getpaseo/plugin/client";
import { Icon, Shortcut } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Animated, Easing, Text, View } from "react-native";
import { base64ToBytes } from "../shared/audio.ts";
import { cancelRpc, chunkRpc, finishRpc, insertedRpc, retryRpc, startRpc, transcribeOnGetRpc, warmRpc, watchSubscription, wavRpc, type DictationEventInfo, type TranscribeOn } from "../shared/contracts.ts";
import { canRecord, openMic } from "./capture";
import { chooseWhere, deviceName, findThisDevice, isRegistered, onCopiesChange, savedSetting } from "./devices";
import { micButton } from "./placement";
import { Button, IconButton, text } from "./kit";
import { useReducedMotion, Spinner } from "./motion";
import { Router, type HostApi, type Where } from "./route";
import { DictationSession, type SessionView, type Target } from "./session";
import { clock, joinText, tail } from "./text";
import { tabular, withAlpha, type Theme } from "./theme";
import { canSaveFiles, desktopHost, downloadFile, mirror, whenOnline, whenPageHides } from "./web";

export const TOGGLE_ACTION = "toggle";
export const CANCEL_ACTION = "cancel";
export const RECORDING_SCOPE = "recording";
const OFFLINE_NOTE = "Saved on this device. It's sent when you're back online.";


function Watch({ id, onEvent }: { id: string; onEvent: (event: DictationEventInfo) => void }) {
  useSubscription(watchSubscription, { id }, onEvent);
  return null;
}

function RecordingDot({ theme, level }: { theme: Theme; level: number }) {
  const reduced = useReducedMotion();
  const pulse = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduced) return;
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 1, duration: 700, easing: Easing.inOut(Easing.quad), useNativeDriver: false }),
      Animated.timing(pulse, { toValue: 0, duration: 700, easing: Easing.inOut(Easing.quad), useNativeDriver: false }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [reduced]);
  const danger = theme.colors.statusDanger;
  const ring = 8 + Math.round(level * 8);
  return <View style={{ width: 18, height: 18, alignItems: "center", justifyContent: "center" }}>
    <View style={{ position: "absolute", width: ring, height: ring, borderRadius: ring, backgroundColor: withAlpha(danger, 0.22) }} />
    <Animated.View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: danger, opacity: reduced ? 1 : pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 0.45] }) }} />
  </View>;
}

function Bar({ theme, children, tone }: { theme: Theme; children: React.ReactNode; tone?: string }) {
  const c = theme.colors;
  return <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28, paddingLeft: 8, paddingRight: 2, borderRadius: 8, backgroundColor: tone ? withAlpha(tone, 0.1) : c.surface1, borderWidth: 1, borderColor: tone ? withAlpha(tone, 0.28) : c.border, flexShrink: 1, minWidth: 0, maxWidth: "100%" }}>
    {children}
  </View>;
}

type Api = HostApi;
interface Shared {
  session: DictationSession;
  /** Picks where each recording is transcribed: this computer's copy or this host (client/route.ts). */
  router: Router;
  api: { current: Api | null };
  /** The "Transcribe on" setting, read from this host when a recording starts. */
  setting: { current: ((input: Record<string, never>) => Promise<{ transcribeOn: TranscribeOn }>) | null };
  label: { current: string };
  /** The text box the recording started from. */
  target: { current: PluginComposer | null };
  /** A box to fall back on when that one is gone (the chat footer's agent). */
  fallback: { current: PluginComposer | null };
  views: number;
  /** The agent chats on screen and their message boxes, to name a recording's box so it outlives a reload. */
  footers: Map<string, PluginComposer | null>;
  /** Recordings sent from this device after a reload, waiting for their text to reach their chat. */
  recovered: Map<string, string>;
  changed: Set<() => void>;
}
/** One session per host, shared by the toolbar mic, the features-sheet row and the chat footer bar. */
const shared = new Map<string, Shared>();

function insertInto(box: PluginComposer | null, value: string): boolean {
  if (!box) return false;
  try {
    const before = box.prompt;
    box.insertText(before && !/\s$/.test(before) ? ` ${value}` : value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Adds text after what the box holds: for a recording sent after a reload, the cursor is wherever the restored
 * draft put it, so the text goes at the end, a space or line apart from the draft.
 */
export function appendTo(box: PluginComposer | null, value: string): boolean {
  if (!box) return false;
  try {
    box.setPrompt(joinText(box.prompt, value));
    return true;
  } catch {
    return false;
  }
}

function sharedFor(hostId: string): Shared {
  let entry = shared.get(hostId);
  if (entry) return entry;
  const api: Shared["api"] = { current: null };
  const setting: Shared["setting"] = { current: null };
  const label: Shared["label"] = { current: hostId };
  const target: Shared["target"] = { current: null };
  const fallback: Shared["fallback"] = { current: null };
  let session: DictationSession | null = null;
  const router = new Router({
    host: () => api.current,
    hostLabel: () => label.current,
    async choose() {
      const desktop = await desktopHost();
      const saved = await savedSetting(setting.current);
      const hostIsThisDevice = Boolean(desktop?.serverId && desktop.serverId === hostId);
      return chooseWhere({ setting: saved, copy: findThisDevice(desktop), hostIsThisDevice, hostLabel: label.current, desktop });
    },
    isRegistered: (copy) => isRegistered(copy),
    onCopiesChange: (listener) => onCopiesChange(listener),
    emit: (event) => session?.apply(event),
  });
  session = new DictationSession({
    host: hostId,
    api: router,
    openMic,
    mirror,
    insert: (value) => insertInto(target.current, value) || insertInto(fallback.current, value),
    // Its chat inserts the text when it's ready; without a chat (a draft box) it waits in Settings → Dictation.
    recovered: (id, to) => {
      if (!to) return;
      entry!.recovered.set(id, to.agentId);
      for (const listener of entry!.changed) listener();
    },
  });
  entry = { session, router, api, setting, label, target, fallback, views: 0, footers: new Map(), recovered: new Map(), changed: new Set() };
  shared.set(hostId, entry);
  // Never only in memory when a phone freezes the page; parts an earlier page left go to the host by themselves.
  whenPageHides(() => session.persist());
  whenOnline(() => void session.recover());
  return entry;
}

/** Mounts one view of the shared session: keeps its RPCs fresh, and stops a recording nobody can see any more. */
function useShared(host: { id: string; label: string }): { entry: Shared; view: SessionView; where: Where; wav: (input: { id: string }) => Promise<{ wav: string; name: string }> } {
  const entry = sharedFor(host.id);
  entry.api.current = {
    start: useRpc(startRpc), chunk: useRpc(chunkRpc), finish: useRpc(finishRpc), cancel: useRpc(cancelRpc),
    retry: useRpc(retryRpc), inserted: useRpc(insertedRpc), warm: useRpc(warmRpc), wav: useRpc(wavRpc),
  };
  entry.setting.current = useRpc(transcribeOnGetRpc);
  entry.label.current = useHostLabel(host);
  const view: SessionView = useSyncExternalStore((listener) => entry.session.subscribe(listener), () => entry.session.state, () => entry.session.state);
  useSyncExternalStore((listener) => entry.router.subscribe(listener), () => entry.router.revision, () => entry.router.revision);
  const where = entry.router.where(view.id);
  const wav = (input: { id: string }) => entry.router.wav(input);
  // Once per page, when the host is reachable: send what an earlier page left on this device.
  useEffect(() => { void entry.session.recover(); }, [entry]);
  useEffect(() => {
    entry.views++;
    return () => {
      entry.views--;
      // Leaving mid-recording never drops audio: stop, and the text goes in (or waits in Settings).
      setTimeout(() => { if (entry.views === 0 && entry.session.state.phase === "recording") void entry.session.stop(); }, 500);
    };
  }, [entry]);
  return { entry, view, where, wav };
}

/** The host's label, or "this Mac" when the message box's host is the computer the app runs on. */
const thisDeviceLabel = new Map<string, string>();
function useHostLabel(host: { id: string; label: string }): string {
  const [, rerender] = useState(0);
  useEffect(() => {
    if (thisDeviceLabel.has(host.id)) return;
    void desktopHost().then((desktop) => {
      thisDeviceLabel.set(host.id, desktop?.serverId === host.id ? deviceName(desktop.platform) : "");
      rerender((n) => n + 1);
    });
  }, [host.id]);
  return thisDeviceLabel.get(host.id) || host.label;
}

export function MicItem({ theme, host, layout }: PluginComposerItemProps) {
  const composer = useComposer();
  const { entry, view } = useShared(host);
  const session = entry.session;
  // This item is always one icon button of one size (see client/placement.ts): Paseo measures composer items and
  // moves them out of the toolbar when they grow, so the live bar lives in the chat footer (agent chats) or with
  // the New workspace fields, never here. In an agent chat the footer owns the shortcut and Escape.
  const inChat = composer.context === "agent";
  const start = () => { entry.target.current = composer; void session.start({ target: chatOf(entry, composer, inChat) }); };
  const live = view.phase === "recording" || view.phase === "starting";
  const scope = useActionScope(RECORDING_SCOPE, { active: !inChat && live });
  useActionHandler(TOGGLE_ACTION, () => { if (session.busy) void session.stop(); else start(); }, { enabled: !inChat && canRecord() });
  useActionHandler(CANCEL_ACTION, () => { void session.cancel(); }, { scope, enabled: !inChat && live });
  if (!canRecord()) return null;
  const button = micButton(view);
  const press = () => {
    if (button.press === "start") { if (!session.busy) start(); }
    else if (button.press === "stop") void session.stop();
    else if (button.press === "retry") void session.retry();
    else if (button.press === "dismiss") session.dismiss();
  };
  const color = button.tone === "danger" ? theme.colors.statusDanger : button.tone === "warning" ? theme.colors.statusWarning : undefined;
  return <View style={{ flexDirection: "row", alignItems: "center" }}>
    {/* The text arrives through this watch even when no bar is on screen (a draft tab, a folded toolbar). */}
    <SessionWatch entry={entry} view={view} />
    <IconButton icon={button.icon} label={button.label} on={live || undefined} color={color}
      disabled={button.press === null} onPress={press} theme={theme} compact={layout.compact} />
  </View>;
}

/** The agent chat a message box belongs to, when we can tell; kept with the recording so it outlives a reload. */
function chatOf(entry: Shared, composer: PluginComposer, inChat: boolean): Target {
  if (!inChat) return null;
  for (const [agentId, box] of entry.footers) if (box === composer) return { agentId };
  return entry.footers.size === 1 ? { agentId: [...entry.footers.keys()][0] } : null;
}

/** A recording sent after a reload: its text goes in this chat's box when it's ready (to edit, never sent). */
function Recovered({ id, entry, composer, insertedRpcCall }: { id: string; entry: Shared; composer: PluginComposer | null; insertedRpcCall: (input: { id: string }) => Promise<unknown> }) {
  return <Watch id={id} onEvent={(event) => {
    if (event.state !== "done" && event.state !== "failed" && event.state !== "cancelled") return;
    entry.recovered.delete(id);
    for (const listener of entry.changed) listener();
    // A failed one stays in Settings → Dictation with Retry and Download.
    if (event.state === "done" && event.text.trim() && appendTo(composer, event.text.trim())) void insertedRpcCall({ id }).catch(() => undefined);
  }} />;
}

/** The live bar above an agent chat's message box: always on screen while you dictate. */
export function MicFooter({ theme, host, layout, agentId }: PluginChatFooterItemProps) {
  const [composer] = useComposers({ agentId });
  const { entry, view, where, wav } = useShared(host);
  entry.fallback.current = composer ?? entry.fallback.current;
  entry.footers.set(agentId, composer ?? null);
  useEffect(() => () => { entry.footers.delete(agentId); }, [entry, agentId]);
  const recoveredHere = useSyncExternalStore(
    (listener) => { entry.changed.add(listener); return () => { entry.changed.delete(listener); }; },
    () => [...entry.recovered].filter(([, to]) => to === agentId).map(([id]) => id).join(","),
    () => "",
  );
  const markInserted = useRpc(insertedRpc);
  const recovered = recoveredHere ? recoveredHere.split(",").map((id) => <Recovered key={id} id={id} entry={entry} composer={composer ?? null} insertedRpcCall={markInserted} />) : null;
  const session = entry.session;
  const live = view.phase === "recording" || view.phase === "starting";
  const scope = useActionScope(RECORDING_SCOPE, { active: live });
  useActionHandler(TOGGLE_ACTION, () => {
    if (session.busy) { void session.stop(); return; }
    entry.target.current = composer ?? null;
    void session.start({ target: { agentId } });
  }, { enabled: canRecord() && Boolean(composer) });
  useActionHandler(CANCEL_ACTION, () => { void session.cancel(); }, { scope, enabled: live });
  if (!canRecord() || view.phase === "idle") return recovered;
  return <View style={{ paddingHorizontal: layout.compact ? 8 : 0, paddingBottom: 6, alignItems: "flex-start", width: "100%", maxWidth: 560 }}>{recovered}<SessionBar entry={entry} view={view} where={where} wav={wav} theme={theme} layout={layout} /></View>;
}

/** The live bar on the New workspace screen, with the setup fields right above its composer. */
export function MicNewWorkspace({ theme, host, layout }: PluginNewWorkspaceItemProps) {
  const { entry, view, where, wav } = useShared(host);
  // On wide layouts the bar shares one row with the setup fields and the launch control. It takes up to FULL_BAR;
  // when the row squeezes it below that, it drops the live words and the shortcut hint (tight) so it never spills
  // over the launch control. Phones stack the fields, so it gets the whole width there.
  const [tight, setTight] = useState(false);
  useEffect(() => { if (view.phase === "idle") setTight(false); }, [view.phase]);
  // Only for a recording that started in a New workspace composer; an agent chat's has its own footer.
  if (!canRecord() || view.phase === "idle" || entry.target.current?.context !== "new-workspace") return null;
  const bar = <SessionBar entry={entry} view={view} where={where} wav={wav} theme={theme} layout={layout} tight={tight && !layout.compact} />;
  if (layout.compact) return <View style={{ width: "100%" }}>{bar}</View>;
  return <View onLayout={(event) => { if (!tight && event.nativeEvent.layout.width < FULL_BAR - 1) setTight(true); }}
    style={tight ? { flexShrink: 0, alignItems: "flex-start" } : { width: FULL_BAR, flexShrink: 1, minWidth: 0, alignItems: "flex-start" }}>{bar}</View>;
}
const FULL_BAR = 340;

/** This host's recordings come through its subscription; the router reads this computer's on a timer (client/route.ts). */
function SessionWatch({ entry, view }: { entry: Shared; view: SessionView }) {
  return view.id && !entry.router.where(view.id).onDevice && view.phase !== "idle" && view.phase !== "error" ? <Watch id={view.id} onEvent={(event) => entry.session.apply(event)} /> : null;
}

function SessionBar({ entry, view, where, wav, theme, layout, tight = false }: { entry: Shared; view: SessionView; where: Where; wav: (input: { id: string }) => Promise<{ wav: string; name: string }>; theme: Theme; layout: PluginComposerItemProps["layout"]; /** Little room: no live words, no shortcut hint. */ tight?: boolean }) {
  const short = layout.compact || tight;
  const session = entry.session;
  const c = theme.colors;
  const t = text(c);
  const watch = <SessionWatch entry={entry} view={view} />;

  if (view.phase === "idle") return null;

  if (view.phase === "starting" || view.phase === "recording") {
    return <>{watch}<Bar theme={theme} tone={c.statusDanger}>
      <RecordingDot theme={theme} level={view.level} />
      <Text style={{ ...t.meta, color: c.foreground, ...tabular }}>{clock(view.seconds)}</Text>
      {short ? null : <Text numberOfLines={1} style={{ ...t.meta, flexShrink: 0 }}>on {where.label}</Text>}
      {tight ? null : <Text numberOfLines={!view.message && !view.text && !view.offline && where.note ? 2 : 1} style={{ ...t.meta, flexShrink: 1, minWidth: 0 }} accessibilityHint={where.note ?? undefined}>{view.message ?? (view.offline ? OFFLINE_NOTE : view.text ? tail(view.text) : where.note ?? (view.phase === "starting" ? "Starting the mic…" : "Listening…"))}</Text>}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
        <IconButton icon="X" label="Cancel dictation" onPress={() => void session.cancel()} theme={theme} compact={layout.compact} />
        <Button title="Done" icon="Check" kind="primary" small inRow compact={layout.compact} onPress={() => void session.stop()} theme={theme} accessibilityLabel="Stop and insert the text" />
        {short ? null : <View style={{ marginRight: 6 }}><Shortcut action={TOGGLE_ACTION} /></View>}
      </View>
    </Bar></>;
  }

  if (view.phase === "transcribing") {
    const left = view.pending > 1 ? ` · ${view.pending} parts left` : "";
    return <>{watch}<Bar theme={theme}>
      <Spinner color={c.foregroundMuted} size={12} label="Transcribing" />
      <Text numberOfLines={(view.ended || view.offline || where.note) && !tight ? 2 : 1} style={{ ...t.meta, flexShrink: 1 }} accessibilityHint={where.note ?? undefined}>{tight ? "Transcribing…" : view.ended ?? (view.offline ? OFFLINE_NOTE : where.note ?? (view.saved ? `Still transcribing on ${where.label}, your recording is saved${left}` : `Saving your recording on ${where.label}…`))}</Text>
    </Bar></>;
  }

  const download = async () => {
    if (!view.id) return;
    const file = await wav({ id: view.id });
    downloadFile(base64ToBytes(file.wav), file.name);
  };
  if (view.phase === "failed") {
    return <>{watch}<Bar theme={theme} tone={c.statusWarning}>
      <Icon name="TriangleAlert" size={14} color={c.statusWarning} />
      <Text numberOfLines={1} style={{ ...t.meta, color: c.foreground, flexShrink: 1 }} accessibilityHint={view.message ?? undefined}>{short ? "Couldn't transcribe" : "Couldn't transcribe. Your recording is saved."}</Text>
      <Button title="Retry" icon="RotateCw" small inRow compact={layout.compact} onPress={() => void session.retry()} theme={theme} />
      {!canSaveFiles() ? null : short
        ? <IconButton icon="Download" label="Download the recording (.wav)" onPress={() => void download()} theme={theme} compact={layout.compact} />
        : <Button title="Download" icon="Download" small inRow compact={layout.compact} kind="ghost" onPress={() => void download()} theme={theme} accessibilityLabel="Download the recording (.wav)" />}
      <IconButton icon="X" label="Dismiss (it stays in Settings)" onPress={() => session.dismiss()} theme={theme} compact={layout.compact} />
    </Bar></>;
  }

  // "error" (the mic or the engine couldn't start) and "done" (the text box went away).
  return <Bar theme={theme} tone={view.phase === "error" ? c.statusDanger : undefined}>
    <Icon name={view.phase === "error" ? "MicOff" : "Check"} size={14} color={view.phase === "error" ? c.statusDanger : c.foregroundMuted} />
    <Text numberOfLines={2} style={{ ...t.meta, color: c.foreground, flexShrink: 1 }}>{view.message}</Text>
    <IconButton icon="X" label="Dismiss" onPress={() => session.dismiss()} theme={theme} compact={layout.compact} />
  </Bar>;
}
