// Agent tools: everything a person can do with recordings in Settings, an agent can do too.
import { defineAgentTool } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { PersonSends } from "../shared/by-person.ts";
import { barAction, transcribeOn, type DictationSettings, type RecordingSummary } from "../shared/contracts.ts";
import { readKeyFile } from "./cloud-keys.ts";
import { languagesLabel } from "./dictation-core/catalog.ts";
import { megabytes, type DictationService, type UsageView } from "./service.ts";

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

const ACTION_WORDS = { send: "Send", edit: "the pencil (edit first)" } as const;

/** The settings and model list as short plain lines for agents. */
export function describeSettings(settings: DictationSettings): string {
  const e = settings.effective;
  const lines = [
    settings.model
      ? `Engine: ${e.label ?? "none"} (this plugin's choice)`
      : `Engine: Auto, now ${e.label ?? "none"}${e.from === "paseo" ? " (Paseo's dictation setting)" : e.label ? " (the first downloaded)" : ""}`,
    `Languages: ${languagesWords(settings)}`,
    ...(e.mismatch ? [`Note: ${e.mismatch}`] : []),
    ...(e.helper ? [`With: ${e.helper} (re-decodes the parts that aren't Latin script)`] : []),
    ...(e.needs ? [`Needs: ${e.needs.label} (${megabytes(e.needs.bytes)}) for ${e.languageLabel ?? "this language"}; until it's downloaded the model detects on its own. Plan it with dictation_models download "${e.needs.id}".`] : []),
    ...(e.problem ? [`Problem: ${e.problem}`] : []),
    ...(settings.cloud ? [`Cloud engine: ${cloudWords(settings.cloud)}`] : []),
    ...(settings.cloud?.check ? [`Key check: ${settings.cloud.check.message}`] : []),
    ...(settings.cloud?.terms.length ? [`Cloud terms: ${settings.cloud.terms.join(", ")}`] : []),
    ...(settings.cloud?.cap ? [`Monthly cap: $${settings.cloud.cap.spentUsd.toFixed(2)} of $${settings.cloud.cap.usd.toFixed(2)} spent this month; at the cap the local model transcribes`] : []),
    `Main button: ${ACTION_WORDS[settings.mainAction]}; Enter while recording: ${ACTION_WORDS[settings.enterKey]}`,
    "Models (id · name · size · files · languages):",
    ...settings.models.map((model) => {
      const files = model.download ? `${model.download.state} ${Math.floor((model.download.received / Math.max(1, model.download.total)) * 100)}%${model.download.error ? ` (${model.download.error})` : ""}` : model.files === "none" ? "not downloaded" : model.files === "paseo" ? "downloaded (Paseo's)" : "downloaded";
      const languages = model.handles.length > 6 ? `${model.handles.length} languages` : model.handles.join(", ");
      return `  - ${model.id} · ${model.label} · ${megabytes(model.bytes)} · ${files} · ${languages}${model.handlesChoice ? "" : " · doesn't handle the chosen language"}; choices: ${model.choices.map((choice) => choice.id).join(", ")}`;
    }),
  ];
  return lines.join("\n");
}

/** The one languages list in a few words, as Settings says it. */
function languagesWords(settings: DictationSettings): string {
  const list = settings.languages;
  if (list === null) return `Paseo's language setting (now ${settings.effective.languageLabel ?? "Detect"})`;
  if (!list.length) return "none listed; detects any language";
  const names = `${languagesLabel(list)} (${list.join(", ")})`;
  return list.length === 1 ? `${names}; always ${languagesLabel(list)}` : `${names}; detects which of them you speak, never another language`;
}

/** The cloud engine in a few words; never the key. */
function cloudWords(cloud: NonNullable<DictationSettings["cloud"]>): string {
  const chosen = cloud.providers.find((provider) => provider.id === cloud.provider);
  if (chosen && cloud.hasKey) {
    const use = cloud.engine === "local" ? "not in use: the local model is picked (engine local)"
      : cloud.engine === "cloud" ? "in use: picked (engine cloud)"
      : "in use: the default (a saved key makes it the default; model \"auto\" goes back to it after a local pick)";
    return `${chosen.label} (key saved, not shown); ${use}; the local model takes over when it doesn't answer`;
  }
  return `none (providers: ${cloud.providers.map((provider) => provider.id).join(", ")}; set one with cloudProvider and cloudKeyFile)`;
}

const PLAN_MS = 10 * 60_000;

