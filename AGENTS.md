# Dictation

Paseo 0.21.0 or newer. A trusted plugin with client and server entries.

- `server/dictation-core/` is the **dictation core**: saved recordings, the FIFO queue, the engine worker, model choice
  and the socket. It imports only `node:` modules, its own files and `shared/audio.ts`, never Paseo, so it can move to
  paseo-plugin-kit as is. `tests/plugin.test.ts` checks that.
- **Never lose audio.** A part is written to disk (write, fsync, rename) before it's queued. Nothing in the pipeline has a
  timeout: slow is "transcribing", never "failed". Recordings are deleted only 24 h after their text was inserted (or
  24 h after cancel); failed, interrupted and never-used ones stay until a person or agent deletes them. The client
  keeps each part in IndexedDB until the server acknowledges it. Keep the tests in `tests/core.test.ts` for all of this.
  **Every part is kept until the host has it** (`every-part-is-kept-until-the-host-has-it`, `client/session.ts`):
  a part reaches IndexedDB at once, never behind an earlier upload (offline, the hiding page's tail still gets
  there); each recording keeps a `HEAD` record with its part count until the host accepted `finish`, so a drop
  between the last part and `finish` still finishes after a reload; Cancel marks the recording first, so no queued
  write lands after it; a part or a tail write the device couldn't keep sets `unsaved` (counted per recording, so a
  cancelled one never marks the next), and the bar says it couldn't save instead of "Saved on this device"; a
  recording that ends with nothing to keep (Cancel, a failed start, a mic that ended before any sound) goes through
  `release()`, so no `HEAD` stays behind holding a lease. Guarded by "a dropped connection never loses or fails a recording" in
  `tests/session.test.ts`.
  **A crash loses seconds, not a part** (`a-crash-loses-seconds-not-a-part`): while recording, the audio not cut yet is
  rewritten as the `TAIL` record every `TAIL_MS` (3 s), and a reload sends it as the next part unless a part already
  took its number; the tail keeps its own number (`at`) even when the stored count fell behind. **Recovery never takes a live recording** (`recovery-never-takes-a-live-recording`): the page
  recording keeps its `HEAD`'s `alive` fresh (every `LEASE_MS` / 3), and `recover()` in another tab leaves a
  recording alone until its lease (15 s) ran out, then looks again by itself (no reload needed). Same tests.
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
- **Core tests never assume engine speed.** The engine runs in the background on its own clock, so a test waits
  for the state it needs (`until`, `watch`) before the next step, and `failNext(n, fill)` names the audio that fails, so
  a failure never lands on an earlier recording still in line (the 12-15 macOS failure of "only inserted text older
  than 24 h is deleted"). Check new core tests with a slowed fake engine (a 30 ms wait in `transcribe`).
- **Test files always exit.** With a name pattern that filters out every test, node starts a file's root `after` while
  its `before` is still awaiting, so setup opened late (a socket server, a connection) outlived cleanup and the
  process never exited (12-15: six filtered runs hung for 17 h). File-wide setup goes through `fileSetup` in
  `tests/hooks.ts` (cleanup awaits the same setup), never bare root-level `before`/`after`. `tests/exits.test.ts` runs
  every test file with a pattern that matches nothing and fails on one that doesn't exit cleanly within 20 s. The
  runner gives each test 120 s (`--test-timeout` in `npm test`), so a hang fails fast; a test that truly needs longer
  says so with its own `timeout`.
- **RPC and subscription names pass the SDK's check.** Paseo validates every `defineRpc`/`defineSubscription` name
  (lowercase letters, digits, `.`, `_`, `-`) and refuses the whole plugin at install on a bad one
  (`dictation.queueWatch`, 2026-12-15). `tests/plugin.test.ts` loads `shared/contracts.ts` and runs each contract back
  through the SDK; name new ones `dictation.kebab-case`.
- **Local by default; the cloud engine is opt-in** (Tom 12-16, overriding Q280 "never cloud" for an opt-in third-party
  engine; see "The cloud engine"). No other network call with audio, ever. `tests/plugin.test.ts`
  fails on any mention of `fetch`, `node:http(s)`/`net`/`tls`/`dgram`, `XMLHttpRequest`, `WebSocket` or `EventSource`
  in plugin code (a mention, not a call: `globalThis.WebSocket` once slipped past a `WebSocket(` pattern), except the files in its
  `NETWORK_EXCEPTIONS` list (each with why, its one allowed import and its own checks; a new one is a row there, never
  a second test). The model download (`server/dictation-core/download.ts`) is one: https only (plain http only to
  127.0.0.1, in tests), it imports only `node:` modules and the model list, never sees audio, and only
  `server/service.ts` imports it. The local endpoint (`server/endpoint.ts`, "Use for Paseo's dictation") is the
  other: it imports only `createServer` from `node:http`, listens on `127.0.0.1` only (`LOOPBACK`, never `0.0.0.0`),
  serves `POST /v1/audio/transcriptions` with a random key to Paseo's daemon on the same host, and makes no calls out.
  The socket for other plugins (`server/dictation-core/socket.ts`) is a Unix socket file only. Soniox
  (`server/soniox.ts`) imports only `cloud.ts`, talks only to its fixed address (127.0.0.1 in tests), sends the key
  only in the subprotocol and logs nothing but lengths.
- **The cloud engine** (`server/dictation-core/cloud.ts`, provider-neutral). A provider is an adapter
  (`CloudProvider`: `open()` → `write`/`end`/`close`, `onText` with final + partial text, `onError`) listed in
  `server/cloud-providers.ts`; each one gets its own `NETWORK_EXCEPTIONS` row. Soniox (Q300, `server/soniox.ts`) is
  **hidden until a key is saved** (`CloudProvider.hiddenWithoutKey`), all in stored settings that change live, never an
  env var (that needs a Paseo restart): no key, nothing about it shows to a person and nothing changes
  (`dictation_settings` still takes `cloudKeyFile`). **Saving the key is the opt-in** (orchestrator 12-16, replacing
  the pick-only stage and `cloudDefault`): from then on it's the default and Auto runs it ("Auto, now Soniox").
  Going back to local is one pick and it sticks: a model picked by name (the bar menu, Settings, an agent) stores
  `engine: "local"`; Auto (`model: "auto"`) hands it back. Its mixed Hebrew + English numbers (`SONIOX.checks`) are
  data only and gate nothing. Tests: "a saved key makes it the default" in `tests/cloud-service.test.ts`. **No provider, no cloud anywhere**: everything a person or agent sees is built from the providers a person may see.
  With none, settings and status carry no `cloud`, Settings has no key row (`cloudKeyProvider`), `dictation_settings`
  offers no cloud fields or words (a stray one hears "No cloud speech provider is available yet"), and the bar never
  gets a note. "no adapter, no cloud anywhere" in `tests/cloud-service.test.ts` holds this. With a provider chosen and its key saved it's the default engine: the core opens a stream at `start()`, feeds it
  the audio in order with no gaps (live frames from `dictation.stream`, then the saved parts fill any gap), shows its
  text live, and on `end()` marks the parts done without the local model. **Never lose audio** still holds: parts are
  saved first, and on any trouble (refused, dropped, no final text within `END_TIMEOUT_MS` after the last audio, a
  restart) the saved parts go to the local model, and the bar says so only then. **The end deadline is the provider's
  silence** (`maybeEnd`): it starts only once the adapter has sent every byte (`CloudStream.sent`; Soniox paces audio to
  real time, so a note handed over at once, from the socket or Retry, leaves over its whole length) and every answer
  (`onText`) restarts it. Counted from the hand-over it dropped every note longer than about 15 s a few seconds in
  (12-18). Tests: "a recording handed over faster than real time..." and "a provider still answering..." in
  `tests/cloud.test.ts`. **A reconnect sends each message once** (`a-reconnect-sends-each-message-once`,
  `server/soniox.ts`): Soniox numbers every message it gets, so from a drop until its `reconnected` answer new audio only
  joins the replay log (`caughtUp`), though the socket is already open; sent in that gap it was heard twice (#55). Only a
  connection's `onclose` starts the next try, never two at a time. Tests: "talking on while a reconnect waits..." and
  the two after it in `tests/soniox.test.ts`. **A drop keeps the cloud's words for
  whole parts** (`fallBack`): the final tokens' `endMs` mark how many whole parts it finished; those parts keep its
  words, the rest go to the local model, stitched in order, and the note names the provider and where it dropped
  (`FALLBACK_NOTE` when it finished none). The bar and Settings build their words only from the data (`cloudFallback`: provider, reason, `localFromMs`) through `fallbackWords` in `client/choices.ts`, the same helper as the bar's Engine menu (one source of strings; `note` stays for agents and old clients). Slow is never failed. Retry goes through the cloud engine when it's on
  (every saved part from disk, usage kind `retry`), else local. The cap (`cloudCapUsd`, off by default) and any other
  reason `open()` says no reach the bar through `LiveEngine.why`. Words come with the cloud's language tags as `dir`
  (rtl/ltr), which the live line follows. Every bar note fits one phone line (`NOTE_MAX`, 33 characters with the
  provider's label; `fallbackWords`' short forms too, tested in `tests/choices.test.ts`; longer ones were cut off mid-word in the 12-16 renders). The endpoint (Use for Paseo's dictation) and the socket go through the
  **The bar names the engine that transcribes** (12-16: a model stored before #43 left the bar saying "Whisper Turbo ·
  Detect" while Soniox transcribed). The server publishes `effective.now` (engine, label, language) from the same
  decision `openCloud` takes (`cloudNow` + `cloudLanguage`); the bar's words, its accessible label, the menu's check and
  its languages read only `barEngine` (`client/choices.ts`), which is `now`, or the local model while `cloudFallback`
  says it stands in. Never the stored pick: `now.via` and every recording's `via` agree (tests/cloud-service.test.ts
  runs every state, including the pre-#43 one).
  **Never an empty done for audio**: a cloud answer with no words for a recording that has audio is a fallback
  (`reason: "empty"`), and the local model listens to every part; only its silence ends a recording done and empty
  (12-16: 9 s of quiet speech came back from Soniox as nothing).
  same core, so they use it too. **The key** lives in `<PASEO_HOME>/dictation/cloud/<provider>.key` (0600, folder
  0700, `server/cloud-keys.ts`), is read only to open a stream, and is never in settings, status, RPC output, the audit
  line, a log or an error; agents set it from a key file (`dictation_settings` `cloudKeyFile`), never as text. Saving runs the provider's
  `check` (100 ms of silence, no speech): `refused` (the provider says the key is wrong) isn't saved; one it couldn't reach is saved, and
  Settings shows the answer. **A check reads auth, not the reply's shape** (`checkReply` in `server/soniox.ts`): only
  401/403/unauthenticated refuse a key; 402, 429 and 5xx keep it with the provider's words; any other reply came past
  auth, so the key works (12-16: Soniox's "No audio received." to the old empty check read as a failure). The mock
  answers an empty stream the way Soniox does (`RECORDED.NO_AUDIO` in `tests/soniox-mock.ts`), and each reply has a
  case in "the key check reads each of Soniox's replies" (`tests/soniox.test.ts`). **Context is only the person's list** (`cloudTerms`, `CloudStreamOptions.terms`): never
  workspace, file or chat content; none listed, none sent. **Every cloud call comes from the server**: the Mac copy and
  phones send audio to the server, which holds the key; Auto routes a recording to it while its cloud engine is on
  (`ChooseInput.hostCloud`), and `Router.stream` sends live frames only there. Logs
  never carry audio, transcripts, provider errors or keys. `PASEO_DICTATION_FAKE_CLOUD=1` adds an invented stand-in
  (`fake-cloud.ts`, no network) for renders. Tests: `tests/cloud.test.ts`, `tests/cloud-service.test.ts`,
  `tests/cloud-session.test.ts`.
- **Cloud usage** (`server/usage.ts`, `client/usage.tsx`, Tom 12-16: "I want to also see the billing cost over time
  in the plugin page"). The core calls `onUsage` once per closed cloud stream (ok or fallback); the service appends
  that line to `<PASEO_HOME>/dictation/usage.jsonl` (0600, folder 0700). A line holds numbers and ids only (`clean()`
  keeps the known fields): never text, audio or a key. `seconds` is the provider's own number (`source: "provider"`)
  or the stream's time from its start message to close (`"metered"`: providers bill the session, finalize and reconnect waits included, never the connect before the start message; "the connect handshake isn't metered" in `tests/soniox.test.ts`). Dollars are worked out when read:
  `costUsd` where the provider reported it, else seconds x the rate (Settings' price per hour,
  `cloudRateUsdPerHour`, else the adapter's published `rate`); anything worked out is labelled an estimate, and the
  rate it used is always shown with it. Buckets are UTC (midnight, Monday, the 1st): 14 days, 8 weeks or 6 months,
  the period a view choice saved on the server (`usagePeriod`). The monthly cap (`cloudCapUsd`, off by default) is
  the spend cap's; the page only shows spend vs cap while it's on, and only in the Cloud cost meter (the cap row in Engine is just the control, `tests/usage.test.ts` "spend vs cap shows once"); the cap reads `spentUsd` with `usageRate()`.
  **Hidden entirely while no cloud key is saved**: `dictationUsage()` is null and the section renders nothing; with no
  provider registered there's no `dictation_usage` tool either; with a provider but no key the tool says so with no
  numbers. Agent parity: `dictation_usage` reads it and sets the period and rate, audited like Settings. Tests:
  `tests/usage.test.ts`, `tests/usage-service.test.ts`.
- **One engine, memory budget about one Whisper Turbo + 70 MB** (coordinator, 12-15: Turbo plus ivrit.ai's Hebrew
  model for Hebrew + English). One shared worker process per
  Paseo home (`server/dictation-core/engine.ts`), never per agent and never a second copy per plugin. It runs
  `sherpa-onnx-node` from Paseo's own install (resolved from the plugin process's entry, `process.argv[1]`). 4 threads,
  loaded on first use, unloaded after 10 idle minutes. `PASEO_DICTATION_LAUNCH` (a command prefix) can start it in its
  own cgroup; see README. A second model loads only as an offered language choice's `helper`, with the main
  one and in the same worker; never two main models, never one per plugin.
- **Switching models.** Starts are serialized (`start()` in `engine.ts`). When the model or language in effect differs
  from the loaded worker's (`targetKey`), the old worker finishes the parts it was already sent, exits, and only then
  the new one loads; parts not sent yet run on the new model. Nothing is re-run and nothing is lost
  (`tests/engine.test.ts`, "switching models"). A loaded engine switches as soon as the choice changes; an unloaded one
  loads the new choice on the next dictation.
- **The model list is data** (`server/dictation-core/catalog.ts`): id, label, engine family (Whisper, NeMo or zipformer
  transducers, streaming zipformer, SenseVoice, ...), files, the languages it handles, its language choices, size and
  where its files come from. A model is one or more files plus its languages. A new model is one entry; Settings, the
  live bar and the tools list it with no other change. A language choice is `auto` (detect one language per part), one
  code (`he`), or a mix (`he+en`). A mix carries a `helper` (a second model that re-decodes some parts, credited
  wherever it's offered; until it's downloaded the main model runs alone, detecting, via `helperMissing`, and picking
  the choice plans its download) and the `checks` that let it be offered (below). Whisper can only force one code or
  detect among all its languages. A model's `defaultChoice` is set only from benchmark data, never by guess;
  `tests/models.test.ts` checks there's none until then.
- **Language options come from verified capabilities** (Tom, 12-16: "why is there an English+Hebrew option at all if
  it's not actually feasable"). A choice that names more than one language is offered only when its `checks` pass
  `MIXED_PASS` on both sets (mid-sentence switches and whole sentences back to back: WER <= 25%, the second
  language's words kept >= 90%). `offeredChoices` in `catalog.ts` is the one filter: Settings, the live bar, the tools,
  `setDictationSettings` and `pickChoice` see only what it returns, so a mix without passing numbers never shows,
  can't be set, and never runs. Hebrew + English (Whisper + ivrit.ai's zipformer) failed (12-15 benchmark: mid-sentence
  WER 63.1%, 3% of English terms kept; joined WER 56.5%, 53.7% kept), so no local model offers it; its numbers stay
  in `HEBREW_ENGLISH`. A saved retired mix detects (forcing one of its languages garbles the other) and says so in
  plain words. Tests: "every option that names more than one language carries a passing mixed-language check" and
  the ones next to it in `tests/models.test.ts`. A new mix, or a new engine's, comes with its own numbers.
- **One languages list** (coordinator 12-18: Language and Your languages merged before 0.1.0). `languages` in
  settings.json is the one list of the languages the person speaks (codes, their order, any language: none is built in
  or special). Empty = Detect any language; one = always that language (the old forced choice); two or more = detect
  which of them is spoken; absent = Paseo's own language setting ("Use Paseo's language setting instead" stores no
  list). `language` in settings output is derived from it for older clients and the resolver, never stored. An old
  `language` key is folded in once on load (`migrateLanguages` in `server/service.ts`: a forced language joins the
  list first, or is the list of one; Detect keeps a list, or with none is the empty list; a retired mix is its
  languages), then removed from the file. `setDictationSettings` and `dictation_settings` take `languages`; the old
  `language` field maps onto it (a code = that one, `auto` keeps a list of two or more else empty, null = Paseo's
  setting), and both given must agree or nothing is saved. A list a verified mix covers exactly runs as that mix. Settings
  shows one Languages control (`LanguagesControl` in `client/models.tsx`, its words from `languagesHint`), and the bar's
  menu sets the same list (`menuLanguageRows`: the list itself while it has two or more, Auto, single languages).
  **A single pick in the bar never loses a list** (coordinator 12-18): the last list of two or more is kept
  (`recentLanguages` in settings.json, written whenever a list of two or more is saved or replaced) and stays the
  menu's first row, one tap from coming back; Settings shows only the list in use. Tests: "a single pick in the bar
  keeps the list one tap away" in `tests/choices.test.ts` and `tests/models.test.ts`.
  **A part's language is always one of the list's** (Tom 12-18: a Hebrew note's Whisper fallback came back in
  Japanese): `resolveModel` gives Whisper `allowed` (a language that reaches it from outside the list anyway, from
  Paseo's own setting, detects within it and says so; a model that handles none of them, or can't be limited, says so
  in plain words), and the worker's `pickAllowed` keeps Whisper's detection only when it's in the list, else decodes
  the part in each listed language (`setConfig`, no reload) and keeps the best (stopped before the token cap, own
  script, distinct words; ties keep the person's order). The cloud engine gets the list as strict language hints
  (`CloudStreamOptions.languages`, Soniox `language_hints_strict`); with no list it sends no hints. **A name it doesn't
  know is named, never dropped**: nothing is saved, and the field keeps what was typed. Tests: "one languages list" in
  `tests/models.test.ts` (each migration case, what the list means, Paseo's setting, agent parity, the old field), "the
  bar's menu follows the one languages list" in `tests/choices.test.ts`, "allowed languages" in `tests/engine.test.ts`
  (the invariant over every mix, and the real Whisper), the hints test in `tests/soniox.test.ts`.
- **Hebrew + English routing** (not offered: it failed the mixed check above; the worker keeps it for a mix that
  passes) (worker, `routeToHelper` in `server/dictation-core/worker-source.ts`). Whisper decodes
  every part first. A part whose text has letters but no Latin word (two or more letters) is decoded again by the
  helper and the helper's text is used; any English word keeps Whisper's text. Measured 12-15 against "Latin share
  <= 50%" and "Hebrew share > X" on FLEURS he/en, 60 mixed clips and 30 synthetic mid-sentence clips: same English and
  mixed results, and Hebrew-share rules miss the Hebrew parts Whisper writes as Arabic (5 in 100). Known limit: when
  Whisper writes Hebrew in Latin letters (1 in 100 FLEURS clips, often on mid-sentence switches), Whisper's text is
  kept. The helper is a streaming zipformer fed the whole part plus 1.5 s of silence (1.5 s measured better than
  0.66 s). Tests: "Hebrew + English routing" in `tests/engine.test.ts` (Hebrew, Hebrew written as Arabic, English, an
  English word inside Hebrew, no letters, no helper).
- **Which model runs**: this plugin's choice (`model`, `language` in `<PASEO_HOME>/dictation/settings.json`, through
  `server/settings-file.ts`, the same file and module as "Transcribe on") overrides Paseo's `features.dictation.stt`;
  with no choice it follows Paseo's setting as before: a fresh install uses Paseo's own dictation model, never a mic
  that doesn't work (`tests/models.test.ts`). The language: the person's choice when the model offers it, else
  the model's benchmark default, else Paseo's language setting, else detect; a model that can't do the chosen one says
  so in plain words (`pickChoice` in `model.ts`). While Paseo's dictation points at this plugin, "Paseo's setting" means the
  model it had before (`PaseoLink.modelSetting`). Only "Use for Paseo's dictation" writes Paseo's config (below).
- **Downloads.** Tom, 12-15: "make me be able to switch models and stuff and choose languages, I want the best model for
  hebrew + english on my machine". So the plugin may download a model it lists; it shows the size first; a person or an
  agent tool starts the download; files go in the plugin's data dir (`<PASEO_HOME>/dictation/models`); delete removes
  them; it never writes Paseo's config; speech stays local (downloading weights isn't cloud speech). Models in Paseo's
  catalog that Paseo already downloaded keep using Paseo's files, and the plugin never deletes those. A download
  resumes (Range) or restarts safely, checks the catalog's size and sha256, writes to a temp file and unpacks into a
  temp folder, then renames into place; one at a time; https only. `tests/models.test.ts` covers each of these.
  **A download settles only after its file is closed** (`fetchResumable` in `download.ts`): a dropped connection
  ends the `.part` write stream and waits for `close`, never rejects while the open or writes still wait in libuv's
  queue, so "failed" means every byte counted is on disk and nothing writes after it (12-16: on a busy machine the
  resume test read an empty `.part`). Tests that check files a download left read them after `settled`, never on a
  timer. Guarded by "a cut download's bytes are on disk before it says it failed, even on a busy machine".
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
- **Parts are cut in the quiet of a pause, not where it starts.** `ChunkCutter` finds the first quiet 100 ms window,
  then cuts at the quietest window of the next 0.5 s, so a word's fading end stays with the word. Cut at the first quiet
  window, the next part held a scrap of the fade: not silent enough for `isSilent`, and Whisper made up text for it
  ("Thank you.", "… … …"). Tests: "a word's fading end stays with the word" in `tests/audio.test.ts`.
- **Whisper repeat loops are cut to one copy.** Whisper sometimes repeats a phrase until its token cap ("תודה רבה.
  תודה רבה. …"), most often when the language is forced and the speech is in another one (19 of 100 FLEURS parts
  forced to Hebrew, 1 of 260 on auto). The worker keeps one copy of a phrase of up to 8 words repeated 4+ times in a row
  and drops a cut-off copy at the end (`dropRepeatLoops`); 3 repeats ("no, no, no") are speech and stay. Tests:
  "whisper repeat loops" in `tests/engine.test.ts`.
- **Whisper text never ends in dots on their own.** Whisper fills silence with standalone dots ("The end. … … …"),
  and every Whisper part ends in silence (`padForWhisper`). The worker drops dots standing alone at the very end
  (`dropTrailingDots`); dots attached to a word or inside the text are the speaker's and stay. Any new Whisper decode
  path runs its text through it. Tests: "whisper dots over silence" in `tests/engine.test.ts`.
- **The mic**: web mic in `client/web.ts` (desktop app and browsers). Phones get no mic for plugins yet:
  `client/capture.ts` feature-detects `recordAudio(onPcm, signal)` on the client context by that exact name (proposed in
  getpaseo/paseo#13375: 16 kHz PCM16, rejects `{reason: "busy"}` while Paseo's dictation has the mic). Never depend on
  it: without it the mic just doesn't show on a phone. The shape may change in review; keep the adapter in one place.
- **A dropped connection never loses or fails a recording.** Every part is stored on this device (IndexedDB) with
  the line target of the box it's for (`Target`, from `endTarget`) before it's uploaded, and dropped only once the host
  has it. `DictationSession.recover()` sends parts an earlier page left (reload, crash, dropped connection) on page load
  and when the browser is back online, then finishes the recording into the line as "edit" to that target: the line
  puts the text in that box, never sends it. The target is stored, never the intent. Its text goes **after** the box's draft
  (`fromEarlierPage` → `appendTo`, joined by `joinPrompt`), never at the cursor: after a reload the cursor sits at the
  start of the restored draft. The line hands every `insert` the recording id for this (`tests/line.test.ts`).
  `persist()` turns what's only in memory into a stored part when the page hides (a phone freezes it). Done while
  offline retries `finish` until the host answers: slow, never failed. Cancel drops this device's copies.
  `SessionView.offline` and `SessionView.local` show it. Tests: `tests/session.test.ts` ("a dropped connection...").
  **The bar never goes blank over a recording the host doesn't have yet** (phone test A4, 12-16: airplane mode drops
  Paseo's own connection, so the host's line can't list a recording stopped offline, and the session is idle once it
  hands off). A recording handed to the line stays in `handoffs` until the host accepts `finish`; its first failed
  upload or finish puts it in `local`, so every bar (chat and New workspace) shows "Saved on this device" with its
  length until then, and a reachable host never flashes it. Anything new that shows the line also shows `local`.
  Tests: "queue mode: Done while the host is unreachable..." and "...never flashes the offline note".
- **The mic can end on its own** (a phone locks, a call, Siri or another app takes it, a headset goes, the permission is
  revoked, Paseo's app goes to the background). Every mic source reports that through `openMic`'s `onEnded`, and
  `DictationSession.ended()` stops there and keeps and transcribes what was said (`SessionView.ended` says why, until
  the next start or dismiss); with nothing said yet it's an error. A silence watchdog (awake time only) catches a mic
  that goes quiet without saying so. The bar never says "Listening" over a dead mic. Tests: `tests/session.test.ts`
  ("the mic can end on its own") and `tests/host-mic.test.ts`. Host rejections map to words by `reason`, never by
  the native message.
- **Transcribing on this device** ("This Mac", `client/devices.ts`, `client/route.ts`). It relies on Paseo evaluating
  every connected host's copy of this plugin in **one renderer realm** (app `plugins/registry.ts`, `evaluate.ts`'s
  `globalThis.eval`), each with an `rpc` bound to its own host. Every copy registers its engine on
  `globalThis[Symbol.for("paseo-dictation.rendezvous")]` and unregisters on cleanup. The handshake is
  `RENDEZVOUS_VERSION`: bump it on any change to `DeviceEngine` or `RegisteredCopy`; copies with another number never
  see each other, and that means "not available" (the host transcribes), never an error. The container's own shape
  (`shape: 1`, `copies`, `listeners`) never changes. "This device" = the copy's `dictation.device` (home + machine
  name or parent pid) matches the desktop app's built-in host (`desktop_daemon_status`, read only in `client/web.ts`).
  `findThisDevice` is the one lookup, so it can move to an upstream `hosts()` + `rpc({ host })` later. If Paseo ever
  isolates plugin realms the registry stays empty and everything runs on the host with the bar saying so;
  `tests/devices.test.ts` checks that, two fake copies, and the Mac copy vanishing mid-recording and mid-transcribing.
  **Never lose audio across copies**: a recording stays on the copy it started on; while it's on this device the
  client keeps every part, and if that copy goes away or stops answering, every part is sent to the host and it
  finishes there. Retry, Download and Delete go to the copy that holds the recording; Settings merges both lists.
  "Transcribe on" (`auto` | `this-device` | `host`) lives in `<PASEO_HOME>/dictation/settings.json` on the message
  box's host: `dictation.transcribe_on.get/set` and the `dictation_transcribe_on` agent tool. In the UI the host is
  always named by its Paseo label (`dev-box`), never the word "Host"; `host` is only the stored value. Without the desktop
  app (phones, browsers) nothing ever mentions a Mac: every setting runs on the host with no note. In the desktop app
  a note shows only when the person chose This Mac or the Mac's copy left mid-recording; Auto falls back silently. A recording that moved
  leaves its first parts on the Mac: Settings cancels that leftover once the host's copy is done (`movedLeftovers`),
  so the 24 h cleanup deletes it.
- **One line across two copies** (`client/across.ts`, rendezvous v2). `DeviceEngine` v2 adds `queue`, `claim`,
  `fallback`, `park` and `watchQueue` (the copy's own non-hook `client.subscribe` when its Paseo has one, else reads
  `dictation.queue` only while that line has items or a recording started there is going); a v1 copy counts as absent,
  so Auto falls back to the host. **Order** is `stampedAt`, the renderer's `Date.now()` at start, passed to
  `dictation.start` and kept in `QueueItem`: both copies get the same clock, while each host's `createdAt` is its own
  and they skew. `mergeLines` interleaves the two lines by stamp and keeps each host's own order within it; an id in
  both lines moved, and the host's row wins. A move passes the same `stampedAt` and `ageMs` (how long ago it started,
  on the renderer's clock) to the host's `start`, so it joins the host's line where it would have been, whatever the two clocks say.
  **The gate** is one function, `crossGate`: claim an item on its copy only when that copy says ok AND nothing
  earlier for the same target sits in the other copy's line or is still unlisted from this window (`Router.pending()`).
  `Across.claim/inserted/fallback` have `LineDeps`' shapes, so `Line` delivers across both copies unchanged; park,
  cancel and retry go through `engineFor(item)`. A Mac that unregisters or stops answering drops out of the merge at
  once (`watchDeviceLine` gives `null`), never a stale snapshot. Text that went in while the Mac vanished before hearing
  `inserted` is owed: when the id shows up on the host (moved), it's marked inserted there, never delivered twice.
  `tests/across.test.ts`: skewed clocks both ways, a Mac that vanishes mid-claim, two windows racing, unlisted items.
- **Settings rows sit in Paseo's card, under the kit's heading** (`settings-rows-sit-in-a-card`). With more than one
  host, Paseo 0.23 draws each host's settings inside a card, where a loose `SettingsRow` and Paseo's `SettingsSection`
  change their distances, and a plugin can't tell. So every group is `SettingsGroup` (`client/settings-group`, vendored
  from the kit: never edit it here) with its rows in one `SettingsCard`. The card draws a line between its direct
  children: give it rows, a list of rows or null, never a component that draws several rows or none (`modelRows`,
  `useCloudRows`). Anything else in the card (a chart, a meter, a field under a row) goes through `RowInset`
  (`client/kit.tsx`, 16 px like the rows). `tests/settings-cards.test.ts`, and "the Cloud cost block lines up with the
  settings rows" in `tests/usage.test.ts`. Check changes with one and with two hosts.
- **Settings file**: every plugin setting goes through `server/settings-file.ts` (`SettingsFile.read()`,
  `update(patch)`): it keeps keys it doesn't know, serializes writes, writes atomically (tmp, fsync, rename) and keeps
  an unreadable file aside instead of overwriting it.
- **On screen the host has a name**: its Paseo label ("dev-box") or "this Mac", never the word "host". `host` is only the
  stored `Transcribe on` value and code. `tests/plugin.test.ts` scans `client/` for it.
- **Every RPC call passes its input** (`{}` for an empty one), and `useRpc` results are never cast: Paseo parses each
  input against its contract and refuses `undefined`. A cast once hid a no-input read of Transcribe on, so every
  setting read as Auto (`savedSetting`, `tests/plugin.test.ts`, `tests/devices.test.ts`).
- **44 px touch targets on phones**: every `Button` and `IconButton` takes the layout's `compact` (44 px tall there);
  `tests/plugin.test.ts` checks it. Errors on screen are one line (`firstLine` in the engine), never a stack, and never Paseo's RPC wrapper (`Request failed: … requestType=… code=…`): every settings error goes through `plainError` (`client/errors.ts`, via `errorText`), tested in `tests/errors.test.ts`.
- Shortcut: `Mod+Alt+D` (stops into the box, like the pencil), Enter sends and Escape cancels while recording. Paseo's
  box handles Enter itself (it would send the typed text alone), so Enter is taken in the capture phase, scoped to the
  dictating pane (`captureEnter` in `client/web.ts`), not with a keybinding. Not on touch screens, where Enter
  in the box is a new line. Paseo's own dictation keeps `Mod+D` (a plugin binding can't take
  it over; the harness checked); users can swap them in Settings → Shortcuts.
- **Writing Paseo's config: only "Use for Paseo's dictation"** (`server/paseo-link.ts`). It writes only
  `features.dictation.stt`, through the daemon's config RPC, and it can always be undone:
  - Paseo's previous provider is saved (to `paseo-link.json`) before ours is written. Enabling refuses when the
    previous one has a saved API key, because the config RPC never returns it, so it couldn't be put back.
  - Paseo's dictation never stays pointed at an endpoint that can't answer. The previous provider comes back when the
    switch is turned off, when the plugin stops or is disabled, and when the engine can't start. After a crash with
    no cleanup, the next start listens at once (failing fast) and the first call re-checks and restores. A provider
    someone picked in Paseo since then is never overwritten. `tests/paseo-link.test.ts` covers each case.
  - It's re-checked with the plugin's own Paseo API (`server.paseo`, Paseo 0.23; `PaseoLink.own`): at start, on calls, and
    every 30 s while it's on. On 0.23 the API a call brings is closed once the call returns, so the re-check and the
    restore on stop must never use that one. Before 0.23 there is only the calls' (`PaseoLink.offer`), and the client
    calls `dictation.paseo_link.status` once at start.
  - The endpoint fails fast (503) when the engine can't run. Otherwise there's no timeout, as everywhere else. Audio is
    saved through the core before it's queued, and the same audio sent twice (the SDK retries) is transcribed once.
  - Endpoint recordings start with `delivery: "caller"`: Paseo gets their text from the HTTP answer, so they never join
    the composer's delivery queue (`inLine`), even when failed or retried. They still show under Recent recordings.
- Every action a person has (Retry, Download, Delete, Send, status, Transcribe on, Use for Paseo's dictation, the
  model, language and buttons, model download and delete) is also an agent tool (`server/tools.ts`:
  `dictation_models`, `dictation_settings`, `dictation_model_delete`, `dictation_transcribe_on`;
  `server/paseo-dictation-tools.ts`: `dictation_use_for_paseo`). Downloading and deleting a model, and Use for Paseo's
  dictation, plan first and act only when called again with the plan's id (10 minutes, once). Every download, delete,
  settings change and Use for Paseo's dictation change, from Settings or a tool, is a line in
  `<PASEO_HOME>/dictation/audit.jsonl`. The model in use can't be deleted (pick another first), and Paseo's own
  downloads are never deleted.
- Offer an action only where it works: Paseo's phone app can't save a file from a plugin, so Download shows only when
  `canSaveFiles()` (client/web.ts) says so; the recording stays in Settings → Dictation and `dictation_wav` serves
  agents. `tests/plugin.test.ts` fails on a `downloadFile(` call site that doesn't ask.
- **The live bar matches Paseo's own dictation**: X cancels, the pencil puts the text in the box to edit, Send (Enter)
  sends it to the chat's agent with what was typed. A plugin can't submit a composer, so Send goes through
  `usePaseo().agents.ref(...).send()` from the chat footer, which knows the agent; a new agent's box gets the pencil
  only. Send never drops what's in the box: typed text goes with it, and with attachments (Paseo's
  `composer-attachment-tray` in the same pane, `paneHasAttachments` in `client/web.ts`; the plugin API lists only a
  plugin's own) the text goes in the box with a one-line notice instead. A send that fails puts the text back in the box (`tests/session.test.ts`), and a Retry never sends on its own.
- **A message says whose words it carries** (`says-who-wrote-it`): dictated text goes out with a message id that starts
  with `by-person:` (`shared/by-person.ts`), from the live bar and from `dictation_send`. Paseo names nobody behind what a
  plugin sends; Edit Messages reads the id, to offer its icons on your own words. `dictation_send` asked for again after a
  failed or lost answer keeps its id, because Paseo takes an id only once; after a success it's a new message. Test:
  `tests/plugin.test.ts`.
- **The live bar is the meter, time, words, one menu, X and the actions; nothing else while you talk** (item 4,
  12-16). The menu button says "Auto" until something is picked, then the engine's short name and/or the language; its
  accessible name always names the real engine and language (`menuLabel`). The menu (`BarMenu` in `client/models.tsx`)
  offers only what can run now: Engine = Auto plus downloaded engines (`menuEngines`), Language = the verified choices
  of the engine in effect, Auto's resolved one included (`menuLanguages`; a choice needing a model that isn't on disk
  isn't offered). So the bar never shows a warning chip or a mismatch: picking an engine that doesn't handle the
  language also picks its own language (`pickEngine`). Everything else (downloads, More models) is in Settings. Where
  it runs is no standing label: a note (`where.note`, the cloud fallback line from `fallbackWords`) names the host only
  when a recording didn't go where you'd expect, in one line. The words Settings and the menu share (Auto, the local
  engine, the fallback line) live once in `client/choices.ts` (`ENGINE_WORDS`, `autoEngine`, `fallbackWords`); the
  cloud engine answers through `autoEngine` too. "auto" is a `dictation_settings` value for the engine (no pick, the
  plugin chooses) as for the language. The menu sits in the flow above the bar (never over the chat), side by side on
  phones with 44 pt rows. Tests: "the bar's menu" in `tests/placement.test.ts`, `tests/choices.test.ts`, the agent
  parity test in `tests/models.test.ts`.
- **The live bar's settings** come from the same store as Settings → Dictation (`client/models.tsx`, one per
  window). `mainAction` picks the big button (Send by default, like Paseo's), `enterKey` what
  Enter does while recording; the accessible names stay "Stop and send" and "Stop and insert the text to edit". Settings lists the models you can use now
  first and folds the rest under one More models row (`splitModels` in `client/choices.ts`; open or closed is
  `moreModels` in settings.json, settable by `dictation_settings`).
- **One feed per host per window, and no polling** (`client/feed.ts`, `client/feed-context.tsx`). The line and the
  settings come over one `dictation.queue-watch`, however many mics, bars and settings rows are up: the server sends
  both first, then each change (`DictationService.watchSettings`). Never add a timer or a `settings.get` to a
  component: before this every open chat asked every 15 s. Changes from outside the plugin (Paseo's own dictation
  setting, a model Paseo downloaded) are looked for on the server's disk every 15 s, only while a window watches.
  Every component added in `index.client.tsx` goes through `withFeed`. Tests: `tests/feed.test.ts`, `tests/entry.test.ts`.
- **One watch per recording per window.** The mic button and the bar both mount `SharedWatch`; they share a lease
  (`client/watch.ts`, `Shared.watches`) and only the holder subscribes. Never render `<Watch>` anywhere else
  (`tests/watch.test.ts`). A new holder resubscribes, and the server pushes the current state on subscribe.
- **`DictationSession.apply` stays safe to repeat** all the same (a resubscribe replays the current state): every state
  change must survive the same event twice. While Send is delivering, further copies are ignored (`delivering`), or
  the text would also land in the box.
- **The live bar moves only with data.** The meter is the mic's real levels (`client/wave.ts`), the fill is parts done
  over parts sent; nothing loops on its own, and the meter freezes when the mic stops. Reduced motion stills the glow and
  the landing. A landing runs on a phase change only (`useLanding` keys on `phase`): an idle view changes often, and an
  effect keyed on the view stopped the fade halfway and left an invisible bar in the one-tap mic's place (12-15). Pieces in `client/bar.tsx`, tested maths in `tests/wave.test.ts`.
- **X only ever cancels a recording** (live or queued; its audio goes after 24 h). Dismissing a failed one, which keeps it in
  Settings, is a "Dismiss" button, never an X; an X on a note only closes the note.
- **Every recording joins a line, this Mac's too** (`queue: true` in `client/mic.tsx`). The bar's line is
  `MergedLine` (`client/merged.ts`): the host's line from its subscription, this computer's from `watchDeviceLine`
  (not when the host is this computer: same line), merged and gated by `Across`, delivered by `Line`. Cancel, Retry,
  Dismiss and Download go to the copy that holds the row. A row names where it runs ("on this Mac", "on dev-box") only
  when the box's rows run on both. `tests/merged.test.ts`; the session's per-id `queue` (the direct path) stays only
  for a host without a line.
- **One mic on screen, always one tap.** When Paseo folds the toolbar mic into a sheet (phones, a narrow panel) and
  doesn't mount it, the bar above the box shows its own mic; it hides again when the toolbar mic is visible
  (`watchToolbarMic` in `client/web.ts`, by MicItem's test id). Not by `layout.compact`: a 600 px panel folds it too.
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
- **No bar control is ever cut off or pushed out, at any width** (phone 360, a ~400 px panel, a chat with pills
  beside the bar, 1440, 2560). **The bar never shares a line with Paseo's pills** ("2 working", "3 waiting"): they sit
  in the same scrolling track row (viewport > scroller > content > row > a `display: contents` wrapper per item), and
  sharing it the bar either ran past the composer or got squeezed until its words were cut mid-word (12-16, #38 and
  again on beta.9, where #38's room maths looked one level too high and never saw the real pills). While the bar, its
  rows, notes or the one-tap mic show, the row wraps and the item takes a line of its own, last, right above the box
  (`ownRow` in `client/rail.ts`, applied and given back by `watchRailWidth`), as wide as the composer (`railRoom`: the
  track's viewport, whatever else is in the track). Idle and empty, the item has no width. X and the actions keep
  their size (`flexShrink: 0`); everything else clips inside its own part and gives way in a set order
  (`barParts`): the Enter hint, then two lines below `NARROW_BAR`, where the menu button ellipsizes, then the words,
  the meter's bars, and the time last. Cancel and Send/Edit never drop. Tests: `tests/rail.test.ts` (0, 2 and 5 pills
  in Paseo's real track shape) and "no bar control is ever cut off" in `tests/placement.test.ts`. Renders put real
  Paseo pills in every scene (`PILLS=0,2,5`: subagents made with the `paseo.parent-agent-id` label, never an
  injected stand-in) and the bar renders' `edgecheck` fails when the bar's box leaves the composer's box.
- **Every edge is drawn inside its box** (`edge()` in `client/edge.ts`: a 1px border, React Native Web boxes are
  border-box). Never a `0 0 0 1px` box-shadow ring: it paints outside the box, and the bar is as wide as Paseo's pill
  track, which scrolls and so clips; the ring lost its left and right pixel at every width (12-16). Soft outer shadows
  (lift, glow) may stay. `tests/edge.test.ts` fails on a ring anywhere in `client/`; the bar renders' `edgecheck`
  fails when the bar's painted edge (border box plus any ring) leaves an ancestor that clips.
- **New workspace: the bar has a line of its own**, last among the setup fields, right above the box, at every width
  (ruling 12-16). Paseo has no slot there, so the item wraps the fields' row and takes a whole line (stacked fields:
  it only moves last), through `ownSetupLine` (`client/web.ts`, logic in `client/setup-line.ts`), only while it shows
  something, and gives Paseo's styles back after. It never sits beside or over the project, host or directory, and
  never shrinks to a form without words. `tests/setup-line.test.ts`, `tests/placement.test.ts`.
- Client code: React Native primitives only; DOM access only in `client/web.ts`.
- `docs/socket.md` is the socket's contract for other plugins (Follow-up). Change it with the code, and bump
  `SOCKET_VERSION` on a breaking change.
- **Dictation caps its CI runners** (`dictation-caps-its-runners`, 2026-12-18). The GitHub account's 20 concurrent
  jobs are shared by every repository of its owner, so verify takes one of two slots (`paseo-dictation-runner-a` for
  the macOS leg, `-b` for both Ubuntu legs; job-level concurrency, `queue: max`) on PRs and pushes alike, and publish
  runs one at a time. A second PR's verify waits for the first one's (about a minute). A new workflow takes a slot or
  is counted in `tests/runner-cap.test.ts`.
- Verify with `npm ci`, `npm run verify`, `npm pack --dry-run`, then renders through `~/paseo-harness/tools/harness-slot`.
  The real-engine test runs only where Paseo and Whisper Turbo are installed; CI skips it.

## Public repo: no real identifiers

This repository and everything built from it are public. Never write the developer's employer, its domains, real
hostnames, colleagues, customers, work emails or absolute home paths in code, tests, docs, screenshots, commits or PR
text. Use `example`, `alice@example.com`, `/home/user`. Never use anyone's real voice in tests or renders: the sample
clips that ship with the model, or generated audio.

## Releases

Betas ship as `X.Y.Z-beta.N`: on npm's `latest` until the first stable, so `npm:paseo-dictation` installs the newest one, then on
`beta`. Tag the exact main commit; `.github/workflows/publish-npm.yml`
publishes with npm trusted publishing. It is self-contained, because the kit is not on npm and `allow-git=none` bans git
dependencies; only the rule for npm's tag is fetched from the kit, by commit. Keep its filename: npm's trusted publisher names it. Stable tags need `release-notes/<version>.md`.
Every release tag needs a successful `verify (macos-latest, 24)` run on its exact commit: the workflow's first step
checks it, because PRs may merge on the Ubuntu legs alone when GitHub cancels queued macOS jobs for lack of runners.
