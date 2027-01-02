/**
 * Chat runtime — pure Chat-lifecycle construction, decoupled from the store.
 *
 * Extracted from `store/chatStore.ts`. Everything the runtime needs from the
 * store (active session, live context, keys, model selection, meta patches)
 * arrives through the `ChatRuntimeDeps` port — the runtime itself has NO
 * zustand import and NO import of chatStore, so it is unit-testable without
 * the store (and cannot grow new store cycles).
 *
 * The run-controller registry and the `isActive()` guard live in chatStore;
 * the runtime only calls the injected `abortRunController` when it detects
 * an agent loop, mirroring the pre-extraction behavior exactly.
 */

import { Chat, type UIMessage } from "@ai-sdk/react";
import {
  type ChatTransport,
  lastAssistantMessageIsCompleteWithApprovalResponses,
} from "ai";
import {
  getModel,
  getModelContextLimit,
  getLocalCompatEndpointForModel,
  type ModelId,
} from "../config";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { BUILTIN_AGENTS } from "../lib/agents";
import { useAgentsStore } from "../store/agentsStore";
import { usePlanStore } from "../store/planStore";
import type { AgentUsage } from "../lib/agent";
import type { StackInfo } from "../lib/stackDetector";
import { detectStack } from "../lib/stackDetector";
import { createContextAwareTransport, getSessionFenceState } from "../lib/transport";
import { fence } from "../lib/fence";
import {
  isContextOverflowError,
  isStallError,
  isTransientTransportError,
} from "../lib/dsmlMiddleware";
import { appendSessionEvent } from "../lib/sessionEvents";
import { loadShadow, withShadowRedirect } from "../lib/shadow";
import { FileTracker } from "../lib/fileTracker";
import { type ProviderKeys } from "../lib/keyring";
import type { LoopDetectionResult } from "../lib/streamGuard";
import type { ToolContext } from "../tools/tools";
import { canDeliverToolResultImages, type PendingToolImage } from "../tools/context";
import { modelCanSee } from "../extraction";

/** Store/ambient state the runtime reads or writes, injected by chatStore. */
export type ChatRuntimeDeps = {
  /** Current agent-meta tokens usage (for context-limit arithmetic). */
  getTokens: () => AgentUsage;
  /** Live context accessors — same shape as `Live` in chatStore. */
  live: {
    getCwd: () => string | null;
    getTerminalContext: () => string | null;
    isActiveTerminalPrivate: () => boolean;
    injectIntoActivePty: (text: string) => boolean;
    getWorkspaceRoot: () => string | null;
    openPreview: (url: string) => boolean;
  };
  /** Keys read lazily per request (key rotation needs no chat rebuild). */
  getKeys: () => ProviderKeys;
  /** Captured owning project. Optional for legacy/test contexts; normal App
   * runtimes always provide it so background work never follows the UI. */
  projectRuntime?: import("@/modules/workspace").ProjectRuntime;
  /** Currently selected model id. */
  getSelectedModelId: () => ModelId;
  /** Persona selected for this project, not whichever project is visible. */
  getAgentPersonaId?: () => string | undefined;
  /** True when this session is the active one (stream-callback guard). */
  isActiveSession: (sessionId: string) => boolean;
  /** Patch agent meta — only called when the session is active. */
  patchAgentMeta: (patch: Partial<AgentMeta>) => void;
  /** Abort the app-owned run controller for a session (loop detection). */
  abortRunController: (sessionId: string) => void;
  /** Finalize a stopped request after the SDK commits its active message. */
  onAbortFinish?: (sessionId: string) => void;
  isSessionStopped?: (sessionId: string) => boolean;
  /** Compact the ACTIVE session's history in place. Returns a human
   *  outcome string; "Context compacted…" prefix means it succeeded.
   *  Injected (not imported) so the runtime stays store-cycle-free. */
  compactActiveSession: () => string;
  compactSession?: (sessionId: string) => string;
};

export type AgentRunStatus =
  | "idle"
  | "thinking"
  | "streaming"
  | "awaiting-approval"
  | "error";

