import type { PluginHostProps } from "@getpaseo/plugin/client";
import type { ViewStyle } from "react-native";
import { edge } from "./edge.ts";

/**
 * Theme-aware depth and tint, shared with the rest of the plugin family
 * (Follow-up's and Defer's client/theme.ts). Only host tokens are used: the helpers derive
 * alphas from them rather than introducing colours of their own.
 */
export type Theme = PluginHostProps["theme"];
export type Colors = Theme["colors"];

function channels(color: string | undefined): number[] | null {
  if (typeof color !== "string") return null;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (hex) return (hex[1].length === 3 ? [...hex[1]].map((d) => d + d) : hex[1].match(/../g)!).map((d) => parseInt(d, 16));
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(color);
  return fn ? fn.slice(1, 4).map(Number) : null;
}

/** Light when the page ground is bright; unknown colours count as dark, Paseo's default. */
export function isLight(colors: Colors): boolean {
  const rgb = channels(colors.surface0);
  if (!rgb) return false;
  const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4;
}

export function withAlpha(color: string, alpha: number): string {
  const rgb = channels(color);
  return rgb ? `rgba(${rgb.join(", ")}, ${alpha})` : color;
}

/** A tag fill in the same hue as its text: 12% on light grounds, 16% on dark ones. */
export function tint(color: string, colors: Colors): string {
  return withAlpha(color, isLight(colors) ? 0.12 : 0.16);
}

/** Card depth (the hairline is a border, inside the box: client/edge.ts): a hairline plus a soft lift in light themes, a single faint ring in dark ones. */
export function raised(colors: Colors): ViewStyle {
  return isLight(colors)
    ? (edge("rgba(0, 0, 0, 0.07)", "0px 1px 2px -1px rgba(0, 0, 0, 0.06), 0px 2px 6px 0px rgba(0, 0, 0, 0.04)") as ViewStyle)
    : (edge("rgba(255, 255, 255, 0.08)") as ViewStyle);
}

export const tabular = { fontVariant: ["tabular-nums" as const] };

/** The match mark: foreground ink on a faint wash of itself, the same in results, preview and chat. */
export function markStyle(colors: Colors) {
  return { color: colors.foreground, backgroundColor: withAlpha(colors.foreground, isLight(colors) ? 0.13 : 0.17), fontWeight: "600" as const, borderRadius: 3 };
}

/** Monospace for paths, commands and code-like tool lines only. */
export const mono = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" };
