import CheckListIcon from "@hugeicons/core-free-icons/CheckListIcon";
import SparklesIcon from "@hugeicons/core-free-icons/SparklesIcon";
import ArrowShrink01Icon from "@hugeicons/core-free-icons/ArrowShrink01Icon";
import EraserIcon from "@hugeicons/core-free-icons/EraserIcon";
import CodeIcon from "@hugeicons/core-free-icons/CodeIcon";
import AiBrain01Icon from "@hugeicons/core-free-icons/AiBrain01Icon";
import { usePlanStore } from "../store/planStore";

/**
 * Outcome of intercepting a slash command from the composer.
 *
 * - `"handled"`: command ran; the composer should NOT send a chat message.
 * - `"send-prompt"`: replace the user's text with `prompt` and send normally.
 * - `"none"`: not a slash command; let the composer behave as usual.
 */
export type SlashOutcome =
  // inputText: a command that rewrites the INPUT FIELD (e.g. #rewrite)
  // returns the new text here; BOTH composers (main + project card grid)
  // apply it directly instead of clearing the field. This is why the
  // composer-set-text event is NOT used for #rewrite: the project grid
  // card owns its own local draft state that no webview event reaches.
  | { kind: "handled"; toast?: string; inputText?: string }
  | { kind: "send-prompt"; prompt: string; commandName?: string }
  | { kind: "none" };

// Relationship-first rewrite (inspired by codebase knowledge-graph tools).
// The map's whole value is letting a FUTURE session answer structural
// questions without re-grepping, so it must capture cross-file EDGES and
// data-flow PATHS, not prose summaries. Filename is KAI.md (uppercase) to
// match projectRules.ts's `const KAI_MD = "KAI.md"` — the previous "Kai.md"
// casing made /init write a file that's never loaded on case-sensitive
// filesystems (Linux); Win/macOS hid the bug.
const INIT_PROMPT = `You are building KAI's persistent codebase map: a file named exactly KAI.md at the workspace root. This file is auto-loaded into EVERY future session's context, so its job is to let a later agent answer "how does X connect to Y" / "where is Z" WITHOUT re-grepping the repo. Optimize for relationships, not narration — every line must earn its share of the context window.

STEP 1 — Refresh, don't clobber. read_file KAI.md first. If it already exists, UPDATE it: keep what's still true, fix what moved, PRESERVE any hand-written notes and anything marked AMBIGUOUS, and refresh the date stamp. If it doesn't exist, create it.

STEP 2 — Explore, delegating the heavy sweep. For any non-trivial repo, call run_subagent(type="explore") once to map entry points, module boundaries, and the key cross-file symbols with their callers/callees; use grep/glob/list_directory/read_file only to spot-check. Read real code for every load-bearing node — do not invent APIs, paths, or edges.

STEP 3 — write_file KAI.md (goes through normal approval) in this shape:

# <project name>
<generated: today's date · refresh with /init · re-verify a path before trusting it if the tree has moved>

## What this is
One short paragraph: purpose + primary language / framework / runtime.

## Run it
Exact build / dev / test / typecheck / lint command strings, copied verbatim from package.json / Cargo.toml / Makefile / CI.

## Architecture map
Group the code into subsystems (the natural clusters). One purpose-line per subsystem, then its key nodes. For each load-bearing node record the EDGES — this is the point:
    <path>:<symbol>  — provides <what> · depends-on <who> · used-by <who>
List a symbol edge only when it crosses a subsystem boundary or a future agent would otherwise have to hunt for it. Tag non-obvious edges (INFERRED) when deduced from naming/convention and (AMBIGUOUS) when unconfirmed, so later agents know what to re-check vs trust.

## Data flow / entry points
2–5 traversable paths from an entry point through the main stages (e.g. request → handler → service → store → response), each as an arrow-chain of real file:symbol references.

## Central nodes
The 3–8 highest fan-in modules/symbols (most depended-on). Editing these is risky — naming them front-and-center makes agents think twice.

## Conventions & gotchas
The non-obvious rules an agent must follow or gets bitten by: exact path forms, naming/pattern requirements, footguns, platform quirks. Phrase as "do X / never Y because Z".

## Where to look
A quick index for the questions agents actually ask ("where is auth", "how are tools registered", "where's persistence") → the file path(s), preferring path:symbol over vague descriptions.

Ground every claim in code you read this session. Prefer real symbols and paths over prose descriptions of them.`;

export type SlashCommandMeta = {
  name: string;
  invocation: string;
  label: string;
  icon: typeof SparklesIcon;
};