export type AgentMeta = {
  status: AgentRunStatus;
  step: string | null;
  approvalsPending: number;
  error: string | null;
  tokens: AgentUsage;
  lastInputTokens: number;
  lastCachedTokens: number;
  hitStepCap: boolean;
  /** Raw finish reason from the provider (stop, length, tool-calls, etc.). */
  finishReason: string;
  compactionNotice: { droppedCount: number; at: number; kind?: "elide" | "memo-fold" } | null;
  /** True while the model is generating a context summary. */
  summarizing: boolean;
  /** Shown after summarization completes. `text` overrides the default
   *  notice wording (used by the user-driven /compact path). */
  summaryNotice: { at: number; text?: string } | null;
  /** Rolling output tokens per second, updated during streaming. */
  outputTps: number;
};

const ZERO_USAGE: AgentUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

export const IDLE_META: AgentMeta = {
  status: "idle",
  step: null,
  approvalsPending: 0,
  error: null,
  tokens: ZERO_USAGE,
  lastInputTokens: 0,
  lastCachedTokens: 0,
  hitStepCap: false,
  finishReason: "",
  compactionNotice: null,
  summarizing: false,
  summaryNotice: null,
  outputTps: 0,
};

/**
 * Create a Chat instance synchronously. Stack detection happens in the
 * background and stackInfo will be updated via the getStackInfo callback.
 */

// Per-session toolContext registry. Each Chat owns a private FileTracker;
// user-driven compaction (`/compact`) needs the CURRENT session's snapshot
// to build `<session_state>`, and it must work from outside this module.
// Sessions are bounded (LRU cap 8), so the registry cannot grow unbounded;
// entries are deleted on session delete via `disposeSessionToolContext`.
const sessionToolContexts = new Map<string, ToolContext>();

/** ToolContext of a live session (for cross-module reads like /compact). */
export function getSessionToolContext(sessionId: string): ToolContext | null {
  return sessionToolContexts.get(sessionId) ?? null;
}

/** Drop a session's toolContext entry (called from chatStore.deleteSession). */
export function disposeSessionToolContext(sessionId: string): void {
  sessionToolContexts.delete(sessionId);
}

