/**
 * Composer rewrite tool: lets the agent rewrite the user's unsent input
 * text IN PLACE (the AI input field) when instructed — e.g. a skill that
 * says "rewrite the user's draft formally". The text is REPLACED, never
 * submitted: sending remains a user-only action by design.
 *
 * Contract: idempotent, cannot throw at the UI layer (the Rust side caps
 * length and the frontend just applies the string). Returns what was set.
 */

import { tool } from "ai";
import { z } from "zod";
import { invoke } from "@tauri-apps/api/core";
import { type ToolContext } from "./context";

export function buildComposerTools(_ctx: ToolContext) {
  return {
    composer_set_text: tool({
      needsApproval: false,
      description:
        "Rewrite the text in the user's AI input field IN PLACE, without submitting it. Use ONLY when the user (or an active skill's instructions) explicitly asked you to rewrite/edit their draft text. The replacement is the complete new draft text. Sending stays with the user — this never submits.",
      inputSchema: z.object({
        text: z
          .string()
          .min(1)
          .max(200_000)
          .describe(
            "The complete replacement text for the input field. Must not be empty — use '' only to clear when the user asks to clear the draft.",
          ),
      }),
      execute: async ({ text }) => {
        try {
          await invoke("composer_set_text", { text });
          return {
            ok: true,
            note: "Input field updated in place — not submitted. The user can review, edit, and send.",
          };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      },
    }),
  } as const;
}
