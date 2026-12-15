// The agent side of "Use for Paseo's dictation": plan first, then confirm with the plan's id. Every change is audited.
import { defineAgentTool } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ConfigApi, PaseoLink } from "./paseo-link.ts";

const PLAN_MS = 10 * 60_000;

export function paseoDictationTools(link: PaseoLink, now: () => number = Date.now) {
  const plans = new Map<string, { on: boolean; at: number }>();
  return [
    defineAgentTool({
      name: "dictation_use_for_paseo",
      title: "Use this engine for Paseo's dictation",
      description:
        "Turns 'Use for Paseo's dictation' on or off, as the switch in Settings → Plugins → Dictation does. On: Paseo's own dictation (desktop and the phone apps) transcribes with this plugin's local engine and every recording is saved here. Off: Paseo's previous dictation provider comes back. Only when the user asks. Call without planId to see what would change, then again with the returned planId to do it.",
      input: z.object({
        on: z.boolean().describe("true to turn it on, false to turn it off"),
        planId: z.string().optional().describe("The planId from a call without it, to confirm the change"),
      }),
      async execute({ on, planId }, context) {
        const api = context.paseo.config as unknown as ConfigApi;
        link.offer(api);
        if (!planId) {
          const plan = await link.plan(on, api);
          if (!plan.changes) return { text: plan.summary, structuredContent: { ...plan, planId: null }, isError: Boolean(plan.problem) };
          const id = randomUUID();
          plans.set(id, { on, at: now() });
          return { text: `${plan.summary}\nTo do it, call dictation_use_for_paseo again with planId "${id}".`, structuredContent: { ...plan, planId: id } };
        }
        const plan = plans.get(planId);
        plans.delete(planId);
        if (!plan || now() - plan.at > PLAN_MS || plan.on !== on) {
          return { text: "That plan isn't valid any more. Call without planId for a new one.", isError: true };
        }
        try {
          const status = await link.set(on, api, { by: `agent ${context.agent.id}` });
          return { text: status.wanted ? "On: Paseo's dictation now uses this plugin's engine." : `Off: Paseo's dictation is back on ${status.previous ?? "its previous provider"}.`, structuredContent: status };
        } catch (error) {
          return { text: (error as Error).message, isError: true };
        }
      },
    }),
  ];
}