export function makeChatSync(
  sessionId: string,
  deps: ChatRuntimeDeps,
  seedMessages: Map<string, UIMessage[]>,
  resolveErrorDisplay: (raw: unknown) => string,
): Chat<UIMessage> {
  const readCache = new Map<string, { size: number; hash: number }>();

  // The Chat outlives its owning session switch: switching to another
  // session does NOT stop this chat, so its stream callbacks keep firing.
  // Without a guard, a run started in session A would overwrite session B's
  // `agentMeta` (status/step/tokens/error) after the user has switched away.
  const isActive = () => deps.isActiveSession(sessionId);

  // Start stack detection in the background - don't block chat creation
  const workspaceRoot = deps.live.getWorkspaceRoot();
  let stackInfo: StackInfo | null = null;
  if (workspaceRoot) {
    detectStack(workspaceRoot)
      .then((detected) => {
        stackInfo = detected;
      })
      .catch(() => {
        // Stack detection failed silently - continue without it
      });
  }

  const streamStartedAtRef = { current: null as number | null };
  // Chunk-based tok/s for providers that never report `usage` (LM Studio,
  // Ollama, openai-compatible). We accumulate streamed text chars and estimate
  // tokens at ~4 chars/token; `sawUsageOutputTokens` switches off this fallback
  // once the provider reports real usage so API models keep their exact count.
  const chunkStreamStartedAtRef = { current: null as number | null };
  /** Last wall-clock ms we patched outputTps (2Hz cap, see onTextDelta). */
  const lastTpsPatchAtRef = { current: 0 };
  const chunkCharsRef = { current: 0 };
  const sawUsageOutputTokensRef = { current: false };
  // The "context compacted" notice fires on every agent turn once stale reads
  // and large tool results start getting elided — which is noise, not signal.
  // Surface it once per session, then stay quiet.
  const compactionNoticeShown = { current: false };
  // Late-bound ref to the Chat instance so stream callbacks (which are built
  // before the Chat exists) can stop it on loop detection. Assigned right
  // after the Chat is constructed below.
  const chatRef: { current: Chat<UIMessage> | null } = { current: null };
  // Consecutive stall auto-retries for THIS runtime. Reset on any successful
  // finish; capped so a truly dead provider/engine surfaces the manual error
  // card instead of an infinite retry loop.
  const stallRetriesRef = { current: 0 };
  // Context-overflow compact-and-retries (see the recovery block in onError):
  // one shot — a second overflow after a successful compact means the tail
  // itself is oversized and only the manual card can tell the user.
  const overflowRetriesRef = { current: 0 };
  // Render-cascade auto-retries: React #185 ("Maximum update depth exceeded")
  // is a UI-tree failure, not a provider failure — one bounded retry like
  // the overflow budget; a persistent loop re-errors onto the manual card.
  const renderRetriesRef = { current: 0 };

  const toolContext: ToolContext = (() => {
    // USER-MESSAGE IMAGE HANDOFF queue (see context.ts): populated by
    // look_at_screen when a vision model sits on a wire that cannot carry
    // tool-result images; drained by runAgentStream's prepareStep. Owned by
    // the IIFE closure so every run of this session shares one queue.
    const pendingToolImages: PendingToolImage[] = [];
    // Base context from live state, with shadow-session redirection: while
    // a shadow session is active for this project, tools see the shadow
    // tree (cwd + workspace root translated). Real paths pass through when
    // no shadow is active, so behavior is unchanged by default.
    const base = {
      getCwd: () => deps.live.getCwd(),
      getWorkspaceRoot: () => deps.live.getWorkspaceRoot(),
    };
    const redirected = withShadowRedirect(base);
    // Load (don't await) — a shadow created mid-session is picked up on the
    // next tool call via getShadow, which reads the resident map lazily.
    void loadShadow(base.getWorkspaceRoot()).catch(() => undefined);
    // All open project runtimes (the group invite tool's roster source):
    // chatStore is a heavy module (deliberately NOT statically imported
    // here — see the header), so the accessor caches the dynamic import's
    // promise and returns [] until it lands (first call primes it).
    // All open project runtimes (the group invite tool's roster source):
    // chatStore is a heavy module (deliberately NOT statically imported
    // here — see the header), so cache the dynamic import's MODULE and call
    // through on every access (fresh runtimes, no stale snapshot). []
    // until the import lands (first call primes it).
    let chatStoreMod: (typeof import("../store/chatStore")) | null = null;
    void import("../store/chatStore")
      .then((m) => {
        chatStoreMod = m;
      })
      .catch(() => undefined);
    return {
      ...redirected,
      getAllProjectRuntimes: () => chatStoreMod?.getAllProjectRuntimes() ?? [],
      projectId: deps.projectRuntime?.id,
      workspaceEnv: deps.projectRuntime?.env,
      native: deps.projectRuntime?.native,
      getSandboxOverrideAsync: async () => {
        if (!deps.projectRuntime) return null;
        const root = redirected.getWorkspaceRoot();
        if (!root) return null;
        const { loadSandboxMode } = await import("./sandbox");
        const mode = await loadSandboxMode(root, deps.projectRuntime.native);
        return { root, mode };
      },
      // Real root — vs the shadow-redirected `getWorkspaceRoot` above.
      // Memory/checkpoints key off this so knowledge survives merge/discard.
      getRealWorkspaceRoot: () => deps.live.getWorkspaceRoot(),
      getTerminalContext: () => deps.live.getTerminalContext(),
      isActiveTerminalPrivate: () => deps.live.isActiveTerminalPrivate(),
      injectIntoActivePty: (text: string) => deps.live.injectIntoActivePty(text),
      openPreview: (url: string) => deps.live.openPreview(url),
      readCache,
      getSessionId: () => sessionId,
      formatWatchOutput: (text: string) => {
        const state = getSessionFenceState(sessionId);
        return fence("watch", state.nonces.watch, text, { source: "watch command output" });
      },
      fileTracker: new FileTracker(),
      getRemainingContextTokens: () => {
        const tokens = deps.getTokens();
        const modelId = deps.getSelectedModelId();
        const limit = getModelContextLimit(getModel(modelId).id);
        const used = tokens.inputTokens + tokens.outputTokens;
        return Math.max(0, limit - used);
      },
      // Tool-result images need BOTH a provider wire format that preserves
      // image parts AND a model that can understand them. Resolve lazily so
      // mid-session model switches honor the same runtime-name/override
      // rules as the request-history vision gate.
      supportsToolResultImages: () => {
        const selectedModelId = deps.getSelectedModelId();
        const prefs = usePreferencesStore.getState();
        const runtimeModelName =
          selectedModelId === "openai-compatible-custom"
            ? prefs.openaiCompatibleModelId
            : null;
        const visionOverride =
          selectedModelId === "openai-compatible-custom"
            ? (prefs.openaiCompatibleVision ?? "auto")
            : null;
        return canDeliverToolResultImages(
          getModel(selectedModelId).provider,
          modelCanSee(selectedModelId, runtimeModelName, visionOverride),
        );
      },
      // Same vision resolution as supportsToolResultImages, minus the wire
      // gate: a vision model on an openai-compatible endpoint passes THIS
      // and fails THAT — that combination routes screenshots through the
      // user-message handoff queue below.
      canSeeImages: () => {
        const selectedModelId = deps.getSelectedModelId();
        const prefs = usePreferencesStore.getState();
        // Legacy slot or a "+ endpoint" entry: the served model name drives
        // the vision heuristic.
        const localEp = getLocalCompatEndpointForModel(selectedModelId);
        const runtimeModelName =
          selectedModelId === "openai-compatible-custom"
            ? prefs.openaiCompatibleModelId
            : localEp
              ? localEp.modelId
              : null;
        // Per-ENDPOINT vision override wins; absent falls back to the
        // shared compat preference (mirrors getCustomVisionOverride).
        const visionOverride =
          selectedModelId === "openai-compatible-custom"
            ? (prefs.openaiCompatibleVision ?? "auto")
            : localEp
              ? (localEp.vision ?? prefs.openaiCompatibleVision ?? "auto")
              : null;
        return modelCanSee(
          selectedModelId,
          runtimeModelName,
          visionOverride,
        );
      },
      registerPendingToolImage: (image) => {
        pendingToolImages.push(image);
      },
      consumePendingToolImages: () => pendingToolImages.splice(0),
    };
  })();

  const transport = createContextAwareTransport({
    getKeys: () => deps.getKeys(),
    toolContext,
    getModelId: () => deps.getSelectedModelId(),
    getCustomInstructions: () =>
      usePreferencesStore.getState().customInstructions,
    getAgentPersona: () => {
      const { activeId, customAgents } = useAgentsStore.getState();
      const selectedId = deps.getAgentPersonaId?.() ?? activeId;
      if (selectedId === "__none__") return null;
      // Settings can OVERRIDE a builtin agent by saving an entry with the
      // SAME id into customAgents (e.g. renaming builtin:general's name).
      // Custom entries must win — the old [...BUILTIN_AGENTS, ...customAgents]
      // .find() always matched the stock builtin first, so a renamed
      // persona NEVER reached the model and "the assistant doesn't know its
      // name" was the visible symptom.
      const override = customAgents.find((x) => x.id === selectedId);
      if (override) {
        return { name: override.name, instructions: override.instructions };
      }
      const builtin = BUILTIN_AGENTS.find((x) => x.id === selectedId);
      if (builtin) return { name: builtin.name, instructions: builtin.instructions };
      // A STALE id (agent since deleted) means NO persona - not a silent
      // degradation to BUILTIN_AGENTS[0]: the user picked a specific agent
      // and Coder would impersonate it. agentsStore.remove clears the pins
      // it can see, but persisted per-session ids from older runs or another
      // window's delete can still arrive here.
      return null;
    },
    getLive: () => {
      return {
        cwd: deps.live.getCwd(),
        terminalPrivate: deps.live.isActiveTerminalPrivate(),
        workspaceRoot: deps.live.getWorkspaceRoot(),
        activeFile: null,
      };
    },
    getPlanMode: () => usePlanStore.getState().active,
    // Compat endpoint resolution: a "+ endpoint" selection (local-<id>)
    // resolves to THAT endpoint's URL/model; the legacy slot keeps the
    // single-slot prefs.
    getOpenaiCompatibleBaseURL: () => {
      const localEp = getLocalCompatEndpointForModel(deps.getSelectedModelId());
      if (localEp) return localEp.baseURL;
      return usePreferencesStore.getState().openaiCompatibleBaseURL;
    },
    getOpenaiCompatibleModelId: () => {
      const localEp = getLocalCompatEndpointForModel(deps.getSelectedModelId());
      if (localEp) return localEp.modelId;
      return usePreferencesStore.getState().openaiCompatibleModelId;
    },
    // Vision capability for custom endpoints: explicit user override wins,
    // else the name heuristic runs (both resolved inside modelTextOnly).
    getCustomVisionOverride: () => {
      const prefs = usePreferencesStore.getState();
      const selectedModelId = deps.getSelectedModelId();
      const localEp = getLocalCompatEndpointForModel(selectedModelId);
      if (selectedModelId === "openai-compatible-custom")
        return prefs.openaiCompatibleVision ?? "auto";
      if (localEp)
        return localEp.vision ?? prefs.openaiCompatibleVision ?? "auto";
      return null;
    },
    getSessionId: () => sessionId,
    getStackInfo: () => stackInfo,
    // Step cap per turn (Settings → Agents → "Max steps per reply"). Read
    // fresh per send so a Settings change applies to the very next turn.
    getMaxSteps: () => usePreferencesStore.getState().mainMaxSteps,
    // Resolve the effective thinking mode for the *selected* model: a
    // per-model override wins, otherwise the global default applies.
    getThinkingMode: () => {
      const prefs = usePreferencesStore.getState();
      const selectedModelId = deps.getSelectedModelId();
      // The openai-compatible-custom model uses its own dedicated
      // thinking mode so local endpoints (vLLM, Ollama, etc.) can
      // control reasoning effort without a model-specific override.
      if (selectedModelId === "openai-compatible-custom") {
        return prefs.openaiCompatibleThinkingMode ?? "off";
      }
      const localEp = getLocalCompatEndpointForModel(selectedModelId);
      if (localEp) {
        return localEp.thinkingMode ?? prefs.openaiCompatibleThinkingMode ?? "off";
      }
      return (
        prefs.modelThinkingModes[selectedModelId] ??
        prefs.thinkingMode ??
        "off"
      );
    },
    onStep: (step) => {
      if (step === null) {
        streamStartedAtRef.current = null;
        chunkStreamStartedAtRef.current = null;
        chunkCharsRef.current = 0;
        sawUsageOutputTokensRef.current = false;
      }
      if (isActive()) deps.patchAgentMeta({ step });
    },
    onTextDelta: (text: string) => {
      if (!isActive()) return;
      const now = Date.now();
      if (chunkStreamStartedAtRef.current === null) {
        chunkStreamStartedAtRef.current = now;
        chunkCharsRef.current = 0;
      }
      chunkCharsRef.current += text.length;
      // Do not override the usage-based rate for providers that report usage.
      if (sawUsageOutputTokensRef.current) return;
      const elapsedMs = now - chunkStreamStartedAtRef.current;
      const estTokens = chunkCharsRef.current / 4;
      const tps =
        estTokens > 0 && elapsedMs > 0
          ? Math.round(estTokens / (elapsedMs / 1000))
          : 0;
      // 2Hz CAP (2026-11-22 typing-lag report): a patch per chunk fans out as
      // a sync-lane notification to EVERY session-meta subscriber — in
      // Workspaces that is one CellBody per open project, ~20/s each, while
      // the user is typing. The tok/s readout is decorative; two updates a
      // second is indistinguishable and removes the cross-project churn.
      if (now - lastTpsPatchAtRef.current >= 500) {
        lastTpsPatchAtRef.current = now;
        deps.patchAgentMeta({ outputTps: tps });
      }
    },
    onCompact: (info: { droppedCount: number; kind?: "elide" | "memo-fold" }) => {
      if (!isActive()) return;
      // MEMO-FOLD notices stay OUT of the chat (2026-11-26 ask): durable-
      // memory folds recur on long sessions and the capsule state is already
      // visible in the context dropdown (Hot window / Folded / Capsule rows),
      // so the in-chat banner was pure repetition. Only the local elider's
      // notice renders here.
      if (info.kind === "memo-fold") return;
      // Show once per session - elision recurs every turn once the history is
      // large enough, and repeating the notice is just noise.
      if (compactionNoticeShown.current) return;
      compactionNoticeShown.current = true;
      deps.patchAgentMeta({
        compactionNotice: {
          droppedCount: info.droppedCount,
          at: Date.now(),
          kind: info.kind,
        },
      });
    },
    onLoopDetected: (info: LoopDetectionResult) => {
      if (!isActive()) return;
      // A model stuck repeating itself won't stop on its own — kill the run.
      // The abort controller makes this reliable even when the SDK status has
      // already left streaming/submitted.
      deps.abortRunController(sessionId);
      void chatRef.current?.stop();
      // The `error` patch below is wiped the moment AgentRunBridge sees the
      // chat settle to idle (chat.stop ends the stream cleanly, so status
      // goes ready→idle, not error). Route the reason through `summaryNotice`
      // too — it renders as a dismissable banner and SURVIVES the idle reset,
      // so the user learns WHY the run stopped instead of watching it go
      // silent right after a tool call (the "agent just stops" report).
      deps.patchAgentMeta({
        status: "error",
        error: info.suggestion ?? "Agent detected in a loop and was stopped.",
        summaryNotice: {
          at: Date.now(),
          text: info.suggestion
            ? `Loop detected — ${info.suggestion}`
            : "Loop detected — the agent was stopped because it kept repeating the same action.",
        },
      });
    },

      onFinishMeta: (info: { hitStepCap: boolean; finishReason: string }) => {
      if (!isActive()) return;
      // A completed run proves the stream is healthy again — any stall
      // retry budget this run consumed is forgiven.
      stallRetriesRef.current = 0;
      overflowRetriesRef.current = 0;
      renderRetriesRef.current = 0;
      deps.patchAgentMeta({
        hitStepCap: info.hitStepCap,
        finishReason: info.finishReason,
      });
    },
    onUsage: (delta: {
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens: number;
      lastInputTokens: number;
      lastCachedTokens: number;
    }) => {
      if (!isActive()) return;
      const cur = deps.getTokens();
      const newOutputTokens = cur.outputTokens + delta.outputTokens;
      const now = Date.now();
      // Track stream start on first output tokens.
      let streamStartedAt = streamStartedAtRef.current;
      if (streamStartedAt === null && delta.outputTokens > 0) {
        streamStartedAt = now;
        streamStartedAtRef.current = streamStartedAt;
      }
      // Once the provider reports real usage, the chunk-based estimate is
      // superseded — flip the flag so onTextDelta stops overwriting outputTps.
      if (delta.outputTokens > 0) {
        sawUsageOutputTokensRef.current = true;
      }
      const elapsedMs = streamStartedAt !== null ? now - streamStartedAt : 0;
      const outputTps =
        streamStartedAt !== null && newOutputTokens > 0 && elapsedMs > 0
          ? Math.round(
              (newOutputTokens / (elapsedMs / 1000)),
            )
          : 0;
      deps.patchAgentMeta({
        tokens: {
          inputTokens: cur.inputTokens + delta.inputTokens,
          outputTokens: newOutputTokens,
          cachedInputTokens: cur.cachedInputTokens + delta.cachedInputTokens,
        },
        lastInputTokens: delta.lastInputTokens,
        lastCachedTokens: delta.lastCachedTokens,
        outputTps,
      });
    },
  }) as unknown as ChatTransport<UIMessage>;

  const initialMessages = seedMessages.get(sessionId);
  seedMessages.delete(sessionId);

  const chat = new Chat<UIMessage>({
    id: sessionId,
    transport,
    messages: initialMessages,
    sendAutomaticallyWhen: ({ messages }) =>
      !deps.isSessionStopped?.(sessionId) &&
      lastAssistantMessageIsCompleteWithApprovalResponses({ messages }),
    onFinish: () => {
      if (deps.isSessionStopped?.(sessionId)) deps.onAbortFinish?.(sessionId);
    },
    onError: (e) => {
      const msg = e instanceof Error ? e.message : String(e);
      // Suppress stale approval errors — these fire when a tool call was
      // cleaned up (stop/restart/steering) but the AI SDK's internal
      // approval matching still references the old ID. Not actionable.
      // Two variants:
      //  - "Tool call X not found for approval request Y"
      //  - "Tool approval response references unknown approvalId: Y"
      if (
        msg.includes("not found for approval request") ||
        msg.includes("unknown approvalId") ||
        msg.includes("No matching tool-approval-request")
      ) {
        console.debug("[kai] suppressed stale approval error:", msg);
        return;
      }
      // Surface RetryError details. The AI SDK wraps provider errors in
      // RetryError with an `errors` array. The top-level message is generic
      // ("Failed after 3 attempts. Last error: Provider returned an error"),
      // but the underlying APICallError has the actual status code, response
      // body, and URL. Extract those so the user sees actionable info.
      if (!isActive()) return;
      // Log the raw error BEFORE reducing it to a display string. The stack
      // (and, in dev builds, React's attached `componentStack`) is the only
      // way to diagnose render-loop errors like React #185 ("Maximum update
      // depth exceeded"), which surface here as a bare minified message.
      // console.error is bridged into the on-disk log by lib/logging.ts, so
      // the details survive even if the console is closed.
      console.error(
        "[kai] agent error:",
        e,
        (e as { componentStack?: unknown }).componentStack ?? "",
      );
      const display = resolveErrorDisplay(e);

      // ── Seamless stall recovery ─────────────────────────────────────
      // Stalls have two shapes and the recovery is per-shape:
      //
      // HIGH-CONTEXT (local prefill, huge prompts): compact the history
      // (same session, `/compact` core) and regenerate over the trimmed
      // set — the user sees the ring drop and the run go on.
      //
      // ALREADY-MINIMAL (cloud stalls: transient network/provider hiccups
      // at ANY context): there is nothing worth compacting, so the right
      // recovery is a plain retry — regenerate re-opens a fresh
      // connection over the same history.
      //
      // The consecutive-retry cap (stallRetriesRef, reset on any
      // successful finish) is the loop-breaker for both: a truly dead
      // provider surfaces the manual error card after MAX attempts.
      //
      // ── Context-overflow recovery (2026-10-31) ───────────────────────
      // A provider 400 "prompt is too long" is the one error class where
      // compacting is not just A recovery, it IS the fix: the same session
      // compacted on a fresh start sails through. Route it into the SAME
      // compact-and-retry machinery — with its own retry budget and a
      // distinct summaryNotice so the user sees WHY the run paused. A
      // history that is already minimal (nothing to compact) falls to the
      // manual error card: compacting again cannot help.
      if (isContextOverflowError(e) && isActive()) {
        const MAX_OVERFLOW_RETRIES = 1;
        if (overflowRetriesRef.current < MAX_OVERFLOW_RETRIES) {
          const outcome =
            deps.compactSession?.(sessionId) ?? deps.compactActiveSession();
          const compacted = outcome.startsWith("Context compacted");
          if (compacted) {
            overflowRetriesRef.current += 1;
            appendSessionEvent(sessionId, {
              kind: "retry",
              reason: "context-overflow-compacted",
              attempt: overflowRetriesRef.current,
            });
            deps.patchAgentMeta({
              status: "streaming",
              error: null,
              summaryNotice: {
                at: Date.now(),
                text: "Context limit hit — older messages were summarized and the run continues automatically.",
              },
            });
            setTimeout(() => {
              void chatRef.current?.regenerate().catch((retryErr) => {
                console.error("[kai] overflow retry failed:", retryErr);
                deps.patchAgentMeta({
                  status: "error",
                  error: resolveErrorDisplay(retryErr),
                });
              });
            }, 0);
            return;
          }
        }
        // Not compacted (already minimal) or budget spent: fall through to
        // the error card below - an already-minimal history cannot shrink
        // further and an infinite retry loop would just burn requests.
      }
      // TRANSIENT TRANSPORT DROPS (2026-11-26): reqwest's "error decoding
      // response body" and its siblings are the same recovery class as a
      // stall - a fresh connection over the same history usually succeeds.
      // Shares the stall retry budget (never an unbounded retry loop).
      if (
        (isStallError(e) || isTransientTransportError(e)) &&
        isActive()
      ) {
        const MAX_STALL_RETRIES = 2;
        if (stallRetriesRef.current < MAX_STALL_RETRIES) {
          const outcome = deps.compactSession?.(sessionId) ?? deps.compactActiveSession();
          const compacted = outcome.startsWith("Context compacted");
          const minimal = outcome.includes("already minimal");
          if (compacted || minimal) {
            stallRetriesRef.current += 1;
            // Retry lineage: the discarded partial assistant message + the
            // fact this request was re-issued are otherwise unreconstructable
            // from the persisted transcript (regenerate() drops the partial).
            appendSessionEvent(sessionId, {
              kind: "retry",
              reason: compacted ? "stall-compacted" : "stall-minimal",
              attempt: stallRetriesRef.current,
            });
            const notice = compacted
              ? `${outcome} Retrying automatically.`
              : "Stream stalled — history is already minimal. Retrying with a fresh connection.";
            console.info(
              "[kai] stream stall — auto-recovering (retry " +
                `${stallRetriesRef.current}/${MAX_STALL_RETRIES}):`,
              outcome,
            );
            deps.patchAgentMeta({
              status: "streaming",
              error: null,
              // Visible breadcrumb so the pause reads as recovery, not silence.
              summaryNotice: {
                at: Date.now(),
                text: notice,
              },
            });
            // regenerate() drops the partial assistant message the dead
            // stream left, then re-runs over the (possibly compacted)
            // history. Async + deferred: the SDK's onError is sync — a
            // direct await here would run the retry before the error
            // status is even committed.
            setTimeout(() => {
              void chatRef.current?.regenerate().catch((retryErr) => {
                console.error("[kai] auto-retry failed:", retryErr);
                deps.patchAgentMeta({
                  status: "error",
                  error: resolveErrorDisplay(retryErr),
                });
              });
            }, 0);
            return;
          }
        }
      }

      // ── Render-cascade recovery ────────────────────────────────────────
      // "Minified React error #185" ("Maximum update depth exceeded" in
      // dev builds) is thrown by React's nested-sync-commit limit inside the
      // UI tree while this request streams — the request/provider are
      // healthy. Routing it to the manual error card (the old behavior)
      // killed a healthy run with a message the user cannot act on. Treat
      // it like a stall: ONE regenerate() (drops the orphaned partial and
      // re-runs over the same history). A persistent render loop burns the
      // single-shot budget and lands on the manual card as before.
      if (
        isActive() &&
        (msg.includes("Minified React error #185") ||
          msg.includes("Maximum update depth exceeded"))
      ) {
        const MAX_RENDER_RETRIES = 1;
        if (renderRetriesRef.current < MAX_RENDER_RETRIES) {
          renderRetriesRef.current += 1;
          appendSessionEvent(sessionId, {
            kind: "retry",
            reason: "render-cascade",
            attempt: renderRetriesRef.current,
          });
          console.info(
            "[kai] render cascade (React #185) — auto-recovering " +
              `(${renderRetriesRef.current}/${MAX_RENDER_RETRIES})`,
          );
          deps.patchAgentMeta({
            status: "streaming",
            error: null,
            summaryNotice: {
              at: Date.now(),
              text: "The interface hit an internal update limit mid-stream — retrying automatically.",
            },
          });
          setTimeout(() => {
            void chatRef.current?.regenerate().catch((retryErr) => {
              console.error("[kai] render-cascade retry failed:", retryErr);
              deps.patchAgentMeta({
                status: "error",
                error: resolveErrorDisplay(retryErr),
              });
            });
          }, 0);
          return;
        }
      }

      deps.patchAgentMeta({
        status: "error",
        error: display,
      });
    },
  });
  chatRef.current = chat;
  sessionToolContexts.set(sessionId, toolContext);
  return chat;
}
