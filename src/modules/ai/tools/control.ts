/**
 * KAI Control Plane agent tool - the agent's handle on the WHOLE app:
 * every project, session, tab, setting, chat and group observable and
 * drivable through one envelope.
 *
 * P0: read-only observe. P1: app mutations (projects/sessions/tabs/
 * settings). P2: AGENT-RUN DRIVE - chat.send starts runs in any session
 * (the same injectMessage path watches and Telegram /tell use, so every
 * spawned run is a normal agent run with its own approval gates),
 * chat.stop, approval.list/respond (answering another session's card =
 * the user's delegation via THIS card), and group actions.
 *
 * Approval: the tool-level card gates everything; the card shows the
 * action + target, so a chat.send to a background session is visible
 * before it fires. Secrets are structurally unreachable.
 */

import { tool } from "ai";
import { z } from "zod";
import { invoke } from "@tauri-apps/api/core";
import { CONTROL_ACTIONS } from "@/modules/control/catalog";
import { type ToolContext } from "./context";

export function buildControlTools(_ctx: ToolContext) {
  return {
    kai_control: tool({
      needsApproval: true,
      description:
        "Observe and control the KAI app itself - every project, session, tab, setting, chat and group. Actions: project.list/open/close/activate, session.list/create/activate/delete/rename, session.read_transcript, tab.list/close/activate, settings.get/set (cosmetic + behavioral keys only), chat.send (prompt ANY session's agent - the run starts there with its own approvals), chat.stop, chat.status, approval.list, approval.respond (answer a pending approval card in any session - use only when the user delegated that decision), group.list/send/end, usage.summary (cost/token spend from the usage ledger, optional sinceDays window), app.version (running app version + platform). Use it when the user asks about or wants to change app state beyond THIS chat, or asks you to prompt/stop/check another project's agent. Mutating and run-driving actions require the approval card (the Telegram assistant has no card: its calls are limited by a bound-project gate - read actions, plus chat.send/chat.stop/approval.respond for bound projects only). Secrets (API keys, keychain) are NOT reachable. A localhost control socket (token-authed) additionally exposes the same actions to external CLI clients; everything is audited.",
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
            "Action arguments (root, projectId, sessionId, tabId, key/value, text, groupId, approvalId/approved...)",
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
