import { useActionHandler, useActionScope, useComposer, useRpc, useSubscription, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Icon, Shortcut } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { Animated, Easing, Text, View } from "react-native";
import { base64ToBytes } from "../shared/audio.ts";
import { cancelRpc, chunkRpc, finishRpc, insertedRpc, retryRpc, startRpc, warmRpc, watchSubscription, wavRpc, type DictationEventInfo } from "../shared/contracts.ts";
import { canRecord, openMic } from "./capture";
import { Button, IconButton, text } from "./kit";
import { useReducedMotion, Spinner } from "./motion";
import { DictationSession, type SessionView } from "./session";
import { clock, tail } from "./text";
import { tabular, withAlpha, type Theme } from "./theme";
import { downloadFile, mirror } from "./web";

export const TOGGLE_ACTION = "toggle";
export const CANCEL_ACTION = "cancel";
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
  return <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28, paddingLeft: 8, paddingRight: 2, borderRadius: 8, backgroundColor: tone ? withAlpha(tone, 0.1) : c.surface1, borderWidth: 1, borderColor: tone ? withAlpha(tone, 0.28) : c.border, flexShrink: 1, minWidth: 0, maxWidth: 560 }}>
    {children}
  </View>;
}

export function MicItem({ theme, host, layout }: PluginComposerItemProps) {
  const composer = useComposer();
  const api = {
    start: useRpc(startRpc), chunk: useRpc(chunkRpc), finish: useRpc(finishRpc), cancel: useRpc(cancelRpc),
    retry: useRpc(retryRpc), inserted: useRpc(insertedRpc), warm: useRpc(warmRpc),
  };
  const wav = useRpc(wavRpc);
  const apiRef = useRef(api);
  apiRef.current = api;
  const composerRef = useRef(composer);
  composerRef.current = composer;
  const session = useMemo(() => new DictationSession({
    host: host.id,
    // Calls go through refs, so a re-render's fresh functions are always the ones used.
    api: {
      start: (input) => apiRef.current.start(input), chunk: (input) => apiRef.current.chunk(input), finish: (input) => apiRef.current.finish(input),
      cancel: (input) => apiRef.current.cancel(input), retry: (input) => apiRef.current.retry(input), inserted: (input) => apiRef.current.inserted(input),
      warm: (input) => apiRef.current.warm(input),
    },
    openMic,
    mirror,
    insert(value) {
      const box = composerRef.current;
      try {
        const before = box.prompt;
        box.insertText(before && !/\s$/.test(before) ? ` ${value}` : value);
        return true;
      } catch {
        return false;
      }
    },
  }), [host.id]);
  const view: SessionView = useSyncExternalStore((listener) => session.subscribe(listener), () => session.state, () => session.state);
  // Leaving mid-recording never drops audio: stop, and the text waits in Settings.
  useEffect(() => () => { if (session.state.phase === "recording") void session.stop(); }, [session]);

  const scope = useActionScope(RECORDING_SCOPE, { active: view.phase === "recording" || view.phase === "starting" });
  useActionHandler(TOGGLE_ACTION, () => { void (session.busy ? session.stop() : session.start()); }, { enabled: canRecord() });
  useActionHandler(CANCEL_ACTION, () => { void session.cancel(); }, { scope, enabled: view.phase === "recording" || view.phase === "starting" });

  if (!canRecord()) return null;
  const c = theme.colors;
  const t = text(c);
  const watch = view.id && view.phase !== "idle" && view.phase !== "error" ? <Watch id={view.id} onEvent={(event) => session.apply(event)} /> : null;

  if (view.phase === "idle") {
    return <View style={{ flexDirection: "row", alignItems: "center" }}>
      <IconButton icon="Mic" label="Dictate" onPress={() => void session.start()} theme={theme} compact={layout.compact} />
    </View>;
  }

  if (view.phase === "starting" || view.phase === "recording") {
    return <>{watch}<Bar theme={theme} tone={c.statusDanger}>
      <RecordingDot theme={theme} level={view.level} />
      <Text style={{ ...t.meta, color: c.foreground, ...tabular }}>{clock(view.seconds)}</Text>
      <Text numberOfLines={1} style={{ ...t.meta, flexShrink: 1, minWidth: 0 }}>{view.message ?? (view.text ? tail(view.text) : view.phase === "starting" ? "Starting the mic…" : "Listening…")}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
        <IconButton icon="X" label="Cancel dictation" onPress={() => void session.cancel()} theme={theme} compact={layout.compact} />
        <Button title="Done" icon="Check" kind="primary" small onPress={() => void session.stop()} theme={theme} accessibilityLabel="Stop and insert the text" />
        {layout.compact ? null : <Shortcut action={TOGGLE_ACTION} />}
      </View>
    </Bar></>;
  }

  if (view.phase === "transcribing") {
    const left = view.pending > 1 ? ` · ${view.pending} parts left` : "";
    return <>{watch}<Bar theme={theme}>
      <Spinner color={c.foregroundMuted} size={12} label="Transcribing" />
      <Text numberOfLines={1} style={{ ...t.meta, flexShrink: 1 }}>{view.saved ? `Still transcribing, your recording is saved${left}` : "Saving your recording…"}</Text>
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
      <Text numberOfLines={1} style={{ ...t.meta, color: c.foreground, flexShrink: 1 }} accessibilityHint={view.message ?? undefined}>Couldn't transcribe. Your recording is saved.</Text>
      <Button title="Retry" icon="RotateCw" small onPress={() => void session.retry()} theme={theme} />
      <Button title="Download" icon="Download" small kind="ghost" onPress={() => void download()} theme={theme} accessibilityLabel="Download the recording (.wav)" />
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
