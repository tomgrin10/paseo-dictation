# The engine socket

Other plugins on the same host can dictate through this plugin's engine, so there's one speech model in memory and every
recording gets the same never-lose-audio handling. Follow-up's text boxes are the first intended user.

- Path: `<PASEO_HOME>/dictation/engine.sock` (a unix socket, mode `0600`: only the user Paseo runs as can connect).
- One engine per Paseo home. If the socket already answers, a second engine leaves it alone.
- Local only. Nothing here opens a network port, and audio never leaves the host.

## Protocol

One JSON object per line, both ways. Requests carry an `id` you pick; the reply carries the same `id`:

```
→ {"id":1,"op":"hello"}
← {"id":1,"ok":true,"result":{"version":3}}
→ {"id":2,"op":"nope"}
← {"id":2,"ok":false,"error":"Unknown op \"nope\""}
```

Audio is 16 kHz mono 16-bit little-endian PCM, base64-encoded. Send it in parts of about 6–10 seconds, cut at a pause
when you can (`shared/audio.ts` has `ChunkCutter`, which does exactly that). Each part is written to disk before it's
queued, so a part the socket acknowledged is never lost.

| op | fields | result |
| --- | --- | --- |
| `hello` | | `{version}`: 3 today. Check it before you show a mic. |
| `start` | `source` (your plugin's name, shown in Settings), `recording` (optional: your own id, 6–64 letters, digits, `-` or `_`, so you can keep each part before the engine answers; starting the same id again is harmless), `stampedAt` (optional: your own clock in ms at start, returned on the line item so you can order several engines' lines as one) | the recording, with its `id` |
| `warm` | | `{ok, problem}`. Loads the model now; call it when the mic is pressed so the first part doesn't wait for it. |
| `chunk` | `recording`, `seq` (0, 1, 2…), `pcm` | `{seq}` once it's on disk. Sending a `seq` twice is harmless. |
| `finish` | `recording`, `total` (how many parts), `intent` (`send` or `edit`, optional), `target` (where the text goes, optional: `agent:<hostId>:<agentId>` or `composer:<id>`) | the recording. It joins the line (below). |
| `cancel` | `recording` | the recording (audio kept 24 h) |
| `retry` | `recording` | the recording, queued again from its saved audio |
| `inserted` | `recording` | the recording. Call it once the text is in your text box: the 24 h deletion clock starts here. |
| `get` | `recording` | the recording, or `null` |
| `list` | | every saved recording, newest first |
| `wav` | `recording` | `{wav}`: the whole recording as a base64 `.wav` |
| `status` | | the engine: state, model, memory, queue, problem |
| `watch` | `recording`, or `null` for all | `{watching}`, then event lines until you disconnect |
| `queue` | | the line (below), oldest first |
| `watchQueue` | | the line now, then a `{"queue":[…]}` line on every change until you disconnect |
| `claim` | `recording` | `{ok, reason?}`: may this connection deliver it now? `reason` is `not-ready`, `earlier-first`, `claimed` or `gone`. |
| `fallback` | `recording`, `reason` (`attachments` or `send-failed`) | the recording: a Send became an Edit, and why |
| `park` | `recording` | the recording, out of the line without being delivered (its box is gone, or × on its row); it stays in Settings |

An event line has no `id`:

```
← {"event":{"id":"7f3c…","state":"transcribing","text":"first part of the text","pending":1}}
```

`state` is `recording`, `transcribing`, `done`, `failed` or `cancelled`. `text` is everything transcribed so far, in
order, so it's the live text while recording and the final text when `state` is `done`.

Version 2 added `recording` on `start` and the `warm` op. A caller that needs them checks `hello` first and shows no mic
on an older engine.

Version 3 added the recording queue: `intent` and `target` on `finish`, and `queue`, `watchQueue`, `claim`,
`fallback` and `park`. Later, still version 3: an optional `stampedAt` on `start`, returned on line items.

## The recording queue

A new recording never waits for earlier ones. Each stopped recording joins the line: saved first, transcribed in line
order (every part of an earlier recording before any part of a later one), and delivered in line order per target. An
item in the line:

```
{"id":"fu-abc123","state":"waiting","seconds":12,"parts":2,"pending":2,"text":"","intent":"send",
 "target":"agent:dev-box:a1","position":2,"deliverable":false,"source":"follow-up","createdAt":1765800000000,
 "stampedAt":1765799999870}
```

- `state`: `uploading` (stopped, parts still arriving), `waiting` (behind another recording), `transcribing`, `failed`,
  `ready` (the text is final). The live recording isn't in the line until it's stopped.
- `createdAt` is the engine's clock; `stampedAt` (only when `start` had one) is yours. Order by `position` within one
  engine.
- `parts` and `pending` are real counts: progress is `(parts - pending) / parts`.
- `deliverable`: ready, unclaimed, and nothing earlier in line goes to the same `target`. A `failed` item holds its
  target's later items until it's retried, delivered or parked, so text never arrives out of order.
- Delivering: `claim`, and only on `ok` put the text in (or send it), then `inserted`. A claim belongs to your
  connection: it ends when you disconnect, or 30 seconds after the last `claim` (claim again to renew), so a window that
  went away never blocks the line. A second window gets `claimed` and leaves the item alone.
- An item leaves the line on `inserted`, `park` or `cancel`; the recording itself stays in Settings until its usual
  deletion.

A recording comes back as the engine keeps it: `id`, `state`, `text`, `source`, `createdAt`, `error` when it failed, and
`chunks` (each with its `seq` and `state`; a part still waiting is `pending`).

## Rules the engine keeps

- No timeouts. A slow engine means `transcribing`, never `failed`. A part fails only after the engine itself errors five
  times in a row (with backoff), and `retry` starts it over.
- Recordings are deleted 24 hours after `inserted`, or 24 hours after `cancel`. Anything else stays until someone deletes
  it in Settings (or with the `dictation_delete` agent tool).
