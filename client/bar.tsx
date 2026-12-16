// The live bar's pieces: the meter, the shell, the text line and the hand-off into the message box.
// Everything that moves is driven by the mic's real levels or the queue's real progress; nothing loops on its own.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, Platform, Text, View, type ViewStyle } from "react-native";
import { useReducedMotion } from "./motion";
import { edge as hairline } from "./edge.ts";
import { isLight, tabular, withAlpha, type Theme } from "./theme";
import { tail } from "./text";
import { barHeights, doneFraction, queuedWords } from "./wave.ts";
import type { QueueItem } from "../shared/contracts.ts";
import type { Landed, LandedItem } from "./line.ts";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Button, IconButton } from "./kit";

const native = () => Platform.OS !== "web";
const out = () => Easing.bezier(0.16, 1, 0.3, 1);

export type Tone = "live" | "working" | "warning" | "danger" | "quiet";

/**
 * The meter: one bar per mic reading, newest on the right, so speech scrolls in from the edge the words come out of.
 * `fill` (0–1) inks the bars from the left while the recording is transcribed: parts done over parts sent.
 * Frozen (no new readings) once the mic stops, so it can't look like it's still listening.
 */
/**
 * `fit`: in a row with words beside it (the live line), the meter starts from nothing and grows only into the room
 * the words leave, up to its full width. A shrinking item gives way in proportion to its full width, so a full-width
 * meter still took a few pixels from the host's name at 600 px ("on dev-…").
 */
export function Meter({ theme, levels, count, tone, fill, fit = false }: { theme: Theme; levels: readonly number[]; count: number; tone: Tone; fill?: number; fit?: boolean }) {
  const c = theme.colors;
  const heights = barHeights(levels, count, 2, 18);
  const ink = tone === "warning" ? c.statusWarning : tone === "danger" ? c.statusDanger : c.foreground;
  const dim = withAlpha(ink, tone === "live" ? 0.28 : 0.22);
  const inked = fill === undefined ? count : Math.round(fill * count);
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ height: 20, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 2, flexShrink: 1, minWidth: 24, overflow: "hidden", ...(fit ? { flexGrow: 1, flexBasis: 0, maxWidth: count * 4 - 2 } : null) }}>
    {heights.map((h, i) => {
      // Live: the newest readings in full ink, older ones settle back, like a trace.
      const age = count - 1 - i;
      const color = tone === "live" ? (h <= 2 ? dim : withAlpha(ink, Math.max(0.42, 1 - age * 0.022)))
        : i < inked ? withAlpha(ink, tone === "working" ? 0.78 : 0.7) : dim;
      return <View key={i} style={{ width: 2, height: h, borderRadius: 1, backgroundColor: color }} />;
    })}
  </View>;
}

/** The recording light: a red dot whose halo follows the live level. Still under reduced motion. */
export function LevelDot({ theme, level, live }: { theme: Theme; level: number; live: boolean }) {
  const reduced = useReducedMotion();
  const danger = theme.colors.statusDanger;
  const halo = live && !reduced ? 8 + Math.round(Math.min(1, level * 1.6) * 8) : 8;
  return <View style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center" }}>
    <View style={{ position: "absolute", width: halo, height: halo, borderRadius: halo, backgroundColor: withAlpha(danger, live ? 0.24 : 0.12) }} />
    <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: live ? danger : withAlpha(danger, 0.5) }} />
  </View>;
}

/**
 * The bar's shell: one capsule above the message box (or in the toolbar where there's no footer).
 * While listening a soft edge light follows your voice; otherwise it's a plain raised surface.
 */
