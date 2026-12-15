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
- **Whisper never gets a part without trailing silence.** sherpa-onnx stops Whisper after 6 tokens per second of audio
  (`csrc/offline-whisper-greedy-search-decoder.cc:193`, v1.12.28), and Hebrew needs 7 to 10, so dense Hebrew was cut off
  mid-word. The worker adds 10 s of silence to every Whisper part (at most 29 s in all) and sets `tailPaddings` to 50, so
  the encoder runs on about as many frames as before. Any new path that hands audio to a Whisper recognizer goes through
  `padForWhisper` with that recognizer config. The "whisper token cap" tests in
  `tests/engine.test.ts` run the real worker against a stand-in sherpa with the same cap.
- **Whisper text is decoded from bytes in the worker.** sherpa-onnx strips invalid UTF-8 from each Whisper token on its
  own (`csrc/offline-recognizer-impl.cc:863`), and Whisper's byte-level tokens split many Hebrew letters in two, so
  those letters vanished. The worker hands sherpa a copy of the tokens file where each byte is the character
  U+E000+byte (`byteTokensFile`) and turns the text back into bytes (`textFromByteTokens`). Never point a Whisper
  recognizer at the model's own tokens file. The copy lives in the plugin's data dir (the engine's `dir`), named by the
  hash of the model's tokens file, so a changed model gets a new copy and old copies are removed; the worker refuses to
  write it inside the model's folder (Paseo's files stay untouched). Tests: "whisper tokens that split a letter" in
  `tests/engine.test.ts`.
- **The mic**: web mic in `client/web.ts` (desktop app and browsers). Phones get no mic for plugins yet:
  `client/capture.ts` feature-detects `recordAudio(onPcm, signal)` on the client context by that exact name (proposed in
  getpaseo/paseo#13375: 16 kHz PCM16, rejects `{reason: "busy"}` while Paseo's dictation has the mic). Never depend on
  it: without it the mic just doesn't show on a phone. The shape may change in review; keep the adapter in one place.
- **A dropped connection never loses or fails a recording.** Every part is stored on this device (IndexedDB) with
  the box it's for (`Target`) before it's uploaded, and dropped only once the host has it. `DictationSession.recover()`
  sends parts an earlier page left (reload, crash, dropped connection) on page load and when the browser is back
  online, then asks the host to transcribe them; their text goes to their agent chat's box, to edit, never sent.
  `persist()` turns what's only in memory into a stored part when the page hides (a phone freezes it). Done while
  offline retries `finish` until the host answers: slow, never failed. Cancel drops this device's copies.
  `SessionView.offline` and `SessionView.local` show it. Tests: `tests/session.test.ts` ("a dropped connection...").
- **The mic can end on its own** (a phone locks, a call, Siri or another app takes it, a headset goes, the permission is
  revoked, Paseo's app goes to the background). Every mic source reports that through `openMic`'s `onEnded`, and
  `DictationSession.ended()` stops there and keeps and transcribes what was said (`SessionView.ended` says why, until
  the next start or dismiss); with nothing said yet it's an error. A silence watchdog (awake time only) catches a mic
  that goes quiet without saying so. The bar never says "Listening" over a dead mic. Tests: `tests/session.test.ts`
  ("the mic can end on its own") and `tests/host-mic.test.ts`. Host rejections map to words by `reason`, never by
  the native message.
- Shortcut: `Mod+Alt+D`, Escape cancels while recording. Paseo's own dictation keeps `Mod+D` (a plugin binding can't take
  it over; the harness checked); users can swap them in Settings → Shortcuts.
- **The live bar never lives in the composer item.** Paseo measures composer items and moves them out of the toolbar
  (hidden, or into a closed sheet) when they don't fit, so an item that grows vanishes mid-recording (the New workspace
  bug, 2026-12-15). `MicItem` is one icon button of one size in every phase (`client/placement.ts`); the bar shows in a
  surface that's always on screen beside the composer: the chat footer (agent chats) and a New workspace item. A
  composer with no such surface (a draft agent tab) gets the button's states only. The watch subscription is mounted
  by `MicItem` too, so text arrives with no bar on screen. A new composer context in Paseo gets a row in `LIVE_BAR`;
  `tests/placement.test.ts` holds this.
- Every action a person has (Retry, Download, Delete, status) is also an agent tool (`server/tools.ts`).
- Offer an action only where it works: Paseo's phone app can't save a file from a plugin, so Download shows only when
  `canSaveFiles()` (client/web.ts) says so; the recording stays in Settings → Dictation and `dictation_wav` serves
  agents. `tests/plugin.test.ts` fails on a `downloadFile(` call site that doesn't ask.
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
