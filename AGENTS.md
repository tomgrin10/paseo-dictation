# Dictation

Paseo 0.21.0 or newer. A trusted plugin with client and server entries.

- `server/dictation-core/` is the **dictation core**: saved recordings, the FIFO queue, the engine worker, model choice
  and the socket. It imports only `node:` modules, its own files and `shared/audio.ts`, never Paseo, so it can move to
  paseo-plugin-kit as is. `tests/plugin.test.ts` checks that.
- **Never lose audio.** A part is written to disk (write, fsync, rename) before it's queued. Nothing in the pipeline has a
  timeout: slow is "transcribing", never "failed". Recordings are deleted only 24 h after their text was inserted (or
  24 h after cancel); failed, interrupted and never-used ones stay until a person or agent deletes them. The client
  keeps each part in IndexedDB until the server acknowledges it. Keep the tests in `tests/core.test.ts` for all of this.
- **The recording queue.** Starting a recording never waits for earlier ones (`DictationSession` with `queue: true`;
  only a live recording blocks a start). Each stopped recording joins the line (`server/dictation-core/queue.ts`,
  one pure function for state, position and `deliverable`): saved first, transcribed in line order (`queuedAt`: start
  or last Retry), delivered in line order per target. `claim` is the only gate for delivering (ready, nothing earlier
  for the same target, no live claim); a claim ends on disconnect or after `LEASE_MS` (30 s), so a closed window never
  blocks the line. Nothing leaves the line except `inserted`, `park` or `cancel`; parked items stay in Settings.
  Every queue action has an agent tool (`dictation_status` lists the line, `dictation_dismiss` parks, retry/delete take
  any id). Guarded by `tests/queue.test.ts`.
- **Events trail the state.** `core.get()` changes the moment a recording settles; its event goes out only after
  `meta.json` is saved, so a poller can read `done` before the `done` event arrives (the 12-15 macOS CI race in
  `tests/core.test.ts`). Anything that asserts on events subscribes first and awaits the event itself (`watch` in
  `tests/core.test.ts`, `lineWhere` in `tests/socket.test.ts`), never polls `get()` or sleeps. Events always carry the
  live state, so the last event is always the final one.
- **RPC and subscription names pass the SDK's check.** Paseo validates every `defineRpc`/`defineSubscription` name
  (lowercase letters, digits, `.`, `_`, `-`) and refuses the whole plugin at install on a bad one
  (`dictation.queueWatch`, 2026-12-15). `tests/plugin.test.ts` loads `shared/contracts.ts` and runs each contract back
  through the SDK; name new ones `dictation.kebab-case`.
