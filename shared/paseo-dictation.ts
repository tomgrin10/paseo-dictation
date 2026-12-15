// "Use for Paseo's dictation": RPCs for the switch in Settings (agents use the dictation_use_for_paseo tool).
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const linkStatus = z.object({
  wanted: z.boolean(),
  active: z.boolean(),
  baseUrl: z.string(),
  problem: z.string().nullable(),
  previous: z.string().nullable(),
});
export type LinkStatusInfo = z.infer<typeof linkStatus>;

/** Also called once when the app starts, so the server gets a Paseo connection to re-check with. */
export const linkStatusRpc = defineRpc({ name: "dictation.paseo_link.status", input: z.object({}), output: linkStatus });
export const linkSetRpc = defineRpc({ name: "dictation.paseo_link.set", input: z.object({ on: z.boolean() }), output: linkStatus });