export const SLASH_COMMANDS: Record<string, SlashCommandMeta> = {
  init: {
    name: "init",
    invocation: "/init",
    label: "Initialize workspace",
    icon: SparklesIcon,
  },
  plan: {
    name: "plan",
    invocation: "/plan",
    label: "Plan mode",
    icon: CheckListIcon,
  },
  compact: {
    name: "compact",
    invocation: "/compact",
    label: "Compress context in place",
    icon: ArrowShrink01Icon,
  },
  clean: {
    name: "clean",
    invocation: "/clean",
    label: "Toggle memory for this session",
    icon: EraserIcon,
  },
  code: {
    name: "code",
    invocation: "/code",
    label: "Code mode - token diet (coding core tools only)",
    icon: CodeIcon,
  },
  memo: {
    name: "memo",
    invocation: "/memo",
    label: "Toggle MemoChain durable memory for this session",
    icon: AiBrain01Icon,
  },
  rewrite: {
    name: "rewrite",
    invocation: "#rewrite",
    label: "Rewrite the input field text in place (never sends a message)",
    icon: AiBrain01Icon,
  },
};

export const Kai_CMD_RE =
  /^<Kai-command\s+name="([a-z0-9-]+)"(?:\s+state="([a-z]+)")?\s*\/>(?:\n+|$)/;

export function wrapWithCommandMarker(prompt: string, name: string): string {
  return `<Kai-command name="${name}" />\n\n${prompt}`;
}

/**
 * Intercept a slash command from the composer.
 *
 * `opts.sessionId` scopes the SESSION-TARGETED commands (`/compact`, `/clean`)
 * to a specific session: the Workspaces card composer passes the card's OWN
 * session so the command acts THERE (never switching the foreground project).
 * Absent = the ACTIVE session (the main composer / mini window behavior).
 */
