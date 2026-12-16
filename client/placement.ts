import type { SessionView } from "./session";

/** Every kind of composer Paseo mounts a plugin composer item in (`PluginComposer.context`). */
export type ComposerContext = "agent" | "draft" | "new-workspace";
export const COMPOSER_CONTEXTS: readonly ComposerContext[] = ["agent", "draft", "new-workspace"];

/**
 * Where the live bar shows for a recording started in each composer. Never in the composer item
 * itself: Paseo measures composer items and moves them out of the toolbar (hidden, or into a sheet
 * that's closed) when they no longer fit, so a bar that grows the item disappears while you talk.
 * A composer with no surface of its own (a draft agent tab) gets the mic button's states only.
 */
export const LIVE_BAR: Record<ComposerContext, "composer-pill" | "new-workspace" | null> = {
  agent: "composer-pill",
  "new-workspace": "new-workspace",
  draft: null,
};

export type MicPress = "start" | "stop" | "retry" | "dismiss" | null;
export interface MicButton {
  icon: string;
  label: string;
  tone: "danger" | "warning" | null;
  press: MicPress;
}

/**
 * The composer item in every phase: one icon button of one size, so its width never changes and
 * Paseo never refolds the toolbar because of it.
 */
export function micButton(view: Pick<SessionView, "phase" | "message">): MicButton {
  switch (view.phase) {
    case "idle": return { icon: "Mic", label: "Dictate", tone: null, press: "start" };
    case "starting":
    case "recording": return { icon: "Square", label: "Stop and insert the text", tone: "danger", press: "stop" };
    case "transcribing": return { icon: "Loader", label: "Transcribing", tone: null, press: null };
    case "failed": return { icon: "TriangleAlert", label: "Couldn't transcribe. Retry (your recording is saved)", tone: "warning", press: "retry" };
    case "error": return { icon: "MicOff", label: view.message ? `${view.message} Dismiss` : "Dismiss", tone: "danger", press: "dismiss" };
    case "done": return { icon: "Check", label: view.message ? `${view.message} Dismiss` : "Dismiss", tone: null, press: "dismiss" };
  }
}

/**
 * Below this width (px) one row can't hold the controls, the menu button and some words (X, pencil and Send are about
 * 230 px, the menu button up to 160, the dot, meter and time 100, words 60+), so the live bar takes two lines.
 */
export const NARROW_BAR = 600;

/**
 * What a bar of this width shows besides its controls. X and the actions never drop and never shrink; the rest gives
 * way in this order: the Enter hint, then (on two lines) the menu button's words ellipsize, the words, the meter's
 * bars, and the time last. Where it runs isn't a standing part: a note says so only when it matters (item 4).
 */
export function barParts({ width, compact }: { width: number; compact: boolean }): { hint: boolean } {
  return { hint: !compact && width >= 720 };
}

/**
 * Whether the live bar takes two lines (the meter, time and words; then the menu and buttons): on phones, and in
 * any pane narrower than one row needs (a 600 px window with the sidebar open). The toolbar's inline bar never does.
 */
export function stackBar({ compact, inline, width }: { compact: boolean; inline: boolean; width: number }): boolean {
  return !inline && (compact || width < NARROW_BAR);
}
