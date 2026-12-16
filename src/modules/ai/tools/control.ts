/**
 * KAI Control Plane agent tool - the agent's handle on the WHOLE app:
 * every project, session, tab and setting observable and drivable through
 * one envelope. P0 ships READ-ONLY actions (list/observe); mutations ride
 * later phases behind the same tool with per-action approval classes.
 *
 * Transport: invoke("control_call") -> Rust validates/audits/correlates ->
 * webview bridge dispatches to the live stores -> response resolves the
 * awaiting call. A wedged webview times out (30s) instead of hanging the
 * agent. Secrets are structurally unreachable: the catalog has no
 * secret-shaped action and the settings handler exposes only cosmetics.
 */

import { tool } from "ai";
import { z } from "zod";
import { invoke } from "@tauri-apps/api/core";
import { CONTROL_ACTIONS } from "@/modules/control/catalog";
import { type ToolContext } from "./context";

export function buildControlTools(_ctx: ToolContext) {
  return {
    kai_control: tool({
      // P0 is READ-ONLY: the catalog carries no mutating action, so the
      // flag is honest today. The first mutation phase flips this to true
      // AND adds the action to STANDING_AUTHORITY_TOOLS review.
      needsApproval: false,
      description:
        "Observe and control the KAI app itself: list open projects, chat sessions, terminal/editor tabs, read a session's transcript, read cosmetic/behavioral settings. One envelope for every project and session - use it when the user asks about the app state beyond THIS chat (other projects' agents, their sessions, what tabs are open). Read-only in this phase.",
      inputSchema: z.object({
        action: z
          .string()
          .refine((a) => (CONTROL_ACTIONS as readonly string[]).includes(a), {
            message: `unknown action - one of: ${CONTROL_ACTIONS.join(", ")}`,
          })
          .describe("Control action to run"),
        args: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Action arguments (sessionId, limit, projectId...)"),
      }),
      execute: async ({ action, args }) => {
        try {
          const data = await invoke("control_call", {
            action,
            args: args ?? null,
          });
          return { ok: true, data };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      },
    }),
  } as const;
}
