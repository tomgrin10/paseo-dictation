// Vendored from paseo-plugin-kit v0.5.1-beta.9 (settings-group/index.ts). Do not edit; change the kit and run `paseo-kit vendor settings-group <dir>`.
/**
 * The heading over a group of a plugin's settings: its name, an optional tip, and the content 8 px under the name.
 * No distance around it: the page parts its groups (`SETTINGS_GROUP_GAP`) and leaves the same at its end, where Paseo
 * may put a heading of its own.
 *
 * Why not Paseo's SettingsSection: since Paseo 0.23, a person with more than one host sees each host's plugin settings
 * inside a card. A SettingsSection in there loses its distances, so its name sticks to the content and to the group
 * above, and the plugin SDK doesn't say when that happens. This heading looks the same in both places. Put the rows
 * in Paseo's own SettingsCard: it draws a frame on the open page, and becomes plain rows inside a host's card.
 *
 * React and the components are passed in, so this file imports nothing and runs under node's tests.
 */

/** Between two groups, and after the last one. */
export const SETTINGS_GROUP_GAP = 24;
/** From the name to the content. */
export const SETTINGS_NAME_GAP = 8;

type Node = unknown;
type CreateElement = (type: unknown, props: Record<string, unknown> | null, ...children: Node[]) => Node;
/** Accepts React's overloaded functions as they are, without a cast at the call site. */
type AnyFunction<Result> = (...args: never[]) => Result;

export interface SettingsGroupDeps<Element = unknown> {
  /** React's `createElement`; the component returns what it returns, so `<SettingsGroup>` typechecks as JSX. */
  createElement: AnyFunction<Element>;
  /** React's `useState`. */
  useState: AnyFunction<unknown>;
  View: unknown;
  Text: unknown;
  Pressable: unknown;
  /** `Icon` from `@getpaseo/plugin/client/ui`. */
  Icon: unknown;
}

export interface SettingsGroupProps {
  title: string;
  /** `theme` of the settings screen's props. */
  theme: { colors: { foreground: string; foregroundMuted: string; surface2: string; border: string } };
  /** `layout.compact` of the settings screen's props: larger text and a 44 px tip button. */
  compact: boolean;
  /** What the group is for, behind a small mark after the name. `label` names that button, in the plugin's language. */
  tip?: { text: string; label: string };
  children?: Node;
  testID?: string;
}

export function settingsGroup<Element>(deps: SettingsGroupDeps<Element>): (props: SettingsGroupProps) => Element {
  const { View, Text, Pressable, Icon } = deps;
  const h = deps.createElement as unknown as CreateElement;
  const useOpen = deps.useState as unknown as (initial: boolean) => [boolean, (next: boolean | ((was: boolean) => boolean)) => void];
  return function SettingsGroup({ title, theme, compact, tip, children, testID }: SettingsGroupProps): Element {
    const [open, setOpen] = useOpen(false);
    const c = theme.colors;
    const size = compact ? 44 : 20;
    // The 44 px button keeps the heading's own height, so a tip never moves the content.
    const mark = tip ? h(View, { style: { marginVertical: compact ? -12 : 0, marginHorizontal: compact ? -12 : -2 } },
      h(Pressable, {
        accessibilityRole: "button", accessibilityLabel: tip.label, accessibilityHint: tip.text, accessibilityState: { expanded: open },
        onHoverIn: () => setOpen(true), onHoverOut: () => setOpen(false), onPress: () => setOpen(was => !was), onBlur: () => setOpen(false),
        hitSlop: compact ? 0 : 6, style: { width: size, height: size, alignItems: "center", justifyContent: "center" },
      }, h(Icon, { name: "Info", size: 13, color: open ? c.foreground : c.foregroundMuted }))) : null;
    // Over the content, so opening it moves nothing. The button's hint already says the words to a screen reader.
    const bubble = tip && open ? h(View, {
      pointerEvents: "none", accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants",
      style: { position: "absolute", top: "100%", left: 0, right: 0, maxWidth: 360, marginTop: 2, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface2 },
    }, h(Text, { style: { color: c.foreground, fontSize: 12, lineHeight: 17 } }, tip.text)) : null;
    return h(View, { style: { gap: SETTINGS_NAME_GAP }, testID },
      h(View, { style: { zIndex: open ? 30 : undefined } },
        h(View, { style: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 20 } },
          h(Text, { accessibilityRole: "header", style: { color: c.foregroundMuted, fontSize: compact ? 13 : 12, lineHeight: compact ? 18 : 17 } }, title),
          mark),
        bubble),
      h(View, { style: { gap: 12 } }, children ?? null),
    ) as Element;
  };
}
