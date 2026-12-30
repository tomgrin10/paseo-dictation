// Family kit (Transcript Search, Follow-up, Defer): one button vocabulary and type scale.
import { createElement, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { PressScale, Spinner } from "./motion";
import { raised, tabular, withAlpha, type Colors, type Theme } from "./theme";
import { plainError } from "./errors";
import { settingsGroup } from "./settings-group/index.ts";

export type { Theme } from "./theme";

/** The heading over each group in Settings (the family kit's). Its rows go in Paseo's SettingsCard, never loose under it. */
export const SettingsGroup = settingsGroup({ createElement, useState, View, Text, Pressable, Icon });

/**
 * In Paseo's SettingsCard a SettingsRow pads its own text 16 px each side. Anything else in the card (a chart, a meter,
 * a field under a row) goes through RowInset, so it lines up with the rows. `alone`: a row by itself, not the rest of
 * the row above it.
 */
export const ROW_INSET = 16;
export function RowInset({ alone = false, children }: { alone?: boolean; children: ReactNode }) {
  return <View style={{ paddingHorizontal: ROW_INSET, paddingTop: alone ? 12 : 0, paddingBottom: 12, gap: 8 }}>{children}</View>;
}

/** Any error as one line of plain words (the RPC wrapper removed). */
export function errorText(error: unknown): string {
  return plainError(error);
}

/** The family type scale: tabular numerals wherever a time or count can appear. */
export const text = (colors: Colors) => ({
  title: { color: colors.foreground, fontSize: 15, lineHeight: 21, fontWeight: "600" as const },
  body: { color: colors.foreground, fontSize: 13, lineHeight: 19 },
  meta: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17, ...tabular },
  small: { color: colors.foregroundMuted, fontSize: 11, lineHeight: 15, ...tabular },
  label: { color: colors.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" as const },
  group: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 16, fontWeight: "600" as const, ...tabular },
});

type ButtonKind = "primary" | "secondary" | "ghost";
/** One button vocabulary: 28–32px with a hit slop on desktop, 44px on touch layouts. */
export function Button({ title, onPress, theme, kind = "secondary", disabled = false, loading = false, icon, compact = false, small = false, accessibilityLabel, accessibilityHint, grow = false, trailing, inRow = false }: {
  title: string; onPress: () => void; theme: Theme; kind?: ButtonKind; disabled?: boolean; loading?: boolean; icon?: string; compact?: boolean; small?: boolean; accessibilityLabel?: string; accessibilityHint?: string; grow?: boolean; /** In a row of controls: centre it on the row instead of pinning it to the top. */ inRow?: boolean;
  /** A short keyboard hint after the title (desktop only), e.g. ↵. */
  trailing?: string;
}) {
  const c = theme.colors;
  const fg = kind === "primary" ? c.accentForeground : c.foreground;
  const inactive = disabled || loading;
  const height = compact ? 44 : small ? 28 : 32;
  return <PressScale accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? title} accessibilityHint={accessibilityHint} accessibilityState={{ disabled: inactive, busy: loading }}
    disabled={inactive} onPress={onPress} hitSlop={compact ? 0 : 4} outerStyle={grow ? { flexGrow: 1 } : { alignSelf: inRow ? "center" : "flex-start" }}
    style={({ pressed, hovered }) => ({
      minHeight: height, paddingHorizontal: compact ? 14 : small ? 9 : 11, borderRadius: compact ? 8 : 6, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
      opacity: disabled ? 0.45 : 1,
      ...(kind === "primary" ? { backgroundColor: pressed ? withAlpha(c.accent, 0.85) : hovered ? withAlpha(c.accent, 0.92) : c.accent }
        : kind === "ghost" ? { backgroundColor: pressed ? c.surface2 : hovered ? c.surface1 : "transparent" }
        : { ...raised(c), backgroundColor: pressed ? c.surface2 : hovered ? c.surface2 : c.surface1 }),
    })}>
    {/* The spinner sits in the icon's box, so a pending button keeps its width and its neighbours stay put. */}
    {loading ? <View style={{ width: icon ? (compact ? 16 : 14) : 12, height: icon ? (compact ? 16 : 14) : 12, alignItems: "center", justifyContent: "center" }}><Spinner color={fg} size={12} /></View>
      : icon ? <Icon name={icon} size={compact ? 16 : 14} color={fg} /> : null}
    <Text numberOfLines={1} style={{ color: fg, fontSize: compact ? 14 : small ? 12 : 13, lineHeight: compact ? 19 : 16, fontWeight: kind === "primary" ? "600" : "500", ...tabular }}>{title}</Text>
    {trailing && !compact ? <Text style={{ color: withAlpha(fg, 0.7), fontSize: 12, lineHeight: 16 }}>{trailing}</Text> : null}
  </PressScale>;
}

/** A square icon-only control with an accessible name. `on` draws it as a pressed toggle. */
export function IconButton({ icon, label, onPress, theme, compact = false, disabled = false, color, on, size, testID }: { icon: string; label: string; onPress: () => void; theme: Theme; compact?: boolean; disabled?: boolean; color?: string; on?: boolean; size?: number; testID?: string }) {
  const c = theme.colors;
  const box = size ?? (compact ? 44 : 28);
  return <PressScale testID={testID} accessibilityRole={on === undefined ? "button" : "switch"} accessibilityLabel={label} accessibilityState={on === undefined ? { disabled } : { checked: on, disabled }} disabled={disabled} onPress={onPress} hitSlop={compact ? 0 : 6}
    style={({ pressed, hovered }) => ({ width: box, height: box, borderRadius: 6, alignItems: "center", justifyContent: "center", borderWidth: on ? 1 : 0, borderColor: c.foreground, backgroundColor: on ? c.surface2 : pressed ? c.surface2 : hovered && !compact ? c.surface1 : "transparent", opacity: disabled ? 0.4 : 1 })}>
    <Icon name={icon} size={compact ? 18 : 15} color={color ?? (on ? c.foreground : c.foregroundMuted)} />
  </PressScale>;
}