export function Shell({ theme, tone, level = 0, compact, stacked = false, children }: { theme: Theme; tone: Tone; level?: number; compact: boolean; /** Phones: two lines, the live line on top and the actions under it. */ stacked?: boolean; children: ReactNode }) {
  const c = theme.colors;
  const reduced = useReducedMotion();
  const light = isLight(c);
  const edge = tone === "warning" ? withAlpha(c.statusWarning, 0.45) : tone === "danger" ? withAlpha(c.statusDanger, 0.45)
    : tone === "live" ? withAlpha(c.statusDanger, 0.22 + (reduced ? 0 : Math.min(1, level * 1.6) * 0.3)) : light ? "rgba(0, 0, 0, 0.09)" : "rgba(255, 255, 255, 0.09)";
  const glow = tone === "live" && !reduced ? `, 0px 0px ${Math.round(6 + Math.min(1, level * 1.6) * 14)}px 0px ${withAlpha(c.statusDanger, light ? 0.1 : 0.16)}` : "";
  const lift = light ? "0px 1px 2px -1px rgba(0, 0, 0, 0.08), 0px 4px 12px -2px rgba(0, 0, 0, 0.06)" : "0px 4px 14px -4px rgba(0, 0, 0, 0.5)";
  return <View testID="dictation-live-bar" style={{
    flexDirection: stacked ? "column" : "row", alignItems: stacked ? "stretch" : "center", gap: stacked ? 2 : compact ? 8 : 10,
    // The hairline is a border, inside the box: the pill track clips at the box's edge (client/edge.ts). Padding is 1px
    // less on each side, so the content sits where it did.
    minHeight: compact ? 44 : 40, paddingLeft: 11, paddingRight: 3, paddingVertical: stacked ? 3 : 0,
    borderRadius: compact ? 14 : 12, backgroundColor: c.surface1, flexShrink: 1, minWidth: 0, width: "100%",
    ...hairline(edge, `${lift}${glow}`),
  } as ViewStyle}>
    {children}
  </View>;
}

/** The time, in tabular figures so it doesn't jitter. */
export function Clock({ theme, value }: { theme: Theme; value: string }) {
  return <Text style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 16, fontWeight: "500", minWidth: 30, ...tabular }}>{value}</Text>;
}

/**
 * The words so far, one line ending where you are. Words that just arrived are in full ink; the rest settle to muted,
 * so you can see the engine keeping up without anything sliding around.
 */
export function LiveWords({ theme, value, placeholder, accessibilityLabel, max = 96, dir = null }: { theme: Theme; value: string; placeholder: string; accessibilityLabel?: string; max?: number; dir?: "rtl" | "ltr" | null }) {
  const c = theme.colors;
  const previous = useRef("");
  const [settled, setSettled] = useState("");
  useEffect(() => {
    const before = previous.current;
    previous.current = value;
    const kept = value.startsWith(before) ? before : "";
    setSettled(kept);
    if (!value || kept === value) return;
    const timer = setTimeout(() => setSettled(value), 1400);
    return () => clearTimeout(timer);
  }, [value]);
  const style = { fontSize: 13, lineHeight: 18, flexShrink: 1, minWidth: 0, flexGrow: 1 } as const;
  // Mixed Hebrew + English: the cloud's language tags say which way the line reads, so it starts on the right side.
  const flow = dir ? { writingDirection: dir, textAlign: dir === "rtl" ? "right" as const : "left" as const } : {};
  if (!value) return <Text numberOfLines={1} style={{ ...style, color: c.foregroundMuted }}>{placeholder}</Text>;
  // The newest words only, cut at a word, so the line ends where you are (in any script).
  const shown = tail(value, max);
  const fresh = Math.min(shown.length, value.length - settled.length);
  return <Text numberOfLines={1} accessibilityLabel={accessibilityLabel} style={{ ...style, ...flow, color: c.foregroundMuted }}>
    {shown.slice(0, shown.length - fresh)}<Text style={{ color: c.foreground }}>{shown.slice(shown.length - fresh)}</Text>
  </Text>;
}

/**
 * Keeps the bar on screen for a beat after the session goes idle, so the text visibly lands in the box:
 * the meter fills, then the bar drops 4px toward the box and fades. A cancel just fades. Reduced motion: gone at once.
 */
export function useLanding<T extends { phase: string }>(view: T): { shown: T | null; landing: "inserted" | "cancelled" | null; motion: Animated.Value } {
  const reduced = useReducedMotion();
  const last = useRef<T | null>(null);
  const [exit, setExit] = useState<{ view: T; kind: "inserted" | "cancelled" } | null>(null);
  const motion = useRef(new Animated.Value(1)).current;
  const phase = view.phase;
  // The last view on screen before idle, for the exit. Kept during render, read by the effect below.
  if (phase !== "idle") last.current = view;
  // Keyed on the phase only: an idle view changes often (the line, notes), and re-running this would stop the fade
  // before it finishes, leaving an invisible bar that still takes the one-tap mic's place (phone renders, 12-15).
  useEffect(() => {
    if (phase !== "idle") { setExit(null); motion.setValue(1); return; }
    const before = last.current;
    last.current = null;
    if (!before || reduced) return;
    const kind = before.phase === "transcribing" ? "inserted" : "cancelled";
    setExit({ view: before, kind });
    motion.setValue(1);
    const animation = Animated.timing(motion, { toValue: 0, duration: kind === "inserted" ? 260 : 160, delay: kind === "inserted" ? 380 : 0, easing: out(), useNativeDriver: native() });
    animation.start(() => setExit(null));
    return () => animation.stop();
  }, [phase]);
  if (view.phase !== "idle") return { shown: view, landing: null, motion };
  return exit ? { shown: exit.view, landing: exit.kind, motion } : { shown: null, landing: null, motion };
}

