<img src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/assets/icon.png" width="80" height="80" alt="Dictation icon">

# Dictation

[![npm version](https://img.shields.io/npm/v/paseo-dictation?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/paseo-dictation)
[![npm downloads](https://img.shields.io/npm/dm/paseo-dictation?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/paseo-dictation)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.21.0-8A63D2?style=for-the-badge)](https://paseo.sh)
[![License](https://img.shields.io/github/license/tomgrin10/paseo-dictation?style=for-the-badge&color=2563eb)](LICENSE)

**Dictate into Paseo with a local model, and never lose a recording.**

Press the mic, talk, and the words show up as you go. Every few seconds of audio is saved before it's transcribed, so when a transcription fails, the recording is still there to try again.

<p>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-recording-light.png">
  <img alt="Recording: the live text so far, the time, Cancel, the pencil and Send" src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-recording.png">
</picture>
</p>

<sub>The chats and recordings in the pictures are made up. In the moving picture, the wait for the first words runs at double speed.</sub>

## Install

```sh
paseo plugin install npm:paseo-dictation
```

You need Paseo 0.21 or later. The plugin starts with the local speech model you downloaded in Paseo's Settings,
under Dictation, so there's no second copy. Or pick another in Settings → Plugins → Dictation (see
[Models and languages](#models-and-languages)).

## Dictate a message

Press the mic in the message box (or Cmd+Alt+D, Ctrl+Alt+D on Linux and Windows) and talk. The words show up as you go.
When you're done, like Paseo's own dictation:

- **Send** (or Enter) sends the message as soon as the last words are transcribed, after anything you'd already typed.
- **The pencil** (or Cmd+Alt+D again) puts the text in the message box instead, so you can edit it before you send.

<p>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-talk-light.gif">
  <img alt="Talking into the message box: the words show up while talking, then Send sends them" src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-talk.gif">
</picture>
</p>

Prefer to edit first? In Settings → Plugins → Dictation, make the pencil the main button, and choose what Enter does
while you dictate.

Every few seconds of audio is saved on your host before it's transcribed, so a busy machine or a crash means "still
transcribing", not "lost". If a send fails, the text goes in the message box instead. If the box has attachments,
Send adds the text to the box with them and you press Enter: a plugin can't send attachments yet.

## Transcribe on your Mac

When your agents run on another host (a dev box or a VM), install Dictation in your Mac's Paseo too: in the desktop
app, pick your Mac's own host and run the same install there. Then dictation is transcribed on your Mac, with the
speech model your Mac's Paseo downloaded, and the bar says "on this Mac". The audio goes from the app to your Mac's own
Paseo; it never goes over the network to the other host.

"Transcribe on" decides where it runs. The choices name the workspace's host by its Paseo label, for example
`dev-box`:

- **Auto** (the default): on your Mac when its Paseo has Dictation and a speech model ready, otherwise on dev-box.
- **This Mac**: on your Mac. When it can't, the bar says why in plain words and dev-box does it.
- **dev-box**: always on the workspace's host.

Change it in Settings → Dictation, in the desktop app, or ask an agent (`dictation_transcribe_on`). On a phone or in a
browser there's no Mac to use, so dictation runs on dev-box whatever you chose, the row isn't shown, and nothing
mentions your Mac.

If your Mac's copy goes away mid-recording (a reload, sleep, an uninstall), the rest of the recording finishes on the
host with every part, so nothing is lost. Settings → Dictation lists the recordings from both places, and Retry,
Download and Delete go to whichever one holds the recording.

## How it works

1. **The mic records in parts.** The app cuts the audio at a pause every 6 to 10 seconds. Each part is kept in the
   browser until your host has it on disk, then queued.
2. **Parts are transcribed while you talk.** One shared engine on your host works through them in order, so when you
   stop only the last part is left. With Whisper Turbo that took about 1 second on an idle 12-core VM and 6 to 8
   seconds with every core busy. Silent parts are skipped, so Whisper can't make up words for them.
3. **The text goes in at the cursor**, after what you'd already typed.

If something goes wrong, you see it in plain words, with what you can do:

<p>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-failed-light.png">
  <img alt="A failed transcription: the recording is saved, with Retry and Download" src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-failed.png">
</picture>
</p>

- **Retry** transcribes the saved audio again. It goes through the same queue, so it works when the machine is busy.
- **Download** gives you the recording as a `.wav`, whatever happened to the engine.
- Nothing has a timeout. A slow engine shows "Still transcribing, your recording is saved" until it's done. A part
  fails only when the engine errors five times in a row.

## Recent recordings

Settings → Plugins → Dictation lists your recordings with their text, and Retry, Copy text, Download and Delete for
each. A recording is deleted 24 hours after its text went into a message box. Failed, interrupted and unused ones stay
until you delete them.

<p>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-settings-light.png">
  <img alt="Recent recordings in Settings: one that couldn't be transcribed with Retry and Download, and one with its text" src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-settings.png">
</picture>
</p>

The keys: Paseo's own dictation keeps Cmd+D (Ctrl+D), so this mic uses Cmd+Alt+D. To give it Cmd+D, unbind Paseo's
"Start/stop dictation" and rebind "Start/stop local dictation" in Settings → Shortcuts. Enter sends while you record, Esc
cancels.

## Models and languages

Settings → Plugins → Dictation lists the models the plugin can run, with their size, the languages each one handles,
and whether it's downloaded. The ones you can use now come first; the
rest are under More models, which stays open or closed the way you left it.

<p>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-models-light.png">
  <img alt="The models in Settings, each with its languages and size" src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/docs/media/dictation-models.png">
</picture>
</p>

- **Pick a model.** Your pick overrides Paseo's dictation setting for this plugin; until you pick one, it uses Paseo's.
  A model Paseo already downloaded is used where it is. Any other model downloads into the plugin's own folder. You see
  the size before it starts, the download shows its progress, and it picks up where it stopped if it's interrupted.
  Delete removes the files again.
- **Pick a language.** Each model offers its own choices. Whisper either listens for one language you name (Hebrew,
  English, ...) or detects the language by itself. It can't be told "Hebrew or English": with two languages, it
  detects. Naming the language matters: when Whisper detects on its own, it can drop or translate one language when
  you mix two. A model that doesn't understand your language says so (Parakeet v2 is English only).
- **Only what's been checked.** A choice of two languages at once (like Hebrew + English) shows only for a model that
  passed a mixed-language check: English words kept inside a Hebrew sentence, and a whole English sentence after a
  Hebrew one. No local model passes it yet (on our check they lost nearly all English terms inside Hebrew sentences),
  so none offers it. For Hebrew, pick Hebrew, or the Hebrew (ivrit.ai) model, which is more accurate on Hebrew.
- **From the live bar.** While you dictate, the bar shows the model and language in use (on a phone, the language).
  Tap it to switch either one for what you say next.
- **One model in memory.** When you switch, whatever's already being transcribed finishes on the old model, the old one
  unloads, then the new one loads. Nothing you recorded is lost.

Downloading a model fetches its files once. With a local model your voice never leaves your machines.

## Where it works

- **Paseo's desktop app and the web app:** yes. On a narrow window Paseo moves plugin buttons into the agent settings
  sheet (tap the model name); the live bar still shows above the message box. On the New workspace screen it shows
  with the project and branch fields, right above the message box. In a new agent tab that hasn't started yet, the mic
  button itself shows the state: a stop square while you talk, a spinner while it transcribes, a warning to retry.
- **The phone apps:** through Paseo's own mic. Paseo doesn't give plugins the microphone on iOS or Android yet, so
  this plugin's mic doesn't show there. Turn on **Use for Paseo's dictation** (below) and Paseo's own dictation, on
  Android and iOS too, transcribes with this engine, and every recording is saved here. When Paseo adds a microphone
  for plugins, this mic shows up on phones with no update needed.

## Use for Paseo's dictation

Settings → Plugins → Dictation → **Use for Paseo's dictation**. It's off by default.

When it's on, Paseo's own dictation (the mic in Paseo, Cmd+D, and the Android and iOS apps) sends its audio to this
plugin on your host instead of transcribing it itself. You keep Paseo's dictation screen, with its edit and send
buttons. The text comes from this engine and model, and each recording shows up under Recent recordings with Retry,
Copy text and Download.

- **How:** the plugin listens on `127.0.0.1:6790` (only programs on your host can reach it) and points Paseo's
  dictation setting there, using an OpenAI-style address with a random key. Audio never leaves your host. If another
  program has the port, set `PASEO_DICTATION_PORT` in the environment Paseo's daemon runs with.
- **Turning it off** puts Paseo's dictation back to what it was. So does stopping or disabling the plugin, or the engine
  failing to start: Paseo's dictation never points at something that can't answer. The switch stays on, so it comes
  back when the plugin starts again.
- **What's different from this plugin's own mic:** Paseo shows the words in steps of about 15 seconds instead of as you
  talk. On a very busy machine Paseo may give up waiting. The text is still saved under Recent recordings.
- It can't be turned on while Paseo's dictation uses a service with a saved API key, because the plugin couldn't put
  that key back. Switch Paseo's dictation to a local model first.

## The engine

- One worker process on your host runs `sherpa-onnx` (the engine that ships with Paseo) with the model you picked, on 4
  threads. It loads when you first press the mic and unloads after 10 minutes without dictation. Whisper Turbo takes
  about 1.1 GB of memory while it's loaded.
- **Local by default.** Audio never leaves your host unless you turn on the cloud engine (below).
- **Busy machine?** Give the engine its own CPU share. Set `PASEO_DICTATION_LAUNCH` in the environment Paseo's daemon
  runs with to a command prefix the worker starts under, for example a systemd scope with a high CPU weight:

  ```sh
  PASEO_DICTATION_LAUNCH='["sudo","-n","systemd-run","--scope","--quiet","-p","CPUWeight=5000","--uid=paseo","--gid=paseo","--"]'
  ```

  This needs a sudoers rule for that one command. Without it the engine runs at normal priority.

### The cloud engine (optional)

When the plugin has a cloud speech provider, Settings → Plugins → Dictation → Engine shows **Cloud engine** with a key
field. Save your key there and dictation streams to the provider while you talk: the words show up live and the text
is ready as soon as you stop. Every recording is still saved on your host first, so nothing is lost.

- **Fallback:** if the provider refuses, drops or doesn't answer, the local model transcribes the saved audio. When it
  drops mid-recording, its words up to the drop stay and the local model transcribes the rest, in order; the bar says
  where it dropped. **Retry** sends a saved recording through the cloud engine again.
- **The key** is saved on your host (readable only by Paseo's user) and is never shown again, sent to the app or
  logged. Saving it checks it with a call that sends a moment of silence (no speech) and shows "Key works." or the provider's answer. A key the
  provider refuses isn't saved. **Remove key** goes back to local only.
- **Words it should know:** names and jargon you list are sent as context with your audio. Nothing else is: no
  workspace, file or chat content.
- **Monthly cap** (off by default): set an amount and Settings shows this month's estimated spend against it. At the
  cap the local model transcribes and the bar says why.
- **Paseo's own dictation** ("Use for Paseo's dictation", the phone apps too) uses the cloud engine as well.
- **What it costs:** with a key saved, Settings → Plugins → Dictation shows **Cloud cost**: the total so far, a small
  chart per day, week or month (it remembers your pick), and the price per hour it was worked out with. Unless the
  provider reports the cost itself, it's an estimate (billed time × price), and you can change the price there. With a
  monthly cap on, it shows what's spent of it. The plugin keeps only times and amounts for this, never words or audio.
- **Soniox** (real-time `stt-rt-v6`, about $0.12 per hour of audio; Hebrew and English hinted, the language of each
  word tagged so mixed text reads the right way). It shows once its key is saved (`dictation_settings` from a key
  file); saving the key makes it the default, and the bar's menu reads "Auto, now Soniox". Picking the local engine
  by name in that menu (or under **Engine** in Settings) switches back, and it stays that way until you pick Auto. Soniox's terms (read 2026-12-16): no audio or
  transcripts kept for real-time, never used for training; only usage metadata (model, duration) is logged. The socket
  opens when you press the mic and closes right after the final words, so idle time isn't billed.

## For agents

- `dictation_list`: recent recordings, their state and text.
- `dictation_retry`: transcribe a saved recording again.
- `dictation_send`: send a recording's text to an agent.
- `dictation_export_audio`: save a recording as a `.wav` and return its path.
- `dictation_delete`: delete a recording and its audio.
- `dictation_dismiss`: take a recording out of the queue without sending it (it stays in Settings).
- `dictation_status`: the engine's model, memory and any problem, and the recording queue in order.
- `dictation_models`: the models with their size, languages and download state. To download one, it shows the size
  first and starts only when called again to confirm.
- `dictation_settings`: change the model, the language, the main button (Send or the pencil) and what Enter does.
  It can also save the cloud engine's key from a key file (`cloudProvider` + `cloudKeyFile`; never shown back) or
  remove it (`cloudKeyClear`), set the words it should know (`cloudTerms`) and the monthly cap (`cloudCapUsd`).
- `dictation_usage`: what the cloud engine has cost per day, week or month, the total and the price it used; it can
  also set the period and the price per hour. Only when a cloud provider is set up.
- `dictation_model_delete`: delete a model the plugin downloaded, after a confirm step. The model in use stays until
  another is picked.
- `dictation_transcribe_on`: show or change where dictation is transcribed (auto, this-device or host).
- `dictation_use_for_paseo`: turn "Use for Paseo's dictation" on or off. It shows what would change first and does it
  when called again with the plan's id. Every change is logged.

## For other plugins

Other plugins on the same host can dictate through this engine over a local socket, so there's one model in memory.
See [docs/socket.md](docs/socket.md).

<!-- other-plugins:start (generated from paseo-plugin-kit's other-plugins/plugins.mjs; refresh with `npm run readme:other-plugins`) -->

<!-- prettier-ignore-start -->

## Other plugins

| | Plugin | What it does |
| --- | --- | --- |
| <a href="https://paseo.sh/plugins/tomgrin10/attach-secrets"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-attach-secrets/main/assets/icon.png" width="32" height="32" alt=""></a> | [Attach Secrets](https://paseo.sh/plugins/tomgrin10/attach-secrets) | Give an agent a key or password without pasting it into the chat. |
| <a href="https://paseo.sh/plugins/tomgrin10/edit-messages"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-edit-messages/main/assets/icon.png" width="32" height="32" alt=""></a> | [Changed my mind](https://paseo.sh/plugins/tomgrin10/edit-messages) | Edit and delete messages you already sent; the agent gets a short correction. |
| <a href="https://paseo.sh/plugins/tomgrin10/defer"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-defer/main/assets/icon.png" width="32" height="32" alt=""></a> | [Defer](https://paseo.sh/plugins/tomgrin10/defer) | Send a message to an agent later: after a delay, at a set time, or when your usage resets. |
| <a href="https://paseo.sh/plugins/tomgrin10/follow-up"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/assets/icon.png" width="32" height="32" alt=""></a> | [Follow-up](https://paseo.sh/plugins/tomgrin10/follow-up) | Every agent, one inbox: what all your agents need from you, ranked. |
| <a href="https://paseo.sh/plugins/tomgrin10/switcher"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-switcher/main/assets/icon.png" width="32" height="32" alt=""></a> | [Navigator](https://paseo.sh/plugins/tomgrin10/switcher) | Back and forward through the workspaces, sessions and pages you visited. |
| <a href="https://paseo.sh/plugins/tomgrin10/voice"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-by-voice/main/assets/icon.png" width="32" height="32" alt=""></a> | [Paseo by voice](https://paseo.sh/plugins/tomgrin10/voice) | Talk with one of your agents in the ChatGPT or Claude app, when your hands are busy. |
| <a href="https://paseo.sh/plugins/tomgrin10/slack"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-slack/main/assets/icon.png" width="32" height="32" alt=""></a> | [Paseo for Slack](https://paseo.sh/plugins/tomgrin10/slack) | Write to your agents from Slack, and get their answers in the thread. |
| <a href="https://paseo.sh/plugins/tomgrin10/send-to-paseo"><img src="https://raw.githubusercontent.com/tomgrin10/send-to-paseo/main/plugin/assets/icon.png" width="32" height="32" alt=""></a> | [Send to Paseo](https://paseo.sh/plugins/tomgrin10/send-to-paseo) | Start an agent on the GitHub or Graphite pull request you're looking at. |
| <a href="https://paseo.sh/plugins/tomgrin10/smart-session"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-smart-session/main/assets/icon.png" width="32" height="32" alt=""></a> | [Smart Session](https://paseo.sh/plugins/tomgrin10/smart-session) | See when your plan runs out, and let agents compact themselves at a safe point. |
| <a href="https://paseo.sh/plugins/tomgrin10/transcript-search"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-transcript-search/main/assets/icon.png" width="32" height="32" alt=""></a> | [Transcript Search](https://paseo.sh/plugins/tomgrin10/transcript-search) | Find what was said in any past session, on every connected host. |
| <a href="https://paseo.sh/plugins/tomgrin10/transfer"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-transfer/main/assets/icon.png" width="32" height="32" alt=""></a> | [Transfer](https://paseo.sh/plugins/tomgrin10/transfer) | Copy or move a workspace to another host, with its history and conversations. |
| <a href="https://paseo.sh/plugins/tomgrin10/vitals"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-vitals/main/assets/icon.png" width="32" height="32" alt=""></a> | [Vitals](https://paseo.sh/plugins/tomgrin10/vitals) | CPU, RAM and disk meters, and how much memory each agent uses. |

<!-- prettier-ignore-end -->

<!-- other-plugins:end -->

## License

[MIT](LICENSE) © 2026 Tom Gringauz.

### Credits

The Hebrew (ivrit.ai) model is
[zipformer2-66m-streaming-he](https://huggingface.co/ivrit-ai/zipformer2-66m-streaming-he) by Yakov Kolani and
[ivrit.ai](https://www.ivrit.ai), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The plugin
downloads it unchanged from ivrit.ai's page when you pick it. See [NOTICE](NOTICE).
