/**
 * KAI Control Plane agent tool - the agent's handle on the WHOLE app:
 * every project, session, tab and setting observable and drivable through
 * one envelope.
 *
 * P0 shipped READ-ONLY actions (list/observe). P1 adds MUTATING actions
 * (project open/close/activate, session create/activate/delete/rename,
 * tab close/activate, settings.set) - they go through the SAME store
 * functions the UI's own buttons call, so persistence + side effects are
 * identical to a human click.
 *
 * Approval: mutating actions stop at a card (needsApproval is per-tool
 * statically - the drift gate parses it - so the gate is the tool-level
 * flag PLUS a runtime per-action screen in the bridge contract; the tool
 * flag is true because mutations exist in this registry). Secrets are
 * structurally unreachable: the catalog has no secret-shaped action and
 * the settings handler exposes only cosmetic/behavioral keys.
 */

import { tool } from "ai";
import { z } from "zod";
import { invoke } from "@tauri-apps/api/core";
import { CONTROL_ACTIONS } from "@/modules/control/catalog";
import { type ToolContext } from "./context";

export function buildControlTools(_ctx: ToolContext) {
  return {
    kai_control: tool({
      // P1: the registry now carries mutating actions, so the tool stops
      // at a card. Reads ride the same envelope once approved - splitting
      // into two tools would double the surface for zero safety gain
      // (the card shows the action + args either way).
      needsApproval: true,
      description:
        "Observe and control the KAI app itself: list open projects, chat sessions, terminal/editor tabs, read a session's transcript, read/change cosmetic + behavioral settings (theme, font, zoom, vim mode...), open/close/switch projects, create/activate/delete/rename sessions, close/activate tabs. One envelope for every project and session - use it when the user asks about or wants to change the app state beyond THIS chat. Mutating actions require approval (a card); reads are quick. Secrets (API keys, keychain) are NOT reachable through this.",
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
          .describe(
            "Action arguments (root, projectId, sessionId, tabId, key/value, limit...)",
          ),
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
