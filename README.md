# Dictation

Dictate into Paseo with a local model, and never lose a recording.

![Recording: the live text so far, the time, Done and Cancel](docs/media/dictation-recording.png)

Press the mic in the message box (or Cmd+Alt+D, Ctrl+Alt+D on Linux and Windows) and talk. The words show up as you go. Press
**Done** and the text lands in the box a few seconds later. Every few seconds of audio is saved on your host before
it's transcribed, so a busy machine or a crash means "still transcribing", not "lost".

## Install

```sh
paseo plugin install npm:paseo-dictation
```

You need Paseo 0.21 or later, and a local speech model downloaded in Paseo's Settings, under Dictation (Whisper Turbo
if you speak more than English). The plugin uses that model and that setting; it doesn't download a second copy.

## How it works

1. **The mic records in parts.** The app cuts the audio at a pause every 6 to 10 seconds. Each part is kept in the
   browser until your host has it on disk, then queued.
2. **Parts are transcribed while you talk.** One shared engine on your host works through them in order, so when you
   press Done only the last part is left. With Whisper Turbo that took about 1 second on an idle 12-core VM and 6 to 8
   seconds with every core busy. Silent parts are skipped, so Whisper can't make up words for them.
3. **The text goes in at the cursor**, after what you'd already typed.

If something goes wrong, you see it in plain words, with what you can do:

![A failed transcription: the recording is saved, with Retry and Download](docs/media/dictation-failed.png)

- **Retry** transcribes the saved audio again. It goes through the same queue, so it works when the machine is busy.
- **Download** gives you the recording as a `.wav`, whatever happened to the engine.
- Nothing has a timeout. A slow engine shows "Still transcribing, your recording is saved" until it's done. A part
  fails only when the engine errors five times in a row.

## Recent recordings

Settings → Plugins → Dictation lists your recordings with their text, and Retry, Copy text, Download and Delete for
each. A recording is deleted 24 hours after its text went into a message box. Failed, interrupted and unused ones stay
until you delete them.

![Settings: the engine, and recent recordings with Retry, Download and Delete](docs/media/dictation-settings.png)

The keys: Paseo's own dictation keeps Cmd+D (Ctrl+D), so this mic uses Cmd+Alt+D. To give it Cmd+D, unbind Paseo's
"Start/stop dictation" and rebind "Start/stop local dictation" in Settings → Shortcuts. Esc cancels a recording.

## Where it works

- **Paseo's desktop app and the web app:** yes. On a narrow window Paseo moves plugin buttons into the agent settings
  sheet (tap the model name); the live bar still shows above the message box.
- **The phone apps:** not yet. Paseo doesn't give plugins the microphone on iOS or Android, so the mic doesn't show
  there. Your keyboard's own dictation works in every text box meanwhile. When Paseo adds a microphone for plugins,
  the mic shows up on phones with no update needed.

## The engine

- One worker process on your host runs `sherpa-onnx` (the engine that ships with Paseo) with your dictation model, on 4
  threads. It loads when you first press the mic and unloads after 10 minutes without dictation. Whisper Turbo takes
  about 1.1 GB of memory while it's loaded.
- **Always local.** Audio never leaves your host. There's no cloud option.
- **Busy machine?** Give the engine its own CPU share. Set `PASEO_DICTATION_LAUNCH` in the environment Paseo's daemon
  runs with to a command prefix the worker starts under, for example a systemd scope with a high CPU weight:

  ```sh
  PASEO_DICTATION_LAUNCH='["sudo","-n","systemd-run","--scope","--quiet","-p","CPUWeight=5000","--uid=paseo","--gid=paseo","--"]'
  ```

  This needs a sudoers rule for that one command. Without it the engine runs at normal priority.

## For agents

- `dictation_list`: recent recordings, their state and text.
- `dictation_retry`: transcribe a saved recording again.
- `dictation_export_audio`: save a recording as a `.wav` and return its path.
- `dictation_delete`: delete a recording and its audio.
- `dictation_status`: the engine's model, memory, queue and any problem.

## For other plugins

Other plugins on the same host can dictate through this engine over a local socket, so there's one model in memory.
See [docs/socket.md](docs/socket.md).

## Other plugins

- [Follow-up](https://github.com/tomgrin10/paseo-follow-up): every agent, one inbox.
- [Attach Secrets](https://github.com/tomgrin10/paseo-attach-secrets): give an agent a key without pasting it.
- [Transcript Search](https://github.com/tomgrin10/paseo-transcript-search): find what was said in any past session.
- [Defer](https://github.com/tomgrin10/paseo-defer): send a message later.
- [Vitals](https://github.com/tomgrin10/paseo-vitals): host meters and per-agent memory.