export function dictationTools(service: DictationService, now: () => number = Date.now) {
  const personSends = new PersonSends();
  // Built from the registered cloud providers: with none, the cloud fields and words aren't offered at all.
  const cloud = service.providers.length > 0;
  const withCloud = z.object({
    model: z.string().max(100).nullable().optional(),
    language: z.string().max(40).nullable().optional().describe("Older form of languages: a code is a list of that one, \"auto\" is Detect (keeps a list of two or more), null is Paseo's language setting. Prefer languages; both given must agree"),
    languages: z.array(z.string().max(40)).max(20).nullable().optional().describe("The languages the user speaks, one list (codes like \"pt\" or names like \"Portuguese\"), in their order: [] detects any language, one is always that language, two or more detect which of them is spoken and never pick another (the cloud engine gets them as strict hints). null follows Paseo's language setting"),
    mainAction: barAction.optional(),
    enterKey: barAction.optional(),
    moreModels: z.boolean().optional(),
    cloudProvider: z.string().max(40).optional().describe("The cloud engine's provider id, with cloudKeyFile or cloudKeyClear"),
    cloudKeyFile: z.string().max(1000).optional().describe("Path to a file holding the provider's API key. The key is saved 0600 on this host and never shown back"),
    cloudKeyClear: z.boolean().optional().describe("Deletes the provider's saved key: back to the local model"),
    cloudTerms: z.array(z.string().max(100)).max(200).nullable().optional().describe("Words and names the cloud engine should know (its context). Only what the user lists; null clears"),
    cloudCapUsd: z.number().min(0).nullable().optional().describe("Monthly cloud spend cap in US dollars; at it the local model transcribes. null turns it off (the default)"),
    engine: z.enum(["cloud", "local"]).nullable().optional().describe("Pick the engine: cloud (needs a saved key) or local; null goes back to the default"),
  });
  // Same shape at run time (the cloud fields are simply absent); passthrough so a stray cloud field gets a clear answer.
  const settingsInput = cloud ? withCloud : (withCloud.omit({ cloudProvider: true, cloudKeyFile: true, cloudKeyClear: true, cloudTerms: true, cloudCapUsd: true, engine: true }).passthrough() as unknown as typeof withCloud);
  // Download and delete plan first, then act only when called again with the plan's id (as dictation_use_for_paseo).
  const plans = new Map<string, { action: "download" | "delete"; id: string; at: number }>();
  const planned = (action: "download" | "delete", model: string) => {
    const summary = service.planModel(action, model);
    const planId = randomUUID();
    plans.set(planId, { action, id: model, at: now() });
    return { summary, planId };
  };
  const confirmed = (action: "download" | "delete", model: string, planId: string) => {
    const plan = plans.get(planId);
    plans.delete(planId);
    return Boolean(plan && plan.action === action && plan.id === model && now() - plan.at <= PLAN_MS);
  };
  const STALE = { text: "That plan isn't valid any more. Call without planId for a new one.", isError: true };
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
        // The words are the person's, whoever asked for the send.
        await personSends.send(agentId, rec.id, rec.text.trim(), (text, options) => paseo.agents.ref(agentId).send(text, options));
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
      name: "dictation_models",
      title: "Dictation models and languages",
      description: "Lists the local speech models this plugin can run: size, whether each is downloaded, the languages it handles and the language choices it offers, and which model and language are in use. With `download`, plans downloading that model (as Download in Settings does) and returns its size and a planId; show the user the size, and call again with the planId only when they agree. Model weights only; audio never leaves the machine.",
      input: z.object({
        download: z.string().max(100).optional().describe("A model id to download; leave it out to only list"),
        planId: z.string().optional().describe("The planId from a call with `download`, to start it"),
      }),
      async execute({ download, planId }, context) {
        if (download && !planId) {
          const plan = planned("download", download);
          return { text: `${plan.summary}\nTo start it, call dictation_models again with download "${download}" and planId "${plan.planId}".`, structuredContent: { planId: plan.planId, summary: plan.summary } };
        }
        if (download && planId && !confirmed("download", download, planId)) return STALE;
        const settings = download ? await service.downloadModel(download, `agent ${context?.agent?.id ?? "unknown"}`) : service.dictationSettings();
        const started = download ? `Started downloading ${download}; call again to see its progress.\n` : "";
        return { text: started + describeSettings(settings), structuredContent: settings };
      },
    }),
    defineAgentTool({
      name: "dictation_settings",
      title: "Change dictation's model, language or buttons",
      description: `Changes what Settings → Dictation and the live bar's menu change: the model ("auto" lets the plugin choose, as the menu's Auto), the languages (languages: one list of the languages the user speaks; [] detects any, one is always that language, two or more detect within them; null follows Paseo's language setting; the older language field maps onto it), which button is the main one (send or edit), what Enter does while recording, and whether Settings shows the models under "More models" (moreModels). null puts a model or language back to Paseo's dictation setting (for the model, the same as "auto"). Change only what the user asks for. A model switch finishes parts already in progress on the old model, unloads it, then loads the new one.${cloud ? " The cloud engine (only when the user asks): cloudProvider plus cloudKeyFile (a path; the key is read on this host, saved 0600 and never shown) makes it the default engine, with the local model as its fallback; cloudKeyClear deletes the key; cloudTerms lists words it should know; cloudCapUsd sets a monthly spend cap (off by default); engine picks cloud or local. A saved key makes the cloud engine the default; a model picked by name means the local engine until model \"auto\"." : ""}`,
      input: settingsInput,
      async execute({ cloudProvider, cloudKeyFile, cloudKeyClear, ...patch }, context) {
        const by = `agent ${context?.agent?.id ?? "unknown"}`;
        // Without a registered provider the fields aren't offered; an agent that sends them anyway hears why.
        if (!cloud && (cloudProvider !== undefined || cloudKeyFile !== undefined || cloudKeyClear !== undefined || "cloudTerms" in patch || "cloudCapUsd" in patch || "engine" in patch)) throw new Error("No cloud speech provider is available yet; dictation runs on the local model.");
        if (cloudKeyFile !== undefined || cloudKeyClear) {
          if (!cloudProvider) throw new Error("Name the provider with cloudProvider (dictation_settings lists them under Cloud engine).");
          await service.setCloudKey(cloudProvider, cloudKeyClear ? null : await readKeyFile(cloudKeyFile!), by);
        }
        const settings = await service.setDictationSettings(patch, by);
        // A choice that needs a second model (Hebrew + English) plans its download too; it starts only on confirm.
        const needs = settings.effective.needs;
        if (needs) {
          const plan = planned("download", needs.id);
          return { text: `Saved.\n${describeSettings(settings)}\n${plan.summary}\nTo start it, call dictation_models with download "${needs.id}" and planId "${plan.planId}".`, structuredContent: { ...settings, planId: plan.planId } };
        }
        return { text: `Saved.\n${describeSettings(settings)}`, structuredContent: settings };
      },
    }),
    defineAgentTool({
      name: "dictation_model_delete",
      title: "Delete a downloaded dictation model",
      description: "Deletes a model this plugin downloaded, freeing its disk space, as Delete next to the model in Settings does. Models Paseo downloaded stay (they're Paseo's), and the model in use can't be deleted until another is picked. Only when the user asks. Call without planId to see what would be deleted, then again with the returned planId to do it.",
      input: z.object({ id: z.string().max(100), planId: z.string().optional().describe("The planId from a call without it, to confirm") }),
      async execute({ id: model, planId }, context) {
        if (!planId) {
          const plan = planned("delete", model);
          return { text: `${plan.summary}\nTo do it, call dictation_model_delete again with planId "${plan.planId}".`, structuredContent: { planId: plan.planId, summary: plan.summary } };
        }
        if (!confirmed("delete", model, planId)) return STALE;
        const settings = await service.deleteModel(model, `agent ${context?.agent?.id ?? "unknown"}`);
        return { text: `Deleted ${model}'s files.\n${describeSettings(settings)}`, structuredContent: settings };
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
    // Built from the registered providers, like the cloud fields above: with none, there's no usage tool at all.
    ...(cloud ? [defineAgentTool({
      name: "dictation_usage",
      title: "Cloud dictation cost over time",
      description: "Shows what the cloud speech engine has cost: per day, week or month, the total, and the price per hour it was worked out with (an estimate unless the provider reported the cost). Can also set what the plugin page shows (period: day, week or month) and the price per hour (usdPerHour; null goes back to the provider's published price), only when the user asks.",
      input: z.object({
        period: z.enum(["day", "week", "month"]).optional(),
        usdPerHour: z.number().min(0).max(1000).nullable().optional().describe("Price per hour of audio in US dollars; null: the provider's published price"),
      }),
      async execute({ period, usdPerHour }, context) {
        const changed = period !== undefined || usdPerHour !== undefined;
        const usage = changed ? await service.setUsage({ ...(period ? { period } : {}), ...(usdPerHour !== undefined ? { usdPerHour } : {}) }, `agent ${context?.agent?.id ?? "unknown"}`) : await service.dictationUsage();
        if (!usage) return { text: "No cloud engine key is saved, so dictation runs on the local model and costs nothing." };
        return { text: `${changed ? "Saved.\n" : ""}${describeUsage(usage)}`, structuredContent: usage };
      },
    })] : []),
  ];
}

const dollars = (usd: number) => (usd > 0 && usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`);
const duration = (seconds: number) => (seconds >= 3600 ? `${(seconds / 3600).toFixed(1)} h` : `${Math.round(seconds / 60)} min`);

/** The cost summary in words, for agents. */
export function describeUsage(usage: UsageView): string {
  const name = { day: "Days", week: "Weeks (from Monday, UTC)", month: "Months" }[usage.period];
  const rate = usage.rate ? `${dollars(usage.rate.usdPerHour)} per hour (${usage.rate.source === "user" ? "set in Settings" : `published${usage.rate.from ? `: ${usage.rate.from}` : ""}`})` : "no price known: set one with usdPerHour";
  return [
    `Cloud engine: ${usage.provider}`,
    `Total: ${dollars(usage.total.usd)} for ${duration(usage.total.seconds)}${usage.estimate ? " (estimate: billed time x rate)" : ""}`,
    `This month: ${dollars(usage.monthUsd)}${usage.cap ? ` of a ${dollars(usage.cap.usd)} monthly cap` : ""}`,
    `Rate: ${rate}`,
    `${name}, oldest first:`,
    ...usage.buckets.map((bucket) => `  ${bucket.start.slice(0, 10)}: ${dollars(bucket.usd)} (${duration(bucket.seconds)})`),
  ].join("\n");
}