- **Local only.** No cloud speech provider, no network call with audio, ever (Tom's ruling). `tests/plugin.test.ts`
  fails on `fetch`, `node:http(s)`, `XMLHttpRequest` or `WebSocket` in plugin code.
- **The engine** is one shared worker process per Paseo home (`server/dictation-core/engine.ts`), never per agent. It
  runs `sherpa-onnx-node` from Paseo's own install (resolved from the plugin process's entry, `process.argv[1]`) with
  the model Paseo already downloaded (`<PASEO_HOME>/models/local-speech`, chosen by Paseo's `features.dictation.stt`).
  This plugin never downloads models and never writes Paseo's config. 4 threads, loaded on first use, unloaded after
  10 idle minutes. `PASEO_DICTATION_LAUNCH` (a command prefix) can start it in its own cgroup; see README.
- **The mic**: web mic in `client/web.ts` (desktop app and browsers). Phones get no mic for plugins yet:
  `client/capture.ts` feature-detects `recordAudio(onPcm, signal)` on the client context by that exact name (proposed in
  getpaseo/paseo#13375: 16 kHz PCM16, rejects `{reason: "busy"}` while Paseo's dictation has the mic). Never depend on
  it: without it the mic just doesn't show on a phone. The shape may change in review; keep the adapter in one place.
- Shortcut: `Mod+Alt+D` (stops into the box, like the pencil), Enter sends and Escape cancels while recording. Paseo's own dictation keeps `Mod+D` (a plugin binding can't take
  it over; the harness checked); users can swap them in Settings → Shortcuts.
- Every action a person has (Retry, Download, Delete, Send, status) is also an agent tool (`server/tools.ts`).
- Offer an action only where it works: Paseo's phone app can't save a file from a plugin, so Download shows only when
  `canSaveFiles()` (client/web.ts) says so; the recording stays in Settings → Dictation and `dictation_wav` serves
  agents. `tests/plugin.test.ts` fails on a `downloadFile(` call site that doesn't ask.
- **The live bar matches Paseo's own dictation**: X cancels, the pencil puts the text in the box to edit, Send (Enter)
  sends it to the chat's agent with what was typed. A plugin can't submit a composer, so Send goes through
  `usePaseo().agents.ref(...).send()` from the chat footer, which knows the agent; a new agent's box gets the pencil
  only. Send never drops what's in the box: typed text goes with it, and with attachments (Paseo's
  `composer-attachment-tray` in the same pane, `paneHasAttachments` in `client/web.ts`; the plugin API lists only a
  plugin's own) the text goes in the box with a one-line notice instead. A send that fails puts the text back in the box (`tests/session.test.ts`), and a Retry never sends on its own.
- **The live bar moves only with data.** The meter is the mic's real levels (`client/wave.ts`), the fill is parts done
  over parts sent; nothing loops on its own, and the meter freezes when the mic stops. Reduced motion stills the glow and
  the landing. A landing runs on a phase change only (`useLanding` keys on `phase`): an idle view changes often, and an
  effect keyed on the view stopped the fade halfway and left an invisible bar in the one-tap mic's place (12-15). Pieces in `client/bar.tsx`, tested maths in `tests/wave.test.ts`.
- **X only ever cancels a recording** (live or queued; its audio goes after 24 h). Dismissing a failed one, which keeps it in
  Settings, is a "Dismiss" button, never an X; an X on a note only closes the note.
- **Every stop names where the text goes** (`targetKey`, intent send or edit), so the host's line can deliver it; the
  toolbar mic in a chat goes through the footer's pencil. Delivery happens only after `dictation.claim` says ok, in
  `client/line.ts` (`tests/line.test.ts`); a box that can't take the text leaves it in the line, never dropped.
- **The live bar never lives in the composer item.** Paseo measures composer items and moves them out of the toolbar
  (hidden, or into a closed sheet) when they don't fit, so an item that grows vanishes mid-recording (the New workspace
  bug, 2026-12-15). `MicItem` is one icon button of one size in every phase (`client/placement.ts`); the bar shows in a
  surface that's always on screen beside the composer: the composer pill slot right above the message box (agent chats; the chat footer on Paseo without it) and a New workspace item. A
  composer with no such surface (a draft agent tab) gets the button's states only. The watch subscription is mounted
  by `MicItem` too, so text arrives with no bar on screen. A new composer context in Paseo gets a row in `LIVE_BAR`;
  `tests/placement.test.ts` holds this.
- Client code: React Native primitives only; DOM access only in `client/web.ts`.
- `docs/socket.md` is the socket's contract for other plugins (Follow-up). Change it with the code, and bump
  `SOCKET_VERSION` on a breaking change.
- Verify with `npm ci`, `npm run verify`, `npm pack --dry-run`, then renders through `~/paseo-harness/tools/harness-slot`.
  The real-engine test runs only where Paseo and Whisper Turbo are installed; CI skips it.

## Public repo: no real identifiers

This repository and everything built from it are public. Never write the developer's employer, its domains, real
hostnames, colleagues, customers, work emails or absolute home paths in code, tests, docs, screenshots, commits or PR
text. Use `example`, `alice@example.com`, `/home/user`. Never use anyone's real voice in tests or renders: the sample
clips that ship with the model, or generated audio.

## Releases

Betas ship as `X.Y.Z-beta.N` on npm's `beta` tag. Tag the exact main commit; `.github/workflows/publish-npm.yml`
publishes with npm trusted publishing. It is self-contained, because the kit is not on npm and `allow-git=none` bans git
dependencies. Keep its filename: npm's trusted publisher names it. Stable tags need `release-notes/<version>.md`.