/** Wraps the bar so the landing can fade and drop it. */
export function Landing({ motion, landing, children }: { motion: Animated.Value; landing: "inserted" | "cancelled" | null; children: ReactNode }) {
  if (!landing) return <>{children}</>;
  const drop = landing === "inserted" ? motion.interpolate({ inputRange: [0, 1], outputRange: [4, 0] }) : 0;
  return <Animated.View pointerEvents="none" style={{ opacity: motion, transform: [{ translateY: drop }], width: "100%" }}>{children}</Animated.View>;
}

const LANDED_WORDS: Record<Landed, string> = {
  sent: "Sent",
  inserted: "In the message box",
  attachments: "Added to the box with your attachments. Press Enter to send.",
  "send-failed": "Couldn't send, so it's in the message box.",
};

/** One stopped recording: fades in, and on delivery fills, drops 4px toward the box and fades. */
function Row({ theme, compact, tone, landing, children }: { theme: Theme; compact: boolean; tone: Tone; landing: boolean; children: ReactNode }) {
  const c = theme.colors;
  const reduced = useReducedMotion();
  const value = useRef(new Animated.Value(reduced ? 1 : 0)).current;
  useEffect(() => {
    if (reduced) { value.setValue(1); return; }
    const animation = landing
      ? Animated.timing(value, { toValue: 0, duration: 260, delay: 520, easing: out(), useNativeDriver: native() })
      : Animated.timing(value, { toValue: 1, duration: 200, easing: out(), useNativeDriver: native() });
    animation.start();
    return () => animation.stop();
  }, [landing, reduced]);
  const edge = tone === "warning" ? withAlpha(c.statusWarning, 0.4) : isLight(c) ? "rgba(0, 0, 0, 0.07)" : "rgba(255, 255, 255, 0.07)";
  return <Animated.View style={{ opacity: value, transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [landing ? 4 : -4, 0] }) }] }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: compact ? 48 : 32, paddingLeft: 11, paddingRight: 1, borderRadius: 10, backgroundColor: c.surface1, ...hairline(edge) } as ViewStyle}>
      {children}
    </View>
  </Animated.View>;
}

/**
 * Recordings already stopped, still on their way to this box: one slim line each above the live bar, oldest on top.
 * Where it goes (Send or the pencil), how far it is (the same meter, frozen, inked as parts finish), its newest words,
 * and X. Two at most; the rest are counted. A delivered one says so for a beat and drops into the box.
 */
