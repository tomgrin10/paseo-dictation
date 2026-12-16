import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

// Paseo measures plugin composer items and moves them out of the toolbar (hidden, or into a closed
// sheet) when they no longer fit. A live bar that grows the item vanishes mid-recording: that was the
// New workspace bug. These checks hold the class, not the one screen.
const root = new URL("..", import.meta.url).pathname;
const read = (path: string) => readFile(join(root, path), "utf8");

/** The body of `function <name>(` in a source file, up to the next top-level function. */
function body(source: string, name: string): string {
  const start = source.search(new RegExp(`^(export )?function ${name}(<[^(]*>)?\\(`, "m"));
  assert.ok(start >= 0, `${name} not found`);
  const rest = source.slice(start + 1);
  const end = rest.search(/^(export )?function /m);
  return end < 0 ? rest : rest.slice(0, end);
}

describe("where the live bar lives", () => {
  test("the composer item never renders the live bar, so its width never changes", async () => {
    const mic = body(await read("client/mic.tsx"), "MicItem");
    assert.doesNotMatch(mic, /<SessionBar\b|<Bar\b/, "MicItem must stay one icon button in every phase");
  });

  test("every composer with a surface of its own gets the live bar there", async () => {
    const entry = await read("index.client.tsx");
    // Agent chats: the composer pill slot right above the message box (the chat footer on Paseo without it).
    assert.match(entry, /addComposerPillItem\(\{[^}]*MicFooter/);
    assert.match(entry, /addChatFooterItem\(\{[^}]*MicFooter/);
    // New workspace: a New workspace item, drawn with the setup fields right above the composer.
    assert.match(entry, /addNewWorkspaceItem\(\{[^}]*MicNewWorkspace/);
  });

  test("transcription finishes even when no bar is on screen", async () => {
    // The watch subscription delivers the text; it must not live only inside the bar.
    const mic = body(await read("client/mic.tsx"), "MicItem");
    assert.match(mic, /<(Session)?Watch\b/);
  });

  test("the mic button has one icon per phase and a press for each", async () => {
    const { micButton, COMPOSER_CONTEXTS, LIVE_BAR } = await import("../client/placement.ts");
    const phases = ["idle", "starting", "recording", "transcribing", "failed", "error", "done"] as const;
    for (const phase of phases) {
      const button = micButton({ phase, message: "The mic is busy." });
      assert.ok(button.icon && button.label, phase);
    }
    assert.equal(micButton({ phase: "idle", message: null }).press, "start");
    assert.equal(micButton({ phase: "recording", message: null }).press, "stop");
    assert.equal(micButton({ phase: "transcribing", message: null }).press, null);
    assert.equal(micButton({ phase: "failed", message: null }).press, "retry");
    for (const context of COMPOSER_CONTEXTS) assert.ok(context in LIVE_BAR, context);
  });
});

describe("a narrow bar never draws over its buttons", () => {
  // At 600 px (Paseo's side panel) the one-row bar had less room than its meter, clock and
  // "on <host>" label wanted, so the label slid under the X and the pencil. Whatever doesn't fit
  // must give way inside its own box: the meter clips its oldest bars, the label ellipsizes.
  test("the meter shrinks and clips instead of overflowing", async () => {
    const meter = body(await read("client/bar.tsx"), "Meter");
    assert.match(meter, /overflow: "hidden"/);
    assert.match(meter, /flexShrink: 1/);
    assert.match(meter, /justifyContent: "flex-end"/, "clip the oldest bars, keep the newest");
  });

  test("the meter takes only the room the words leave, so the host's name isn't cut while bars remain", async () => {
    // A shrinking item gives way in proportion to its full width, so a full-width meter still took a
    // few pixels from "on dev-box" at 600 px ("on dev-…"). Starting from zero, it only grows into
    // what's left, up to its full width.
    const meter = body(await read("client/bar.tsx"), "Meter");
    assert.match(meter, /fit \? \{ flexGrow: 1, flexBasis: 0, maxWidth: count \* 4 - 2 \}/, "never wider than its bars");
    const bar = body(await read("client/mic.tsx"), "BarBody");
    assert.match(bar, /<Meter [^>]*tone="live" fit \/>/, "the live line's meter fits; other rows keep theirs (a column's flex-basis is height)");
  });

  test("where it runs shows only when it matters: no standing \"on <host>\", a fallback note names it", async () => {
    // Item 4 (12-16): while talking the bar shows the meter, time, words, the menu, X and the actions. The host's name
    // shows only in a note when a recording didn't go where you'd expect (where.note, the cloud fallback line).
    const bar = body(await read("client/mic.tsx"), "BarBody");
    assert.doesNotMatch(bar, /`on \$\{where\.label\}`/);
    assert.doesNotMatch(bar, /Transcribing on \$\{where\.label\}/);
    assert.match(bar, /where\.note/);
  });
});

describe("a failed row on a phone says what happened", () => {
  // Three 44pt buttons (Retry, Download, Dismiss) leave little room on a phone; the meter of a failed
  // recording carries nothing you act on, so it gives its room to the words ("Couldn't transcr…" before).
  test("the queued row drops its meter when it failed on a phone", async () => {
    const rows = body(await read("client/bar.tsx"), "QueuedRows");
    assert.match(rows, /failed && compact \? null : <View accessibilityRole="progressbar"/);
  });
});


describe("the bar's line spans this Mac and the host", () => {
  // Since rendezvous v2 a recording on this Mac joins the Mac copy's line like a host one joins the host's; the bar
  // merges both (client/merged.ts). The direct path (the session inserting the text itself) is gone.
  test("every stopped recording joins a line, this Mac's included", async () => {
    const mic = await read("client/mic.tsx");
    assert.match(mic, /queue: true,/);
    assert.doesNotMatch(mic, /queue: \(id\) =>/);
  });

  test("the bar watches this computer's line and merges it with the host's", async () => {
    const mic = await read("client/mic.tsx");
    assert.match(mic, /new MergedLine\(/);
    assert.match(mic, /watchDeviceLine\(/);
    assert.match(mic, /merged\.setHost\(/);
    assert.match(mic, /merged\.setDevice\(/);
  });

  test("queued rows act on the copy that holds each recording", async () => {
    const rows = body(await read("client/mic.tsx"), "Rows");
    assert.match(rows, /merged\.cancel\(/);
    assert.match(rows, /merged\.retry\(/);
    assert.match(rows, /merged\.park\(/);
    assert.doesNotMatch(rows, /useRpc\((cancel|retry|park)Rpc\)/, "a row's action never goes to the host by default");
  });
});

describe("the live bar fits its pane", () => {
  test("two lines on a phone and in any pane narrower than one row needs; one row elsewhere", async () => {
    const { stackBar, NARROW_BAR } = await import("../client/placement.ts");
    assert.equal(stackBar({ compact: true, inline: false, width: 900 }), true, "phones always stack");
    assert.equal(stackBar({ compact: false, inline: false, width: 380 }), true, "a 600 px window with the sidebar open");
    assert.equal(stackBar({ compact: false, inline: false, width: NARROW_BAR }), false);
    assert.equal(stackBar({ compact: false, inline: true, width: 300 }), false, "the toolbar's inline bar never stacks");
  });

  test("the bar asks stackBar with its measured width", async () => {
    const mic = await read("client/mic.tsx");
    assert.match(body(mic, "BarBody"), /stackBar\(\{ compact, inline, width \}\)/);
    assert.match(mic, /width=\{width\}/, "SessionBar gets the rail's width");
  });
});

describe("New workspace: the bar has a line of its own", () => {
  // Ruling 12-16: on New workspace the bar sits on its own line right above the box at every width, never beside or
  // over the project, host or directory, and never in a short form without words.
  test("the item takes its own line while it shows anything", async () => {
    const item = body(await read("client/mic.tsx"), "MicNewWorkspace");
    assert.match(item, /ownSetupLine\(root\.current\)/);
    assert.match(item, /width: "100%"/);
  });

  test("no squeezed or short form beside the setup fields", async () => {
    const item = body(await read("client/mic.tsx"), "MicNewWorkspace");
    assert.doesNotMatch(item, /FULL_BAR|tight|inline=/);
  });
});

describe("no bar control is ever cut off", () => {
  // 12-16: in a chat with a "N waiting" pill left of the bar, the bar took the whole pill rail's width, so the rail
  // scrolled and X and the pencil sat past its right edge. The bar takes only the room the other pills leave; the
  // controls (X and the actions) never shrink; everything else gives way in a set order.
  test("the bar gets the room the other pills leave, never the whole rail", async () => {
    const { roomForBar, MIN_BAR } = await import("../client/rail.ts");
    assert.equal(roomForBar({ rail: 820, others: [], gap: 8 }), 820);
    assert.equal(roomForBar({ rail: 820, others: [96], gap: 8 }), 716, "a pill and its gap come off");
    assert.equal(roomForBar({ rail: 400, others: [120, 90], gap: 8 }), 174 < MIN_BAR ? MIN_BAR : 174);
    assert.ok(MIN_BAR >= 44 + 44 + 100 + 24, "two lines still fit X, the pencil and Send");
  });

  test("the rail watch measures the other pills too", async () => {
    const web = await read("client/web.ts");
    assert.match(body(web, "watchRailWidth"), /railRoom\(/);
  });

  test("narrow bars drop parts in a set order; X and the actions never drop", async () => {
    const { barParts, stackBar } = await import("../client/placement.ts");
    assert.deepEqual(barParts({ width: 1200, compact: false }), { hint: true });
    assert.equal(barParts({ width: 700, compact: false }).hint, false, "the Enter hint goes first");
    assert.equal(barParts({ width: 1200, compact: true }).hint, false, "no Enter hint on touch screens");
    assert.equal(stackBar({ compact: false, inline: false, width: 590 }), true, "below one row's needs (menu + actions + words), two lines");
  });

  test("the controls never shrink and the rest clips inside the bar", async () => {
    const bar = body(await read("client/mic.tsx"), "BarBody");
    assert.match(bar, /const line = <View style=\{\{[^}]*overflow: "hidden"/, "words, meter and time clip inside their part");
    assert.match(bar, /\{cancel\}\{actions\}<\/View>/);
    assert.match(bar, /<View style=\{\{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 \}\}>\{cancel\}\{actions\}/, "X and the actions keep their size");
    assert.match(bar, /barParts\(\{ width, compact \}\)/);
    assert.match(bar, /trailing=\{parts\.hint && enter === "send"/);
  });
});

describe("the bar's menu (item 4)", () => {
  test("one small menu replaces the chip and the choices row; no warning chips on the bar", async () => {
    const mic = await read("client/mic.tsx");
    const models = await read("client/models.tsx");
    assert.match(mic, /<MenuButton /);
    assert.match(mic, /<BarMenu /);
    assert.doesNotMatch(mic + models, /ModelChip|BarChoices/);
    assert.doesNotMatch(body(models, "BarMenu") + body(models, "MenuButton"), /TriangleAlert|mismatch/, "a model that can't run isn't offered, so nothing warns");
  });

  test("the menu takes its words and lists from client/choices.ts (Settings uses the same ones)", async () => {
    const menu = body(await read("client/models.tsx"), "BarMenu");
    assert.match(menu, /menuEngines\(/);
    assert.match(menu, /menuLanguages\(/);
    assert.match(menu, /pickEngine\(/);
    assert.match(menu, /ENGINE_WORDS\./);
    assert.match(body(await read("client/models.tsx"), "MenuButton"), /accessibilityLabel=\{menuLabel\(/);
  });

  test("phone rows are 44 pt and the menu sits in the flow above the bar, so it never covers the last message", async () => {
    const menu = body(await read("client/models.tsx"), "BarMenu");
    assert.match(menu, /const rowH = compact \? 44 : 30/);
    assert.doesNotMatch(menu, /position: "absolute"/);
  });
});
