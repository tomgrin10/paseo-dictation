Dictation adds a mic to Paseo's message box that transcribes with a local model and never loses a recording.

Press the mic, or Cmd+Alt+D (Ctrl+Alt+D), and talk. The words appear as you go; press Send to send it, or the pencil to put it in the message box and edit it first. The audio is cut into short parts at pauses, and each part is saved on your host before it's transcribed, so when you stop only the last few seconds are left to do.

## Never lose a recording

- Each part is kept in the app until your host has it on disk, then queued. Nothing has a timeout: a busy machine shows "Still transcribing, your recording is saved".
- If transcription fails, Retry runs the saved audio through the queue again, and Download gives you the `.wav`.
- Settings → Plugins → Dictation lists recent recordings with Retry, Copy text, Download and Delete. A recording is deleted 24 hours after its text was used; anything else stays until you delete it.

## Local only

One shared engine on your host runs the speech model Paseo already downloaded (Paseo's Settings → Dictation), on 4 threads. It loads on first use and unloads after 10 idle minutes. Audio never leaves your host.

## Agent tools

`dictation_list`, `dictation_retry`, `dictation_export_audio`, `dictation_delete` and `dictation_status` do what the Settings page does.

## Requirements

Paseo 0.21 or newer with a local dictation model downloaded. The mic works in the desktop and web apps; Paseo's phone apps don't give plugins the microphone yet.