export function QueuedRows<Item extends QueueItem>({ theme, items, landed, compact, place = null, onCancel, onRetry, onDownload, onPark, onForget }: {
  theme: Theme; items: readonly Item[]; landed: readonly LandedItem[]; compact: boolean;
  /** Where a row runs ("on this Mac"), when the rows run on more than one copy; null shows no place. */
  place?: ((item: Item) => string) | null;
  onCancel: (id: string) => void; onRetry: (id: string) => void; /** Null where a file can't be saved (Paseo's phone app). */ onDownload: ((id: string) => void) | null; onPark: (id: string) => void; onForget: (id: string) => void;
}) {
  const c = theme.colors;
  const reduced = useReducedMotion();
  // Sent and inserted lines go on their own; a fallback line stays until you close it.
  useEffect(() => {
    const quick = landed.filter((done) => done.kind === "sent" || done.kind === "inserted");
    if (!quick.length) return;
    const timer = setTimeout(() => { for (const done of quick) onForget(done.item.id); }, reduced ? 600 : 820);
    return () => clearTimeout(timer);
  }, [landed]);
  if (!items.length && !landed.length) return null;
  const shown = items.slice(0, 2);
  const more = items.length - shown.length;
  const bars = compact ? 8 : 14;
  const words = { flex: 1, minWidth: 0, fontSize: 12, lineHeight: 16 } as const;
  return <View style={{ gap: 4, paddingBottom: 6 }}>
    {landed.map(({ item, kind }) => {
      const warn = kind === "send-failed";
      const notice = kind === "attachments" || warn;
      return <Row key={`landed-${item.id}`} theme={theme} compact={compact} tone={warn ? "warning" : "working"} landing={!notice}>
        <Icon name={kind === "sent" ? "ArrowUp" : kind === "attachments" ? "Paperclip" : warn ? "TriangleAlert" : "Check"} size={12} color={warn ? c.statusWarning : c.foreground} />
        {notice ? null : <Meter theme={theme} levels={[]} count={bars} tone="working" fill={1} />}
        <Text accessibilityLiveRegion="polite" numberOfLines={2} style={{ ...words, color: notice ? c.foreground : c.foregroundMuted, paddingVertical: notice ? 6 : 0 }}>{LANDED_WORDS[kind]}</Text>
        {notice ? <IconButton icon="X" label="Dismiss" onPress={() => onForget(item.id)} theme={theme} compact={compact} size={compact ? 44 : 24} /> : null}
      </Row>;
    })}
    {shown.map((item) => {
      const failed = item.state === "failed";
      return <Row key={item.id} theme={theme} compact={compact} tone={failed ? "warning" : "working"} landing={false}>
        <View accessibilityLabel={`${item.intent === "send" ? "Sends" : "Goes in the box"} when transcribed`}>
          <Icon name={failed ? "TriangleAlert" : item.intent === "send" ? "ArrowUp" : "Pencil"} size={12} color={failed ? c.statusWarning : c.foregroundMuted} />
        </View>
        {failed && compact ? null : <View accessibilityRole="progressbar" accessibilityLabel="Transcribed" accessibilityValue={{ min: 0, max: 100, now: Math.round(doneFraction(item.parts, item.pending) * 100) }}>
          <Meter theme={theme} levels={[]} count={bars} tone={failed ? "warning" : "working"} fill={doneFraction(item.parts, item.pending)} />
        </View>}
        <Text numberOfLines={1} accessibilityHint={failed ? item.error : undefined} style={{ ...words, color: failed ? c.foreground : c.foregroundMuted }}>{tail(queuedWords(item), compact ? 32 : 80)}</Text>
        {place && !failed ? <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 16, color: c.foregroundMuted, flexShrink: 1, minWidth: 0 }}>{place(item)}</Text> : null}
        {failed ? <>
          <IconButton icon="RotateCw" label="Retry" onPress={() => onRetry(item.id)} theme={theme} compact={compact} size={compact ? 44 : 24} />
          {onDownload ? <IconButton icon="Download" label="Download the recording (.wav)" onPress={() => onDownload(item.id)} theme={theme} compact={compact} size={compact ? 44 : 24} /> : null}
          <Button title="Dismiss" small inRow kind="ghost" compact={compact} onPress={() => onPark(item.id)} theme={theme} accessibilityLabel="Dismiss (it stays in Settings)" />
        </> : <IconButton icon="X" label="Cancel this recording" onPress={() => onCancel(item.id)} theme={theme} compact={compact} size={compact ? 44 : 24} />}
      </Row>;
    })}
    {more > 0 ? <Text style={{ paddingLeft: 12, fontSize: 11, lineHeight: 15, color: c.foregroundMuted, ...tabular }}>{`+${more} more`}</Text> : null}
  </View>;
}

/** A plain note from the bar: the mic stopped on its own, or a recording is saved here until you're back online. */
export interface Note { key: string; icon: string; text: string; tone?: "warning"; onDismiss?: () => void }

/** Notes sit with the queued lines, in the same slim shape: an icon, plain words, and X when it can be closed. */
export function Notes({ theme, notes, compact }: { theme: Theme; notes: readonly Note[]; compact: boolean }) {
  const c = theme.colors;
  if (!notes.length) return null;
  return <View style={{ gap: 4, paddingBottom: 6 }}>
    {notes.map((note) => <Row key={note.key} theme={theme} compact={compact} tone={note.tone ?? "working"} landing={false}>
      <Icon name={note.icon} size={12} color={note.tone === "warning" ? c.statusWarning : c.foregroundMuted} />
      <Text accessibilityLiveRegion="polite" numberOfLines={2} style={{ flex: 1, minWidth: 0, fontSize: 12, lineHeight: 16, paddingVertical: 6, color: c.foreground }}>{note.text}</Text>
      {note.onDismiss ? <IconButton icon="X" label="Dismiss" onPress={note.onDismiss} theme={theme} compact={compact} size={compact ? 44 : 24} /> : null}
    </Row>)}
  </View>;
}
