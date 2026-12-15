import { useActionHandler, useActionScope, useComposer, useComposers, usePaseo, useRpc, useSubscription, type AgentRef, type PluginChatFooterItemProps, type PluginComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { Animated, Easing, Text, View } from "react-native";
import { base64ToBytes } from "../shared/audio.ts";
import { cancelRpc, chunkRpc, finishRpc, insertedRpc, retryRpc, startRpc, warmRpc, watchSubscription, wavRpc, type DictationEventInfo } from "../shared/contracts.ts";
import { canRecord, openMic } from "./capture";
import { Button, IconButton, text } from "./kit";
import { useReducedMotion, Spinner } from "./motion";
import { DictationSession, type SendResult, type SessionApi, type SessionView } from "./session";
import { clock, joinPrompt, tail } from "./text";
import { tabular, withAlpha, type Theme } from "./theme";
import { canSaveFiles, captureEnter, downloadFile, mirror, paneHasAttachments } from "./web";

export const TOGGLE_ACTION = "toggle";
export const CANCEL_ACTION = "cancel";
/** Enter while recording: send the text, like Paseo's own dictation. */
export const SEND_ACTION = "send";
const ATTACHMENTS_STAY = "Added to the box with your attachments. Press Enter to send.";
export const RECORDING_SCOPE = "recording";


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

type Api = SessionApi;
interface Shared {
  session: DictationSession;
  api: { current: Api | null };
  /** The text box the recording started from. */
  target: { current: PluginComposer | null };
  /** A box to fall back on when that one is gone (the chat footer's agent). */
  fallback: { current: PluginComposer | null };
  views: number;
}
/** One session per host, shared by the toolbar mic, the features-sheet row and the chat footer bar. */
const shared = new Map<string, Shared>();

function insertInto(box: PluginComposer | null, value: string): boolean {
  if (!box) return false;
  try {
    const before = box.prompt;
    box.insertText(joinPrompt(before, value).slice(before.length));
    return true;
  } catch {
    return false;
  }
}

function sharedFor(hostId: string): Shared {
  let entry = shared.get(hostId);
  if (entry) return entry;
  const api: Shared["api"] = { current: null };
  const call = <K extends keyof Api>(name: K) => ((input: never) => {
    if (!api.current) return Promise.reject(new Error("Dictation isn't connected to its host yet."));
    return (api.current[name] as (input: never) => Promise<unknown>)(input);
  }) as Api[K];
  const target: Shared["target"] = { current: null };
  const fallback: Shared["fallback"] = { current: null };
  const session = new DictationSession({
    host: hostId,
    api: { start: call("start"), chunk: call("chunk"), finish: call("finish"), cancel: call("cancel"), retry: call("retry"), inserted: call("inserted"), warm: call("warm") },
    openMic,
    mirror,
    insert: (value) => insertInto(target.current, value) || insertInto(fallback.current, value),
  });
  entry = { session, api, target, fallback, views: 0 };
  shared.set(hostId, entry);
  return entry;
}

/** Mounts one view of the shared session: keeps its RPCs fresh, and stops a recording nobody can see any more. */
function useShared(hostId: string): { entry: Shared; view: SessionView; wav: ReturnType<typeof useRpc<typeof wavRpc.input, typeof wavRpc.output>> } {
  const entry = sharedFor(hostId);
  entry.api.current = {
    start: useRpc(startRpc), chunk: useRpc(chunkRpc), finish: useRpc(finishRpc), cancel: useRpc(cancelRpc),
    retry: useRpc(retryRpc), inserted: useRpc(insertedRpc), warm: useRpc(warmRpc),
  };
  const wav = useRpc(wavRpc);
  const view: SessionView = useSyncExternalStore((listener) => entry.session.subscribe(listener), () => entry.session.state, () => entry.session.state);
  useEffect(() => {
    entry.views++;
    return () => {
      entry.views--;
      // Leaving mid-recording never drops audio: stop, and the text goes in (or waits in Settings).
      setTimeout(() => { if (entry.views === 0 && entry.session.state.phase === "recording") void entry.session.stop(); }, 500);
    };
  }, [entry]);
  return { entry, view, wav };
}

export function MicItem({ theme, host, layout }: PluginComposerItemProps) {
  const composer = useComposer();
  const { entry, view, wav } = useShared(host.id);
  const session = entry.session;
  // In an agent chat the live bar sits above the message box (MicFooter), which stays on screen even when
  // Paseo moves this item into the agent settings sheet when the toolbar is narrow. Draft boxes have no footer,
  // so the bar replaces the mic in the toolbar there.
  const inChat = composer.context === "agent";
  const start = () => { entry.target.current = composer; void session.start(); };
  const live = view.phase === "recording" || view.phase === "starting";
  const scope = useActionScope(RECORDING_SCOPE, { active: !inChat && live });
  useActionHandler(TOGGLE_ACTION, () => { if (session.busy) void session.stop(); else start(); }, { enabled: !inChat && canRecord() });
  useActionHandler(CANCEL_ACTION, () => { void session.cancel(); }, { scope, enabled: !inChat && live });
  // A new agent's box can't be sent from a plugin: Enter puts the text in the box, and Paseo's Enter sends it.
  useActionHandler(SEND_ACTION, () => { void session.stop(); }, { scope, enabled: !inChat && live });
  const here = useRef<View>(null);
  useEffect(() => (!inChat && live ? captureEnter(here.current, () => { void session.stop(); }) : undefined), [inChat, live, session]);
  if (!canRecord()) return null;
  if (inChat || view.phase === "idle") {
    const icon = live ? "Square" : view.phase === "transcribing" ? "Loader" : "Mic";
    return <View style={{ flexDirection: "row", alignItems: "center" }}>
      <IconButton icon={icon} label={live ? "Stop and insert the text" : "Dictate"} on={live || undefined} color={live ? theme.colors.statusDanger : undefined}
        disabled={view.phase === "transcribing"} onPress={() => { if (live) void session.stop(); else if (!session.busy) start(); }} theme={theme} compact={layout.compact} />
    </View>;
  }
  return <View ref={here}><SessionBar entry={entry} view={view} wav={wav} theme={theme} layout={layout} send={null} /></View>;
}

/** The live bar above an agent chat's message box: always on screen while you dictate. */
export function MicFooter({ theme, host, layout, agentId }: PluginChatFooterItemProps) {
  const [composer] = useComposers({ agentId });
  const { entry, view, wav } = useShared(host.id);
  entry.fallback.current = composer ?? entry.fallback.current;
  const session = entry.session;
  const live = view.phase === "recording" || view.phase === "starting";
  const scope = useActionScope(RECORDING_SCOPE, { active: live });
  const paseo = usePaseo();
  const box = useRef(composer);
  box.current = composer;
  const here = useRef<View>(null);
  // Send, like Paseo's own: what's typed plus the new text goes to this chat's agent, and the box empties.
  // A plugin can't send the box's attachments, so with attachments the text stays in the box for Enter.
  const send = async (value: string): Promise<SendResult> => {
    if (paneHasAttachments(here.current)) return { sent: false, why: ATTACHMENTS_STAY };
    const before = box.current?.prompt ?? "";
    box.current?.setPrompt("");
    try {
      const agent: AgentRef = { kind: "agent", key: `${host.id}:${agentId}`, hostId: host.id, id: agentId };
      await paseo.agents.ref(agent).send(joinPrompt(before, value));
      return { sent: true };
    } catch (error) {
      box.current?.setPrompt(before);
      throw error;
    }
  };
  const stopAndSend = () => { void session.stop({ send }); };
  useActionHandler(SEND_ACTION, stopAndSend, { scope, enabled: live && Boolean(composer) });
  const latestSend = useRef(stopAndSend);
  latestSend.current = stopAndSend;
  const canSend = live && Boolean(composer);
  useEffect(() => (canSend ? captureEnter(here.current, () => latestSend.current()) : undefined), [canSend]);
  useActionHandler(TOGGLE_ACTION, () => {
    if (session.busy) { void session.stop(); return; }
    entry.target.current = composer ?? null;
    void session.start();
  }, { enabled: canRecord() && Boolean(composer) });
  useActionHandler(CANCEL_ACTION, () => { void session.cancel(); }, { scope, enabled: live });
  if (!canRecord() || view.phase === "idle") return null;
  return <View ref={here} style={{ paddingHorizontal: layout.compact ? 8 : 0, paddingBottom: 6, alignItems: "flex-start", width: "100%", maxWidth: 560 }}><SessionBar entry={entry} view={view} wav={wav} theme={theme} layout={layout} send={composer ? stopAndSend : null} /></View>;
}

function SessionBar({ entry, view, wav, theme, layout, send }: { entry: Shared; view: SessionView; wav: (input: { id: string }) => Promise<{ wav: string; name: string }>; theme: Theme; layout: PluginComposerItemProps["layout"]; /** Null where there's no agent to send to yet (a new agent's box). */ send: (() => void) | null }) {
  const session = entry.session;
  const c = theme.colors;
  const t = text(c);
  const watch = view.id && view.phase !== "idle" && view.phase !== "error" ? <Watch id={view.id} onEvent={(event) => session.apply(event)} /> : null;

  if (view.phase === "idle") return null;

  if (view.phase === "starting" || view.phase === "recording") {
    return <>{watch}<Bar theme={theme} tone={c.statusDanger}>
      <RecordingDot theme={theme} level={view.level} />
      <Text style={{ ...t.meta, color: c.foreground, ...tabular }}>{clock(view.seconds)}</Text>
      <Text numberOfLines={1} style={{ ...t.meta, flexShrink: 1, minWidth: 0 }}>{view.message ?? (view.text ? tail(view.text) : view.phase === "starting" ? "Starting the mic…" : "Listening…")}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
        <IconButton icon="X" label="Cancel dictation" onPress={() => void session.cancel()} theme={theme} compact={layout.compact} />
        {send
          ? <>
            <IconButton icon="Pencil" label="Stop and insert the text to edit" onPress={() => void session.stop()} theme={theme} compact={layout.compact} />
            <Button title="Send" icon="ArrowUp" kind="primary" small inRow compact={layout.compact} trailing="↵" onPress={send} theme={theme} accessibilityLabel="Stop and send" />
          </>
          : <Button title="Insert" icon="Pencil" kind="primary" small inRow compact={layout.compact} onPress={() => void session.stop()} theme={theme} accessibilityLabel="Stop and insert the text to edit" />}
      </View>
    </Bar></>;
  }

  if (view.phase === "transcribing") {
    const left = view.pending > 1 ? ` · ${view.pending} parts left` : "";
    return <>{watch}<Bar theme={theme}>
      <Spinner color={c.foregroundMuted} size={12} label="Transcribing" />
      <Text numberOfLines={1} style={{ ...t.meta, flexShrink: 1 }}>{!view.saved ? "Saving your recording…" : view.sending ? `Transcribing, then it sends${left}` : `Still transcribing, your recording is saved${left}`}</Text>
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
      <Text numberOfLines={1} style={{ ...t.meta, color: c.foreground, flexShrink: 1 }} accessibilityHint={view.message ?? undefined}>{layout.compact ? "Couldn't transcribe" : "Couldn't transcribe. Your recording is saved."}</Text>
      <Button title="Retry" icon="RotateCw" small inRow compact={layout.compact} onPress={() => void session.retry()} theme={theme} />
      {!canSaveFiles() ? null : layout.compact
        ? <IconButton icon="Download" label="Download the recording (.wav)" onPress={() => void download()} theme={theme} compact />
        : <Button title="Download" icon="Download" small inRow kind="ghost" onPress={() => void download()} theme={theme} accessibilityLabel="Download the recording (.wav)" />}
      <IconButton icon="X" label="Dismiss (it stays in Settings)" onPress={() => session.dismiss()} theme={theme} compact={layout.compact} />
    </Bar></>;
  }

  // "error" (the mic or the engine couldn't start, or a send failed) and "done" (the text box went away).
  const tone = view.sendFailed ? c.statusWarning : view.phase === "error" ? c.statusDanger : undefined;
  return <Bar theme={theme} tone={tone}>
    <Icon name={view.sendFailed ? "TriangleAlert" : view.phase === "error" ? "MicOff" : "Check"} size={14} color={tone ?? c.foregroundMuted} />
    <Text numberOfLines={2} style={{ ...t.meta, color: c.foreground, flexShrink: 1 }}>{view.message}</Text>
    <IconButton icon="X" label="Dismiss" onPress={() => session.dismiss()} theme={theme} compact={layout.compact} />
  </Bar>;
}