export async function tryRunSlashCommand(
  input: string,
  opts?: { sessionId?: string },
): Promise<SlashOutcome> {
  const trimmed = input.trim();
  const lead = trimmed[0];
  if (lead !== "/" && lead !== "#") return { kind: "none" };
  const [head, ...rest] = trimmed.slice(1).split(/\s+/);
  if (lead === "#" && !SLASH_COMMANDS[head]) return { kind: "none" };
  const tail = rest.join(" ").trim();

  switch (head) {
    case "plan": {
      const store = usePlanStore.getState();
      if (tail === "off" || tail === "exit") {
        store.disable();
        return { kind: "handled", toast: "Plan mode off" };
      }
      store.toggle();
      const nowActive = usePlanStore.getState().active;
      return {
        kind: "handled",
        toast: nowActive ? "Plan mode on" : "Plan mode off",
      };
    }
    case "init": {
      return {
        kind: "send-prompt",
        prompt: INIT_PROMPT,
        commandName: "init",
      };
    }
    case "rewrite": {
      // In-place INPUT FIELD rewrite (2026-12-15). Never sends a chat
      // message: the tail is either "<instruction> | <text>",
      // "<instruction>: <text>", or the bare replacement text itself.
      // A headless one-shot model call applies the instruction; the
      // result comes back as inputText and each composer surface
      // applies it to ITS OWN field (main composer + project grid card).
      // A "#handle" in the instruction position expands to that skill's
      // BODY (e.g. "#rewrite #formal : <text>" uses the #formal skill
      // content as the how-to instruction).
      const { runInputRewrite, parseRewriteInvocation } = await import(
        "./inputRewrite"
      );
      let effectiveTail = tail;
      // #rewrite #handle ... -> expand the FIRST #handle into its body.
      const handleMatch = tail.match(/^\s*#([a-z0-9][a-z0-9-]*)\b/i);
      if (handleMatch) {
        const { useSkillsStore } = await import("../store/skillsStore");
        const handle = handleMatch[1].toLowerCase();
        const skill = useSkillsStore
          .getState()
          .globalSkills.find((s) => s.handle?.toLowerCase() === handle);
        if (skill) {
          // Strip the "#handle" token; the rest is "<separator> <text>".
          effectiveTail = tail.slice(handleMatch[0].length).trim();
          const rest = parseRewriteInvocation(effectiveTail);
          if ("verbatim" in rest) {
            // "#rewrite #handle <text>" — skill body is the instruction,
            // the remainder (after an optional : or |) is the text.
            const split = effectiveTail.split(/\s*[|:]\s*/);
            const text = split.length > 1 ? split.slice(1).join(" ") : effectiveTail;
            const result = await runInputRewrite(skill.content, text);
            if (!result.ok) {
              return { kind: "handled", toast: `Rewrite failed: ${result.error}` };
            }
            return {
              kind: "handled",
              inputText: result.text,
              toast: "Input field updated — not submitted",
            };
          }
          const result = await runInputRewrite(skill.content, rest.text);
          if (!result.ok) {
            return { kind: "handled", toast: `Rewrite failed: ${result.error}` };
          }
          return {
            kind: "handled",
            inputText: result.text,
            toast: "Input field updated — not submitted",
          };
        }
        // Unknown handle: fall through, treat the raw tail as before.
      }
      const parsed = parseRewriteInvocation(effectiveTail);
      if ("verbatim" in parsed) {
        if (!parsed.verbatim) {
          return { kind: "handled", toast: "Nothing to rewrite" };
        }
        return {
          kind: "handled",
          inputText: parsed.verbatim,
          toast: "Input field updated — not submitted",
        };
      }
      const result = await runInputRewrite(parsed.instruction, parsed.text);
      if (!result.ok) {
        return { kind: "handled", toast: `Rewrite failed: ${result.error}` };
      }
      return {
        kind: "handled",
        inputText: result.text,
        toast: "Input field updated — not submitted",
      };
    }
    case "compact": {
      // In-place context compaction — same chat continues with a
      // <session_state> snapshot + recent tail instead of the full history.
      // Refuses while busy; the toast carries the outcome either way.
      const { useChatStore } = await import("../store/chatStore");
      const state = useChatStore.getState();
      const result = opts?.sessionId
        ? state.compactSessionById(opts.sessionId)
        : state.compactActiveSession();
      return { kind: "handled", toast: result };
    }
    case "clean": {
      // PER-SESSION memory bypass (2026-11-16): toggles this session's
      // memoryClean flag — from the NEXT request on, this session's system
      // prompt loads NO MEMORY.md (tabula rasa within the current chat).
      // The file is untouched: other sessions and agents keep their memory.
      // /clean off restores loading. save_memory still works either way.
      const { useChatStore } = await import("../store/chatStore");
      const { getSessionPreferences, setSessionPreferences } = await import(
        "../store/sessionPreferences"
      );
      const store = useChatStore.getState();
      const sessionId =
        opts?.sessionId ??
        (store as { activeSessionId?: string | null }).activeSessionId ??
        null;
      if (!sessionId) {
        return { kind: "handled", toast: "No active session" };
      }
      const turnOff = tail === "off" || tail === "exit";
      const nowClean = turnOff
        ? false
        : !getSessionPreferences(sessionId).memoryClean;
      setSessionPreferences(sessionId, { memoryClean: nowClean || undefined });
      return {
        kind: "handled",
        toast: nowClean
          ? "Memory off for this session — next request starts blank (project memory untouched). /clean off to restore."
          : "Memory restored for this session.",
      };
    }
    case "code": {
      // CODE MODE (2026-11-30): per-session token diet - from the NEXT
      // request on, this session ships a ~17-tool coding core instead of
      // the full registry, with the slim system prompt. Same shape as
      // /clean: session-scoped, persisted, frozen per run so the
      // prompt-cache prefix never flips mid-run. /code off restores.
      const { useChatStore } = await import("../store/chatStore");
      const { getSessionPreferences, setSessionPreferences } = await import(
        "../store/sessionPreferences"
      );
      const store = useChatStore.getState();
      const sessionId =
        opts?.sessionId ??
        (store as { activeSessionId?: string | null }).activeSessionId ??
        null;
      if (!sessionId) {
        return { kind: "handled", toast: "No active session" };
      }
      const arg = tail.toLowerCase();
      const nowCode =
        arg === "off" || arg === "exit"
          ? false
          : arg === "on"
            ? true
            : !getSessionPreferences(sessionId).codeMode;
      setSessionPreferences(sessionId, { codeMode: nowCode || undefined });
      return {
        kind: "handled",
        toast: nowCode
          ? "Code mode on - next request ships the coding core only (~20 tools, slim prompt). /code off to restore."
          : "Code mode off - full toolset restored.",
      };
    }
    case "memo": {
      // MEMOCHAIN DURABLE MEMORY (2026-12-01): per-session override over the
      // global default. Turning it off pauses folding/injection without
      // deleting the on-disk capsule so turning it back on resumes cleanly.
      const { useChatStore } = await import("../store/chatStore");
      const { isMemoChainActiveForSession, setSessionPreferences } =
        await import("../store/sessionPreferences");
      const store = useChatStore.getState();
      const sessionId =
        opts?.sessionId ??
        (store as { activeSessionId?: string | null }).activeSessionId ??
        null;
      if (!sessionId) {
        return { kind: "handled", toast: "No active session" };
      }
      const arg = tail.toLowerCase();
      if (arg === "default" || arg === "reset") {
        setSessionPreferences(sessionId, { memoChain: undefined });
        const effective = isMemoChainActiveForSession(sessionId);
        return {
          kind: "handled",
          toast: `MemoChain reset to global default (${effective ? "on" : "off"}) for this session.`,
        };
      }
      const next =
        arg === "off" || arg === "exit"
          ? false
          : arg === "on"
            ? true
            : !isMemoChainActiveForSession(sessionId);
      setSessionPreferences(sessionId, { memoChain: next });
      return {
        kind: "handled",
        toast: next
          ? "MemoChain on for this session - overflow history folds into a verifiable capsule. /memo off to pause."
          : "MemoChain off for this session (existing capsule kept on disk). /memo on to resume.",
      };
    }
    default:
      return { kind: "none" };
  }
}
