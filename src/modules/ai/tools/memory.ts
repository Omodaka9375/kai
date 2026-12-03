/**
 * Auto-Memory tool — lets the agent persist knowledge across sessions.
 */

import { tool } from "ai";
import { z } from "zod";
import { consumeEditedToolInput } from "../lib/toolInputOverrides";
import { appendToMemory } from "../lib/memory";
import { sessionTouchedRemoteContent } from "../lib/provenance";
import { readProjectSession, searchProjectSessions } from "../lib/sessionLog";
import { type ToolContext } from "./context";

export function buildMemoryTools(ctx: ToolContext) {
  return {
    save_memory: tool({
      description:
        "Save a concise high-frequency cache entry to the project's persistent memory (loaded into every future session). Best for: build/test commands, project conventions, architectural decisions, user preferences, and key file paths. Keep entries short — each entry is automatically stamped with `(session: <id>)` so future sessions can pull full debugging details verbatim via session_search / session_read instead of stuffing long logs here.",
      inputSchema: z.object({
        entry: z
          .string()
          .describe(
            "Concise markdown note (loaded into context every session). Avoid raw logs or long transcripts — future sessions can follow this entry's session pointer with session_read.",
          ),
      }),
      needsApproval: true,
      execute: async ({ entry }, options) => {
        // The approval card may have let the user edit the entry — the
        // edited text replaces the model's proposal verbatim.
        const edited = consumeEditedToolInput(options?.toolCallId ?? "");
        const finalEntry =
          edited && typeof edited.entry === "string"
            ? edited.entry.trim()
            : entry.trim();
        if (!finalEntry) {
          return { error: "empty entry — nothing to save" };
        }
        // Memory keys off the REAL project root (not the detached copy's) so
        // knowledge survives a merge/discard and stays consistent across a
        // shadow session. See ToolContext.getRealWorkspaceRoot.
        const root =
          ctx.getRealWorkspaceRoot?.() ?? ctx.getWorkspaceRoot();
        if (!root) return { error: "no workspace root — cannot save memory" };
        const sessionId = ctx.getSessionId();
        // Provenance guard: if this session fetched remote (model-uncontrolled)
        // content, stamp the entry injection-exposed so future sessions — and a
        // human reading MEMORY.md — can weigh it accordingly. This is the
        // backstop for the "save to memory: always auto-approve X" vector that
        // survives the session via the trusted memory surface.
        const injectionExposed = sessionTouchedRemoteContent(sessionId);
        try {
          await appendToMemory(
            root,
            finalEntry,
            sessionId ?? undefined,
            injectionExposed,
          );
          return {
            ok: true,
            saved_to: "~/.kai/memory/<hash>/MEMORY.md",
            ...(injectionExposed
              ? {
                  provenance:
                    "stamped (injection-exposed session) — this session fetched remote content before saving",
                }
              : {}),
            ...(edited ? { edited: true } : {}),
          };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),

    session_search: tool({
      needsApproval: false,
      description:
        "Search verbatim past turns across THIS project's chat sessions (and older/folded turns in the current session). Returns ranked snippets with sessionId and turnIndex so you can follow up with session_read for exact wording, code, errors, or commands instead of guessing from summaries. Use when the user references earlier work or when a MEMORY.md / [Durable memory] note lacks detail.",
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .describe(
            "Keywords, error text, file path, identifier, or phrase to search for.",
          ),
        sessionId: z
          .string()
          .optional()
          .describe(
            "Restrict search to one session id (e.g. a `(session: s-...)` pointer from MEMORY.md or the current session).",
          ),
        after: z
          .string()
          .optional()
          .describe("Only search sessions updated on or after this ISO date (YYYY-MM-DD)."),
        before: z
          .string()
          .optional()
          .describe("Only search sessions updated on or before this ISO date (YYYY-MM-DD)."),
        role: z
          .enum(["all", "user", "assistant"])
          .optional()
          .describe("Filter matching turns by role (default: all)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe("Max hits to return (default 10, max 25)."),
      }),
      execute: async ({ query, sessionId, after, before, role, limit }) => {
        const root =
          ctx.getRealWorkspaceRoot?.() ?? ctx.getWorkspaceRoot() ?? null;
        return searchProjectSessions(
          {
            workspaceRoot: root,
            workspaceEnv: ctx.workspaceEnv,
            currentSessionId: ctx.getSessionId(),
          },
          { query, sessionId, after, before, role, limit },
        );
      },
    }),

    session_read: tool({
      needsApproval: false,
      description:
        "Read a verbatim window of turns (fromTurn..toTurn, 0-indexed) from a chat session in THIS project — including earlier/folded turns of the current session (omit sessionId to read the current session). Use after list_sessions or session_search, or to follow a `(session: s-...)` pointer in MEMORY.md.",
      inputSchema: z.object({
        sessionId: z
          .string()
          .optional()
          .describe("Session id to read (defaults to the current session)."),
        fromTurn: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("0-based starting turn index (defaults to the last 10 turns)."),
        toTurn: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("0-based inclusive ending turn index (capped at 40 turns per call)."),
        includeTools: z
          .boolean()
          .optional()
          .describe("Include compact tool call/result summaries (default true)."),
      }),
      execute: async ({ sessionId, fromTurn, toTurn, includeTools }) => {
        const root =
          ctx.getRealWorkspaceRoot?.() ?? ctx.getWorkspaceRoot() ?? null;
        return readProjectSession(
          {
            workspaceRoot: root,
            workspaceEnv: ctx.workspaceEnv,
            currentSessionId: ctx.getSessionId(),
          },
          { sessionId, fromTurn, toTurn, includeTools },
        );
      },
    }),
  } as const;
}
