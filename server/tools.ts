// Agent tools: everything a person can do with recordings in Settings, an agent can do too.
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { transcribeOn, type RecordingSummary } from "../shared/contracts.ts";
import type { DictationService } from "./service.ts";

const STATE_WORDS: Record<RecordingSummary["state"], string> = {
  recording: "recording",
  transcribing: "still transcribing",
  done: "transcribed",
  failed: "couldn't be transcribed (audio saved)",
  cancelled: "cancelled (audio kept 24 h)",
};

const TRANSCRIBE_ON_WORDS = {
  auto: "auto (the user's own computer when it can, otherwise this host)",
  "this-device": "the user's own computer (this host when it can't)",
  host: "this host",
} as const;

export function describeRecording(rec: RecordingSummary): string {
  const when = new Date(rec.createdAt).toISOString().replace("T", " ").slice(0, 16);
  const used = rec.insertedAt ? ", text used" : "";
  const text = rec.text ? `: "${rec.text.length > 160 ? `${rec.text.slice(0, 159)}…` : rec.text}"` : "";
  const error = rec.state === "failed" && rec.error ? ` (${rec.error})` : "";
  return `- ${rec.id} · ${when} UTC · ${rec.seconds}s · ${STATE_WORDS[rec.state]}${used}${error}${text}`;
}

export function dictationTools(service: DictationService) {
  const id = z.string().min(6).max(64).describe("The recording's id, as dictation_list shows it");
  return [
    defineAgentTool({
      name: "dictation_list",
      title: "List dictation recordings",
      description: "Lists the user's recent dictation recordings on this host: id, time, length, state and text. Failed recordings keep their audio and can be retried.",
      input: z.object({}),
      async execute() {
        const recordings = service.list();
        if (!recordings.length) return { text: "No dictation recordings are saved.", structuredContent: { recordings } };
        return { text: recordings.slice(0, 30).map(describeRecording).join("\n"), structuredContent: { recordings } };
      },
    }),
    defineAgentTool({
      name: "dictation_retry",
      title: "Retry a dictation recording",
      description: "Transcribes a saved recording again from its audio, as the Retry button does. Use it for a recording that failed or was interrupted.",
      input: z.object({ id }),
      async execute({ id: recording }) {
        const rec = await service.core.retry(recording);
        return { text: `Queued ${rec.id} again (${rec.chunks.length} part(s)). dictation_list shows its text when it's done.`, structuredContent: { id: rec.id, state: rec.state } };
      },
    }),
    defineAgentTool({
      name: "dictation_send",
      title: "Send a recording's text to an agent",
      description: "Sends a transcribed recording's text to an agent as a message, as Send on the dictation bar does. Only when the user asks: a sent message can't be taken back.",
      input: z.object({ id, agentId: z.string().min(1).describe("The agent to send the text to") }),
      async execute({ id: recording, agentId }, { paseo }) {
        const rec = service.require(recording);
        if (rec.state !== "done" || !rec.text.trim()) throw new Error(`${rec.id} has no text to send yet (${STATE_WORDS[rec.state]}).`);
        await paseo.agents.ref(agentId).send(rec.text.trim());
        await service.core.markInserted(rec.id);
        return { text: `Sent ${rec.id}'s text to ${agentId}.`, structuredContent: { id: rec.id, agentId, sent: true } };
      },
    }),
    defineAgentTool({
      name: "dictation_export_audio",
      title: "Save a recording as a .wav file",
      description: "Writes a saved recording's audio to a .wav file on this host and returns its path, as the Download button does.",
      input: z.object({ id }),
      async execute({ id: recording }) {
        const path = await service.exportWav(recording);
        return { text: `Saved to ${path}`, structuredContent: { path } };
      },
    }),
    defineAgentTool({
      name: "dictation_delete",
      title: "Delete a dictation recording",
      description: "Deletes a saved recording and its audio, as Delete in Settings does. Only when the user asks: a deleted recording can't be recovered.",
      input: z.object({ id }),
      async execute({ id: recording }) {
        service.require(recording);
        await service.core.remove(recording);
        return { text: `Deleted ${recording} and its audio.`, structuredContent: { id: recording, deleted: true } };
      },
    }),
    defineAgentTool({
      name: "dictation_transcribe_on",
      title: "Where dictation is transcribed",
      description: "Shows or changes where dictation from this host's message boxes is transcribed, as the Transcribe on setting does. auto: on the user's own computer when its Paseo has Dictation and a speech model, otherwise on this host. this-device: the user's own computer, falling back to this host when it can't. host: always this host. Change it only when the user asks.",
      input: z.object({ set: transcribeOn.optional().describe("The new value; leave it out to read the current one") }),
      async execute({ set }) {
        const value = set ? await service.setTranscribeOn(set) : await service.transcribeOn();
        return { text: `Transcribe on: ${TRANSCRIBE_ON_WORDS[value]}${set ? " (saved)" : ""}.`, structuredContent: { transcribeOn: value } };
      },
    }),
    defineAgentTool({
      name: "dictation_dismiss",
      title: "Take a recording out of the dictation queue",
      description: "Takes a recording out of the queue without sending or inserting its text, as × on its queue row does. The recording and its text stay in Settings → Dictation.",
      input: z.object({ id }),
      async execute({ id: recording }) {
        service.require(recording);
        await service.core.park(recording);
        return { text: `Took ${recording} out of the queue; it stays in Settings.`, structuredContent: { id: recording, dismissed: true } };
      },
    }),
    defineAgentTool({
      name: "dictation_status",
      title: "Dictation engine status",
      description: "Shows the local speech engine's state: the model, whether it's loaded, its memory, the queue and any problem.",
      input: z.object({}),
      async execute() {
        const status = await service.status();
        const memory = status.rssBytes ? `, ${Math.round(status.rssBytes / 1_048_576)} MB` : "";
        const lines = [
          `Engine: ${status.state}${status.model ? ` (${status.model})` : ""}${memory}`,
          `Waiting parts: ${status.queued}`,
          status.line.length ? `Queue (oldest first):` : `Queue: empty`,
          ...status.line.map((item) => `  ${item.position}. ${item.id} ${item.state}${item.parts ? `, ${item.parts - item.pending}/${item.parts} parts` : ""}, ${item.seconds}s`
            + `${item.intent ? `, ${item.intent}` : ""}${item.target ? ` to ${item.target}` : ""}${item.fallback ? ` (fell back to edit: ${item.fallback})` : ""}${item.error ? ` — ${item.error}` : ""}`),
          ...(status.problem ? [`Problem: ${status.problem}`] : []),
        ];
        return { text: lines.join("\n"), structuredContent: status };
      },
    }),
  ];
}
