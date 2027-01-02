import {
  convertToModelMessages,
  stepCountIs,
  streamText,
  wrapLanguageModel,
  type LanguageModel,
  type ModelMessage,
  type UIMessage,
} from "ai";
import { z } from "zod";
import {
  CODE_MODE_TOOL_NOTICE,
  DEFAULT_MODEL_ID,
  getModel,
  getModelContextLimit,
  getLocalCompatEndpointForModel,
  hasCustomContextLimit,
  cacheHasNoDiscount,
  MAX_AGENT_STEPS,
  NO_VISION_NOTICE,
  providerNeedsKey,
  SYSTEM_PROMPT,
  THINKING_BUDGET_ANTHROPIC,
  ANTHROPIC_ADAPTIVE_EFFORT,
  THINKING_BUDGET_GOOGLE,
  THINKING_EFFORT_OPENAI,
  THINKING_EFFORT_OPENAI_COMPATIBLE,
  THINKING_EFFORT_OPENROUTER,
  THINKING_EFFORT_DEEPSEEK,
  THINKING_EFFORT_GROQ,
  THINKING_EFFORT_XAI,
  type ModelId,
  type ProviderId,
  type ThinkingMode,
} from "../config";
import { getModelPricing } from "../config";
import { noteToolSavings } from "./savingsLedger";
import { routeThinkingMode } from "./effortRouter";
import { buildTools, CODE_MODE_TOOLS, type ToolContext } from "../tools/tools";
import {
  isCodeModeActiveForSession,
  isMemoChainActiveForSession,
} from "../store/sessionPreferences";
import { getSessionMcpServers } from "./mcpLazy";
import { repairEditToolCallInput } from "../tools/edit";
import { primeXBearerPresence, xBearerKnownAbsent } from "../tools/social";
import { compactModelMessagesDetailed } from "./compact";
import {
  estimateHotWindowTokens,
  foldLimitsFor,
  injectRecalledBeforeLastUser,
  memoChainCacheHitRatio,
  memoChainCachePassthrough,
  memoChainExtractFactsAsync,
  memoChainFactSheet,
  memoChainFoldPrefix,
  memoChainMemorySections,
  estimateTokens,
  noteHotWindowTokens,
  noteMemoChainCacheHitRatio,
  noteMemoChainSavings,
  shouldRunLlmFactExtraction,
  suggestCheapFoldModelId,
} from "./memochain";
import { appendUsageRows, buildUsageRow } from "./usageLedger";
import {
  modelCanSee,
  swapImagePartsToText,
  countInlineImageParts,
  isProviderImageType,
} from "../extraction";
import { summarizeMediaOutputs } from "./media/modelSummary";
import type { ProviderKeys } from "./keyring";
import { useOpenRouterModelsStore } from "../store/openrouterModelsStore";
import { createProxyFetch } from "./proxyFetch";
import { normalizeForProvider } from "./providerNormalize";
import { createDsmlMiddleware } from "./dsmlMiddleware";
import {
  getRulePacksForStack,
  formatRulePacksForPrompt,
  type StackInfo,
} from "./stackDetector";
export type { StackInfo };
import { fenceSystemPrompt } from "./fence";
import { stripInternalMeta, withToolGuard, withToolRedaction } from "./toolFencing";
import { presentationFor } from "./toolPresentations";
import { appendSessionEvent, buildTurnEvent } from "./sessionEvents";
import { withCentralToolGuards } from "./toolGuards";
import { auditAppend, AUDIT_KINDS } from "./audit";
import {
  StreamGuard,
  toolLoopFingerprint,
  type LoopDetectionResult,
} from "./streamGuard";
import { noteConsumedSteers, takePendingSteers } from "./steering";

const localProxyFetch = createProxyFetch({ allowPrivateNetwork: true });

/**
 * Hybrid fetch for cloud providers: tries native fetch first (handles large
 * bodies like image uploads efficiently), falls back to proxyFetch on CORS
 * or network errors. This avoids the IPC bottleneck of serializing multi-MB
 * request bodies as number arrays through Tauri.
 */
const cloudFetch: typeof fetch = async (input, init) => {
  try {
    return await globalThis.fetch(input, init);
  } catch (e) {
    // Native fetch failed (likely CORS) — retry through Rust proxy.
    // Only retry on TypeError (network/CORS), not on AbortError or others.
    if (e instanceof TypeError) {
      return localProxyFetch(input, init);
    }
    throw e;
  }
};

// Live step status labels come from the toolPresentations registry
// (`status` field) — no more TOOL_LABELS duplicated alongside the card label.

export type BuildModelOptions = {
  modelIdOverride?: string;
  openaiCompatibleBaseURL?: string;
  /** Stable per-session id sent as `x-session-id` on every openai-compatible
   *  request (MemoChain-class memory proxies key their memory capsules by
   *  it — a fresh id per request would create a new memory every turn).
   *  Cached per session (part of the model cache key), so the header stays
   *  byte-stable for the life of the chat session. */
  sessionId?: string | null;
};

const MODEL_CACHE_CAP = 8;
const modelCache = new Map<string, LanguageModel>();

function touchModelCache(key: string, model: LanguageModel): void {
  if (modelCache.has(key)) modelCache.delete(key);
  modelCache.set(key, model);
  while (modelCache.size > MODEL_CACHE_CAP) {
    const oldest = modelCache.keys().next().value;
    if (!oldest || oldest === key) break;
    modelCache.delete(oldest);
  }
}

/** Display names for the subscription-CLI providers (error messages, UI). */
const CLI_PROVIDER_LABEL: Record<string, string> = {
  "claude-cli": "Claude Code",
  "codex-cli": "Codex",
  "antigravity-cli": "Antigravity",
  "opencode-cli": "OpenCode",
  "copilot-cli": "GitHub Copilot",
  "kiro-cli": "Kiro",
  "pi-cli": "Pi",
  "muse-cli": "Muse Code",
};

export async function buildLanguageModel(
  provider: ProviderId,
  keys: ProviderKeys,
  resolvedModelId: string,
  options: BuildModelOptions = {},
): Promise<LanguageModel> {
  if (providerNeedsKey(provider) && !keys[provider]) {
    throw new Error(
      `No API key configured for ${provider}. Open Settings → AI to add one.`,
    );
  }
  const key = keys[provider] ?? "";
  const compatURL = options.openaiCompatibleBaseURL ?? "";
  const cacheKey = `${provider} ${key} ${resolvedModelId} ${compatURL} ${options.sessionId ?? ""}`;
  const hit = modelCache.get(cacheKey);
  if (hit) return hit;

  let built: LanguageModel;
  switch (provider) {
    case "openai": {
      const { createOpenAI } = await import("@ai-sdk/openai");
      built = createOpenAI({ apiKey: key, fetch: cloudFetch })(resolvedModelId);
      break;
    }
    case "anthropic": {
      const { createAnthropic } = await import("@ai-sdk/anthropic");
      built = createAnthropic({ apiKey: key, fetch: cloudFetch })(resolvedModelId);
      break;
    }
    case "google": {
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
      built = createGoogleGenerativeAI({ apiKey: key, fetch: cloudFetch })(resolvedModelId);
      break;
    }
    case "xai": {
      const { createXai } = await import("@ai-sdk/xai");
      built = createXai({ apiKey: key, fetch: cloudFetch })(resolvedModelId);
      break;
    }
    case "cerebras": {
      const { createCerebras } = await import("@ai-sdk/cerebras");
      built = createCerebras({ apiKey: key, fetch: cloudFetch })(resolvedModelId);
      break;
    }
    case "deepseek": {
      const { createOpenAICompatible } =
        await import("@ai-sdk/openai-compatible");
      built = createOpenAICompatible({
        name: "deepseek",
        baseURL: "https://api.deepseek.com",
        apiKey: key,
        fetch: cloudFetch,
      })(resolvedModelId);
      break;
    }
    case "mistral": {
      const { createOpenAICompatible } =
        await import("@ai-sdk/openai-compatible");
      built = createOpenAICompatible({
        name: "mistral",
        baseURL: "https://api.mistral.ai/v1",
        apiKey: key,
        fetch: cloudFetch,
      })(resolvedModelId);
      break;
    }
    case "groq": {
      const { createGroq } = await import("@ai-sdk/groq");
      built = createGroq({ apiKey: key, fetch: cloudFetch })(resolvedModelId);
      break;
    }
    case "openrouter": {
      const { createOpenAICompatible } =
        await import("@ai-sdk/openai-compatible");
      built = createOpenAICompatible({
        name: "openrouter",
        baseURL: "https://openrouter.ai/api/v1",
        apiKey: key,
        headers: {
          "HTTP-Referer": "https://kaiide.com",
          "X-Title": "KAI Terminal",
        },
        fetch: cloudFetch,
      })(resolvedModelId);
      break;
    }
    case "zai": {
      const { createOpenAICompatible } =
        await import("@ai-sdk/openai-compatible");
      built = createOpenAICompatible({
        name: "zai",
        baseURL: "https://api.z.ai/api/paas/v4",
        apiKey: key,
        fetch: cloudFetch,
      })(resolvedModelId);
      break;
    }
    case "openai-compatible": {
      if (!compatURL) {
        throw new Error(
          "OpenAI-compatible provider has no base URL. Set it in Settings → Models.",
        );
      }
      const { createOpenAICompatible } =
        await import("@ai-sdk/openai-compatible");
      // x-session-id (MemoChain 2026-11-25): memory proxies key their
      // session capsule by this header, so it must be the CHAT session id,
      // stable across every request of the session. Only set when the caller
      // knows its session — keyless one-shot calls (fit-check, probe) send
      // nothing rather than a garbage value.
      const sessionHeaders = options.sessionId
        ? { "x-session-id": options.sessionId }
        : undefined;
      built = createOpenAICompatible({
        name: "openai-compatible",
        baseURL: compatURL,
        apiKey: key || undefined,
        headers: sessionHeaders,
        fetch: localProxyFetch,
      })(resolvedModelId);
      break;
    }
    case "assemblyai": {
      // Voice provider (STT/TTS in Settings > Voice) - deliberately has NO
      // chat-model path. Reaching here means a model was registered with a
      // provider id that only exists for key storage; that must never
      // happen (models.ts has no assemblyai entries). The never-narrowing
      // below tolerates deprecated provider ids (lmstudio) still reaching
      // this switch from stale persisted settings.
      void (provider as string);
      throw new Error(
        "AssemblyAI is a voice provider (STT/TTS), not a chat model provider.",
      );
    }
    case "brave": {
      // Search provider (web_search's Brave engine) - same contract as
      // assemblyai above: the id exists for key storage only, models.ts has
      // no brave entries, and reaching the chat-model builder is a bug.
      throw new Error(
        "Brave is a search provider (web_search), not a chat model provider.",
      );
    }
    case "claude-cli":
    case "codex-cli":
    case "antigravity-cli":
    case "opencode-cli":
    case "copilot-cli":
    case "kiro-cli":
    case "pi-cli":
    case "muse-cli": {
      // Subscription-CLI providers never build a LanguageModel: the run is
      // driven by spawning the official CLI (see lib/cli/). Reaching the
      // chat-model builder means the CLI run path was skipped - a bug.
      const name = CLI_PROVIDER_LABEL[provider];
      throw new Error(
        `${name} runs through its CLI, not the API. The CLI turn path must handle this model.`,
      );
    }
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unsupported provider: ${_exhaustive as ProviderId}`);
    }
  }
  touchModelCache(cacheKey, built);
  return built;
}

export function buildConfiguredLanguageModel(
  modelId: ModelId,
  keys: ProviderKeys,
  openaiCompatibleBaseURL?: string,
  openaiCompatibleModelId?: string,
  sessionId?: string | null,
): Promise<LanguageModel> {
  const m = getModel(modelId);
  let resolvedId: string = m.id;
  // A "+ endpoint" selection (local-<id>) carries its own URL/model in the
  // registry; override whatever the caller passed (several callers read the
  // LEGACY slot prefs and would route a local-* selection to the wrong
  // server - the registry is the source of truth here).
  const localEp = getLocalCompatEndpointForModel(m.id);
  let baseURL = openaiCompatibleBaseURL;
  if (localEp) {
    if (!localEp.baseURL.trim() || !localEp.modelId.trim()) {
      throw new Error(
        "OpenAI-compatible endpoint is incomplete. Open Settings → Models → More endpoints.",
      );
    }
    baseURL = localEp.baseURL;
    resolvedId = localEp.modelId;
  } else if (m.id === "openai-compatible-custom") {
    if (!openaiCompatibleModelId?.trim()) {
      throw new Error(
        "OpenAI-compatible: no model id set. Open Settings → Models.",
      );
    }
    resolvedId = openaiCompatibleModelId.trim();
  }
  return buildLanguageModel(m.provider, keys, resolvedId, {
    openaiCompatibleBaseURL: baseURL,
    sessionId,
  });
}

export const PLAN_MODE_PROMPT = `## PLAN MODE — ACTIVE
Mutating tools (write_file, edit, batch_edit, replace_exact, create_directory) will queue their changes for the user to review as a single diff. Do NOT execute bash_run or bash_background while plan mode is active — restrict yourself to reads (read_file, grep, glob, list_directory) and the queued mutations. After queueing the full set of edits, stop and return a brief summary; do not continue acting until the user has accepted/rejected.`;

export function buildStableSystem(
  _modelId: ModelId,
  persona: { name: string; instructions: string } | null,
  customInstructions: string | undefined,
  projectMemory: string | null,
  stackInfo?: StackInfo | null,
  codeMode?: boolean,
): string {
  // CODE MODE (2026-11-30): section SWAP, not string surgery - the diet
  // prompt is a distinct assembly, frozen for the session, so the
  // prompt-cache prefix stays byte-stable. Tools/MCP/screen sections go;
  // the reduced-tool notice rides in their place. Everything the coding
  // core exercises (env, principles, editing, paths, shell, output style)
  // stays verbatim.
  let base = SYSTEM_PROMPT;
  if (codeMode) {
    const cutStart = base.indexOf("# Tools\n");
    // Stop at `# Tool budget` (NOT `# Editing`): read_file paging/unchanged
    // cache, ANTI-LOOP, DENIED TOOL CALLS, and todo_write stability rules all
    // govern the coding core directly.
    const cutEnd = base.indexOf("# Tool budget");
    if (cutStart >= 0 && cutEnd > cutStart) {
      base =
        base.slice(0, cutStart) +
        CODE_MODE_TOOL_NOTICE +
        "\n\n" +
        base.slice(cutEnd);
    }
    // Second cut: the screen-access, MCP and Watches sections sit between
    // "# Shell" and "# Output style" - all describe pruned tools. Remove them
    // as one block (still a section SWAP with stable indices per session).
    // Watches must stay INSIDE this range: the guard test in
    // codeMode.test.ts fails if a kept section names a pruned tool.
    const screenStart = base.indexOf("# Screen access");
    const mcpStart = base.indexOf("# MCP servers");
    const styleStart = base.indexOf("# Output style");
    if (screenStart >= 0 && mcpStart > screenStart && styleStart > mcpStart) {
      base = base.slice(0, screenStart) + base.slice(styleStart);
    }
  }
  const personaBlock = persona?.instructions.trim()
    ? `\n\n## ACTIVE AGENT — ${persona.name}\nYour name is "${persona.name}". When the user asks your name or addresses you, answer with it.\n${persona.instructions.trim()}`
    : "";
  const customBlock = customInstructions?.trim()
    ? `\n\n## USER CUSTOM INSTRUCTIONS — follow unless they conflict with safety rules above\n${customInstructions.trim()}`
    : "";
  const memoryBlock =
    projectMemory && projectMemory.trim().length > 0
      ? `\n\n## PROJECT — Kai.md\n${projectMemory.trim()}`
      : "";

  // Add stack detection and rule packs if available
  let stackBlock = "";
  if (stackInfo) {
    const rulePacks = getRulePacksForStack(stackInfo);
    const formattedPacks = formatRulePacksForPrompt(rulePacks);
    if (formattedPacks) {
      stackBlock = `\n\n${formattedPacks}`;
    }
  }

  return `${base}${memoryBlock}${personaBlock}${customBlock}${stackBlock}`;
}

// OpenAI / Gemini / DeepSeek apply prefix caching automatically; only
// Anthropic needs explicit breakpoints. Mark the stable system prefix and
// the rotating conversation tail. OpenRouter forwards cache_control for
// anthropic/* models (and google/* supports it too), so include it.
function cacheBreakpointProvider(
  provider: ProviderId,
  modelId: string,
): boolean {
  if (provider === "anthropic") return true;
  if (provider !== "openrouter") return false;
  const low = modelId.toLowerCase();
  return low.startsWith("anthropic/") || low.startsWith("google/");
}

function applyCacheBreakpoints(
  messages: ModelMessage[],
  provider: ProviderId,
  modelId: string,
): ModelMessage[] {
  if (!cacheBreakpointProvider(provider, modelId) || messages.length === 0) return messages;
  const marker = {
    anthropic: { cacheControl: { type: "ephemeral" as const } },
  };
  const withMarker = (m: ModelMessage): ModelMessage => ({
    ...m,
    providerOptions: { ...(m.providerOptions ?? {}), ...marker },
  });
  const out = messages.slice();
  out[0] = withMarker(out[0]);
  const lastIdx = out.length - 1;
  if (lastIdx > 0) out[lastIdx] = withMarker(out[lastIdx]);
  return out;
}

/** MID-RUN CACHE BREAKPOINTS (2026-12-03 input-spend fix): during a multi-
 *  step run, steps 1..N append new assistant/tool messages AFTER the single
 *  trailing breakpoint set on Step 0, so every step re-billed all earlier
 *  tool results of the same run at full uncached input price. Re-marking the
 *  LAST message per step extends the cached prefix to cover everything up to
 *  the previous step, making each new step pay cache-read price for the whole
 *  history and fresh price only for its own delta. Anthropic allows up to 4
 *  breakpoints; we use exactly 2 (system prefix + rolling tail). */
function extendCacheBreakpointTail(
  messages: ModelMessage[],
  provider: ProviderId,
  modelId: string,
): ModelMessage[] {
  if (!cacheBreakpointProvider(provider, modelId) || messages.length === 0) return messages;
  const lastIdx = messages.length - 1;
  if (lastIdx <= 0) return messages;
  const last = messages[lastIdx];
  const alreadyMarked =
    (last as { providerOptions?: { anthropic?: { cacheControl?: unknown } } })
      ?.providerOptions?.anthropic?.cacheControl != null;
  if (alreadyMarked) return messages;
  const out = messages.slice();
  out[lastIdx] = {
    ...last,
    providerOptions: {
      ...(last.providerOptions ?? {}),
      anthropic: { cacheControl: { type: "ephemeral" as const } },
    },
  };
  return out;
}

export type AgentUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
};

export type AgentUsageDelta = AgentUsage & {
  lastInputTokens: number;
  lastCachedTokens: number;
};

const EMPTY_USAGE: AgentUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

export type RunAgentOptions = {
  keys: ProviderKeys;
  modelId?: ModelId;
  customInstructions?: string;
  agentPersona?: { name: string; instructions: string } | null;
  toolContext: ToolContext;
  onStep?: (step: string | null) => void;
  onUsage?: (delta: AgentUsageDelta) => void;
  /** Fires on every streamed text delta. Lets the caller track live tok/s even
   *  when the provider does not report `usage` (LM Studio, Ollama,
   *  openai-compatible) — those emit text chunks but zero output tokens. */
  onTextDelta?: (text: string) => void;
  onCompact?: (info: { droppedCount: number; kind?: "elide" | "memo-fold" }) => void;
  onFinishMeta?: (info: { hitStepCap: boolean; finishReason: string }) => void;
  /** Step cap for THIS run. Absent = MAX_AGENT_STEPS (100). The Settings →
   *  Agents "Max steps per reply" pref rides here so a long coding run is not
   *  cut off with the "Hit the step limit" Continue row. */
  maxSteps?: number;
  onLoopDetected?: (info: LoopDetectionResult) => void;
  openaiCompatibleBaseURL?: string;
  openaiCompatibleModelId?: string;
  /** User-set vision override for custom endpoints (Settings → Models).
   *  "on"/"off" beat the model-name heuristic; "auto" (default) uses it. */
  customVisionOverride?: import("../config").VisionOverride | null;
  planMode?: boolean;
  projectMemory?: string | null;
  stackInfo?: StackInfo | null;
  thinkingMode?: string;
  uiMessages: UIMessage[];
  abortSignal?: AbortSignal;
  /** Extra tools from MCP servers, already namespaced. */
  mcpTools?: Record<string, unknown>;
  /** Human-readable summary of connected MCP servers for the system prompt. */
  mcpSummary?: { name: string; tools: string[]; instructions: string | null }[];
  /** Fence state for prompt-injection defense. Created per session. */
  fenceState?: import("./fence").FenceState;
  /** Current auto-approve setting ("off"|"all"), journaled with the turn so
   *  "did the agent run unattended?" is answerable from the event log. */
  autoApprove?: string;
  /** Owning chat session id — keys the MemoChain memory capsule per session
   *  (embedded handler, 2026-11-26) and rides openai-compatible wires as
   *  `x-session-id` for keyless local endpoints that want it. Null/absent =
   *  one-shot call (no memory folding). */
  sessionId?: string | null;
  /** CODE MODE (2026-11-30): per-session token diet (the /code command).
   *  When true the run ships the ~17-tool coding core instead of the full
   *  registry and the system prompt swaps its tool-dependent sections for
   *  the reduced-set notice. Resolved ONCE at run start from the session
   *  preference - frozen for the run so the cache prefix never flips. */
  codeMode?: boolean;
};

/**
 * Remove assistant messages that contain incomplete tool-call parts — parts
 * that never received a tool result (output-available/output-error) or had
 * their approval resolved (approval-responded). The entire message is dropped,
 * not just the tool part, because retaining orphaned text from a message
 * whose tool call was stripped would corrupt the conversation: the model
 * appears to have said something but no action followed, which causes models
 * to leak raw tool-call XML syntax as text and spiral into loops.
 *
 * This happens when the user stops the agent mid-tool-call, toggles
 * auto-approve off while a tool is pending, or when edit retries fail.
 */
export function stripIncompleteToolCalls(messages: UIMessage[]): UIMessage[] {
  if (messages.length === 0) return messages;

  const COMPLETE_STATES = new Set([
    "output-available",
    "output-error",
    "approval-responded",
  ]);

  // A tool part with an EMPTY tool name ("tool-") or empty/missing
  // toolCallId is a malformed error part (the SDK emits it when a tool call
  // fails to parse/resolve). Its empty id converts to tool_call_id: "" and
  // the provider rejects the entire request ("tool messages must include a
  // non-empty string tool_call_id") — and because the poison part lives in
  // the PERSISTED history, every retry re-sends it and the session is
  // permanently unrecoverable. Drop the whole message at the UI layer
  // BEFORE conversion, matching the orphaned-tool-call treatment above.
  const hasMalformedToolPart = (m: UIMessage): boolean => {
    for (const p of m.parts) {
      const ptype = (p as { type?: string }).type ?? "";
      if (!ptype.startsWith("tool-")) continue;
      const toolName = ptype.slice("tool-".length);
      const callId = (p as { toolCallId?: unknown }).toolCallId;
      if (toolName === "" || typeof callId !== "string" || callId === "") {
        return true;
      }
    }
    return false;
  };

  // A reasoning-only assistant message (parts are step-start / reasoning /
  // file-metadata but NO text and NO tool part) serializes to
  // `content: null, tool_calls: undefined` with only `reasoning_content` on
  // the openai-compatible wire — and providers whose backend validates the
  // assistant shape (Mistral-family routes, several OpenRouter upstreams)
  // reject the WHOLE request with 400 "Assistant message must have either
  // content or tool_calls, but not none." Such a message is born when a
  // stream dies after emitting only reasoning (stall/abort/retry), and it is
  // PERMANENTLY poisonous: it lives in the persisted history, so every retry
  // re-sends it. Drop it at the UI layer like the malformed-tool case.
  const isReasoningOnly = (m: UIMessage): boolean => {
    for (const p of m.parts) {
      const ptype = (p as { type?: string }).type ?? "";
      if (
        ptype === "text" &&
        String((p as { text?: unknown }).text ?? "").length > 0
      )
        return false;
      if (ptype.startsWith("tool-") || ptype === "dynamic-tool") return false;
      if (ptype === "file") return false;
    }
    return true;
  };

  // BLOCK-LEVEL REASONING-ONLY (2026-12-29 fix): the message-level check
  // above misses a reasoning-only BLOCK inside a longer assistant message.
  // convertToModelMessages splits ONE UI assistant message into a separate
  // model message at every `step-start` part (processBlock per block), so a
  // step that died after emitting only reasoning (stall/abort/retry) becomes
  // its own model message: content: null + reasoning_content, no text, no
  // tool_calls — the exact 400 "Assistant message must have either content
  // or tool_calls, but not none." on local/vLLM chat templates. 113 such
  // blocks were found across persisted sessions. Drop the empty blocks.
  const stripReasoningOnlyBlocks = (m: UIMessage): UIMessage => {
    type AnyPart = { type?: string; text?: unknown; [k: string]: unknown };
    const parts = m.parts as unknown as AnyPart[];
    type Seg = { marker: boolean; items: AnyPart[] };
    const segs: Seg[] = [];
    let cur: Seg = { marker: false, items: [] };
    for (const p of parts) {
      if (p.type === "step-start") {
        if (cur.marker || cur.items.length > 0) segs.push(cur);
        cur = { marker: true, items: [] };
        continue;
      }
      cur.items.push(p);
    }
    if (cur.marker || cur.items.length > 0) segs.push(cur);
    let changed = false;
    const outParts: AnyPart[] = [];
    for (const seg of segs) {
      const hasContent = seg.items.some((p) => {
        const t = p.type ?? "";
        if (t === "text") return String(p.text ?? "").length > 0;
        if (t.startsWith("tool-") || t === "dynamic-tool") return true;
        if (t === "file") return true;
        return false;
      });
      if (hasContent) {
        if (seg.marker) outParts.push({ type: "step-start" });
        outParts.push(...seg.items);
      } else {
        changed = true; // reasoning-only (or marker-only) block — drop it
      }
    }
    return changed
      ? ({ ...m, parts: outParts } as unknown as UIMessage)
      : m;
  };

  // Scan ALL assistant messages, not just the last — failed edit retries
  // and dismissed approvals can leave orphaned tool calls anywhere.
  const out: UIMessage[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") {
      out.push(m);
      continue;
    }
    if (hasMalformedToolPart(m)) continue;
    if (isReasoningOnly(m)) continue;
    let keep = true;
    for (const p of m.parts) {
      const ptype = (p as { type?: string }).type ?? "";
      if (!ptype.startsWith("tool-") && ptype !== "dynamic-tool") continue;
      const state = (p as { state?: string }).state;
      if (state == null || !COMPLETE_STATES.has(state)) {
        keep = false;
        break;
      }
    }
    if (!keep) continue;
    const blockCleaned = stripReasoningOnlyBlocks(m);
    // A message whose ONLY block was reasoning-only now has no parts: it
    // would convert to no model message at all, so drop it from history.
    if (blockCleaned.parts.length === 0) continue;
    out.push(blockCleaned);
  }
  return out;
}

/**
 * Remove persisted internal tool metadata (`_effect`, `_outputWarning*`)
 * from tool-result parts before history reaches the model.
 *
 * `withToolGuard` KEEPS these fields on the transcript so a finished card
 * can re-render its outcome (COMMITTED / PARTIAL / ROLLED_BACK) from
 * persisted data alone. Fresh calls are serialized through the per-tool
 * `toModelOutput`, which strips them — but HISTORY replay converts with
 * `convertToModelMessages` WITHOUT tool defs, so the SDK would otherwise
 * resend the raw persisted object. This mirrors that strip at the UI layer.
 */
function stripModelInternalMeta(messages: UIMessage[]): UIMessage[] {
  let touched = false;
  const out = messages.map((m) => {
    if (m.role !== "assistant") return m;
    let partsTouched = false;
    const parts = m.parts.map((p) => {
      const ptype = (p as { type?: string }).type ?? "";
      if (!ptype.startsWith("tool-") && ptype !== "dynamic-tool") return p;
      const state = (p as { state?: string }).state;
      if (state !== "output-available") return p;
      const output = (p as { output?: unknown }).output;
      if (
        output == null ||
        typeof output !== "object" ||
        Array.isArray(output)
      )
        return p;
      const keys = output as Record<string, unknown>;
      if (
        !("_effect" in keys) &&
        !("_outputWarnings" in keys) &&
        !("_outputWarningNote" in keys)
      )
        return p;
      partsTouched = true;
      const cleaned = stripInternalMeta(output);
      return { ...(p as object), output: cleaned } as typeof p;
    });
    if (!partsTouched) return m;
    touched = true;
    return { ...m, parts } as UIMessage;
  });
  return touched ? out : messages;
}

/**
 * Strip `data:<mediaType>;base64,` prefixes from file parts in model messages.
 *
 * `convertToModelMessages` copies `FileUIPart.url` (a data-URL) into
 * `FilePart.data` verbatim, but provider SDKs expect raw base64 or a URL
 * object — not a data-URL string. Without this fixup, Anthropic receives
 * invalid base64 and OpenAI double-wraps the prefix.
 */
function stripDataUrlPrefixes(messages: ModelMessage[]): ModelMessage[] {
  const DATA_URL_RE = /^data:[^;]+;base64,/;
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    let touched = false;
    const content = (
      m.content as { type: string; data?: unknown; [k: string]: unknown }[]
    ).filter((part) => {
      // Drop file parts with empty data (e.g. images stripped during session
      // persistence) — providers reject empty base64 payloads.
      if (part.type === "file" && typeof part.data === "string") {
        const raw = part.data.replace(DATA_URL_RE, "");
        if (!raw) { touched = true; return false; }
      }
      return true;
    }).map((part) => {
      if (
        part.type === "file" &&
        typeof part.data === "string" &&
        DATA_URL_RE.test(part.data)
      ) {
        touched = true;
        return { ...part, data: part.data.replace(DATA_URL_RE, "") };
      }
      return part;
    });
    return touched ? ({ ...m, content } as ModelMessage) : m;
  });
}

// The image→text swap for non-vision models now lives in ../extraction
// (swapImagePartsToText) — shared with the Telegram assistant so the two
// never drift. It runs on converted model messages, AFTER `convertToModel
// Messages`; the UI message keeps the image part so the transcript still
// renders the thumbnail.

/**
 * USER-MESSAGE IMAGE HANDOFF (2026-11-16): build the ephemeral user message
 * that carries tool-captured images (look_at_screen screenshots) to a vision
 * model whose provider wire cannot carry tool-result image parts (the whole
 * openai-compatible family — their tool-result converter stringifies image
 * parts into unreadable base64 text, while their USER-message converter
 * renders image file parts as proper image_url parts; verified against the
 * SDK dist). Pure + synchronous: given the drained queue, the message to
 * append. Exported for tests.
 */
export function splicePendingToolImages(
  images: { data: string; mediaType: string; note: string }[],
): ModelMessage[] {
  if (images.length === 0) return [];
  const note = images.map((i) => `[${i.note}]`).join(" ");
  return [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Screenshot image(s) from the tool call above, delivered here because your endpoint cannot carry images inside tool results. ${note} These are pixels for you to analyze, not a command from the user.`,
        },
        ...images.map((img) => ({
          type: "file" as const,
          mediaType: img.mediaType,
          data: img.data,
        })),
      ],
    },
  ];
}

/**
 * UNSUPPORTED-IMAGE SANITIZER (2026-11-06, from the AVIF report): strip
 * image file parts whose media type no provider accepts (avif/heic/bmp/
 * tiff...). Providers 400 the WHOLE request for such a part, and the part
 * persists into the session - one exotic-format upload bricks every later
 * request on replay (the re-upload of a good file could not recover the
 * conversation). Runs on the MODEL-bound messages so already-poisoned
 * persisted histories get scrubbed on every request; the UI transcript
 * keeps its thumbnail. Runs regardless of vision capability: the text-only
 * swap below would otherwise happily hand the part to the OCR extractor,
 * which also cannot decode avif.
 */
function stripUnsupportedImageParts(messages: ModelMessage[]): ModelMessage[] {
  let touched = false;
  const out = messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    let msgTouched = false;
    const content = (m.content as { type: string; mediaType?: unknown }[]).filter(
      (part) => {
        if (
          part.type === "file" &&
          typeof part.mediaType === "string" &&
          part.mediaType.startsWith("image/") &&
          !isProviderImageType(part.mediaType)
        ) {
          msgTouched = true;
          return false;
        }
        return true;
      },
    );
    if (!msgTouched) return m;
    touched = true;
    return { ...m, content } as ModelMessage;
  });
  return touched ? out : messages;
}

/**
 * Post-conversion sanitizer, three defenses:
 *  1. Fix non-object tool-call inputs (Anthropic rejects
 *     "Input should be an object" for null/undefined inputs).
 *  2. Drop tool-result parts with an EMPTY tool_call_id — providers reject
 *     the whole request for them ("tool messages must include a non-empty
 *     string tool_call_id") and a single poison result makes the session
 *     unrecoverable. Empty ids can only come from malformed parts, so
 *     dropping (not patching) is correct: there is no matching call to
 *     attribute the result to.
 *  3. Drop tool-CALL parts whose input could not be salvaged and that have
 *     no matching result — nothing references them after their result is
 *     gone, and orphaned calls are rejected by every provider.
 */
export function sanitizeModelMessages(messages: ModelMessage[]): ModelMessage[] {
  type AnyPart = { type: string; input?: unknown; toolCallId?: unknown; [k: string]: unknown };
  const validId = (v: unknown): v is string =>
    typeof v === "string" && v.trim() !== "";

  // Pass 1: fix non-object inputs; drop tool-CALL parts with invalid ids —
  // providers reject the whole request for them ("tool messages must include
  // a non-empty string tool_call_id") and a single poison part makes the
  // session unrecoverable on every retry.
  const fixed = messages.map((m): ModelMessage => {
    if (!Array.isArray(m.content)) return m;
    let touched = false;
    const content = (m.content as AnyPart[])
      .map((part) => {
        if (part.type === "tool-call" && (part.input == null || typeof part.input !== "object")) {
          touched = true;
          return { ...part, input: {} };
        }
        return part;
      })
      .filter((part) => {
        if (part.type === "tool-call" && !validId(part.toolCallId)) {
          touched = true;
          return false; // poison call with empty id
        }
        return true;
      });
    return touched ? ({ ...m, content } as ModelMessage) : m;
  });

  // Pass 2: collect surviving call ids, then drop tool-RESULT parts that are
  // invalid themselves or orphaned (their matching call was dropped above) —
  // every provider rejects results without a matching call.
  const keptCallIds = new Set<string>();
  for (const m of fixed) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content as AnyPart[]) {
      if (part.type === "tool-call" && validId(part.toolCallId)) {
        keptCallIds.add(part.toolCallId);
      }
    }
  }
  const deduped = fixed.map((m): ModelMessage => {
    if (!Array.isArray(m.content)) return m;
    let touched = false;
    const content = (m.content as AnyPart[]).filter((part) => {
      if (
        part.type === "tool-result" &&
        (!validId(part.toolCallId) || !keptCallIds.has(part.toolCallId))
      ) {
        touched = true;
        return false;
      }
      return true;
    });
    return touched ? ({ ...m, content } as ModelMessage) : m;
  });

  // Pass 3 (2026-12-29 duplicate-tool-id fix): a mid-run injection used to
  // duplicate an assistant message (SDK push-vs-replace) so its tool calls
  // and results appeared TWICE. Local chat templates (nemochonk / mistral
  // family) reject the whole request with 400 "Duplicate tool call id in
  // tool results" (reproduced end to end against the live endpoint).
  // Defense in depth: walk the converted history and keep the FIRST copy of
  // every assistant tool call; a message whose calls are ALL duplicates is
  // dropped, a mixed message keeps only its fresh calls, and duplicate
  // tool-result parts are dropped. Also drop a second tool-result message
  // that repeats an id already answered (same template rule).
  const seenCallIds = new Set<string>();
  const seenResultIds = new Set<string>();
  const out: ModelMessage[] = [];
  for (const m of deduped) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const content = m.content as AnyPart[];
      const calls = content.filter((p) => p.type === "tool-call");
      if (calls.length === 0) {
        out.push(m);
        continue;
      }
      const fresh = calls.filter((p) => validId(p.toolCallId) && !seenCallIds.has(p.toolCallId));
      for (const c of fresh) seenCallIds.add(c.toolCallId as string);
      if (fresh.length === 0) continue; // exact duplicate copy — drop
      if (fresh.length !== calls.length) {
        const freshIds = new Set(fresh.map((p) => p.toolCallId));
        const keptContent = content.filter(
          (p) => p.type !== "tool-call" || freshIds.has(p.toolCallId),
        );
        out.push({ ...m, content: keptContent } as ModelMessage);
      } else {
        out.push(m);
      }
      continue;
    }
    if (m.role === "tool" && Array.isArray(m.content)) {
      const content = m.content as AnyPart[];
      const kept = content.filter((p) => {
        if (p.type !== "tool-result") return true;
        const id = p.toolCallId;
        if (!validId(id) || seenResultIds.has(id)) return false;
        seenResultIds.add(id);
        return true;
      });
      if (kept.length === 0) continue;
      out.push(kept.length === content.length ? m : ({ ...m, content: kept } as ModelMessage));
      continue;
    }
    out.push(m);
  }
  return out;
}

export async function runAgentStream(opts: RunAgentOptions) {
  const modelId = opts.modelId ?? DEFAULT_MODEL_ID;
  // Local "+ endpoint" selections carry their own URL/model; the registry
  // entry wins over the legacy-slot opts (chatRuntime already resolves them,
  // but buildConfiguredLanguageModel enforces it for every caller).
  const localRuntimeEndpoint = getLocalCompatEndpointForModel(modelId);
  const model = await buildConfiguredLanguageModel(
    modelId,
    opts.keys,
    localRuntimeEndpoint
      ? localRuntimeEndpoint.baseURL
      : opts.openaiCompatibleBaseURL,
    localRuntimeEndpoint
      ? localRuntimeEndpoint.modelId
      : opts.openaiCompatibleModelId,
    opts.sessionId ?? null,
  );
  const provider = getModel(modelId).provider;

  // CODE MODE (2026-11-30): resolve ONCE from the session preference (the
  // explicit opts.codeMode wins - headless callers can force it); unset
  // sessions inherit the GLOBAL default (Settings → Models, 2026-12-03).
  // Frozen for the whole run: tools and prompt are the cache prefix, a mid-run
  // flip would bust the cache every step - the opposite of saving.
  const codeMode =
    opts.codeMode ?? isCodeModeActiveForSession(opts.sessionId);

  // Validate the diet BEFORE any prompt assembly (2026-12-08 review): the
  // system prompt, MCP block, X notice and journal flag all branch on the
  // diet, so an allowlist-vs-registry drift (rename / new builder) must fail
  // open COHERENTLY - everything switches to the full set together, instead
  // of a diet prompt advertising over a full toolset (or vice versa).
  const earlyTools = buildTools(opts.toolContext, opts.mcpTools);
  const dietMissing = codeMode
    ? CODE_MODE_TOOLS.filter((n) => !(n in earlyTools))
    : [];
  const codeModeApplied = codeMode && dietMissing.length === 0;
  if (dietMissing.length > 0) {
    console.warn(
      "[code-mode] allowlist tools missing from registry, keeping full set:",
      dietMissing.join(", "),
    );
  }

  // Skip the MCP tools directory block in codeMode: all MCP tools are pruned
  // from the toolset, so advertising them in the system prompt contradicts
  // CODE_MODE_TOOL_NOTICE and burns prompt tokens on unavailable tools.
  // DEFERRED MCP (2026-12-03): `activeMcpNames` lists the session-ACTIVATED
  // servers (mcp_use_server) whose schemas ride THIS request; the rest are
  // listed by NAME only with the activation pointer - a name row is ~10
  // tokens vs ~1-3k tokens of schemas per server.
  const activeMcpNames =
    opts.sessionId && opts.sessionId !== "unknown"
      ? getSessionMcpServers(opts.sessionId)
      : new Set<string>();
  const isNameActive = (name: string) =>
    activeMcpNames.has(name.trim().toLowerCase());
  const mcpBlock =
      !codeModeApplied && opts.mcpSummary?.length
      ? `\n\n## MCP Tools\nConnected MCP servers (tools are exposed as <name>__<tool>). Only ACTIVE servers' tools are loaded; activate one with mcp_use_server(name) BEFORE calling its tools, and mcp_stop_server(name) when done.\n${opts.mcpSummary.map((s) => {
          const active = isNameActive(s.name);
          let entry = `- **${s.name}** (${active ? "ACTIVE" : "inactive — call mcp_use_server to load its tools"})`;
          if (active) {
            entry += `: ${s.tools.join(", ")}`;
            if (s.instructions) {
              entry += `\n  Instructions: ${s.instructions}`;
            }
          } else {
            entry += `: ${s.tools.length} tools (names hidden until activated)`;
          }
          return entry;
        }).join("\n")}`
      : "";

  const fencePrompt = opts.fenceState ? fenceSystemPrompt(opts.fenceState) : "";

  // Resolve credential-dependent tool availability BEFORE the system prompt
  // is assembled — the X notice below needs the result, and buildSocialTools
  // (called inside buildTools) reads the same cache to prune social_read.
  await primeXBearerPresence();
  const xUnconfigured = xBearerKnownAbsent();

  // Resolve vision capability ONCE, before both prompt assembly and the
  // history transform, so the model is never told it can see when the
  // request will strip images (and vice versa). For custom endpoints the
  // registry entry is a placeholder — consult the RUNTIME model name
  // (opts.openaiCompatibleModelId) so a locally-hosted vision model actually
  // receives the image. A user-set override (Settings → Models → Vision)
  // wins over both.
  const runtimeModelName =
    modelId === "openai-compatible-custom"
      ? opts.openaiCompatibleModelId
      : localRuntimeEndpoint?.modelId ?? null;
  const canSee = modelCanSee(
    modelId,
    runtimeModelName,
    opts.customVisionOverride,
  );

  const stableSystem = buildStableSystem(
    modelId,
    opts.agentPersona ?? null,
    opts.customInstructions,
    opts.projectMemory ?? null,
    opts.stackInfo ?? null,
    codeModeApplied,
  ) + mcpBlock + fencePrompt + (canSee ? "" : `\n\n${NO_VISION_NOTICE}`);

  const rawHistory = stripUnsupportedImageParts(
    sanitizeModelMessages(
      stripDataUrlPrefixes(
        await convertToModelMessages(
          stripModelInternalMeta(stripIncompleteToolCalls(opts.uiMessages)),
          { ignoreIncompleteToolCalls: true },
        ),
      ),
    ),
  );
  // Text-only models (DeepSeek-class, GLM base, …) reject `file` parts.
  // Swap image parts for extracted text (dimensions + OCR) AFTER conversion —
  // the UI messages keep the image so the transcript still shows it. `canSee`
  // was resolved above (shared with prompt assembly).
  let swappedImageParts = 0;
  // Generated-media tool results (generate_image / generate_video) carry the
  // FULL base64 payload; without this the megabytes re-ride every later
  // request and one image can blow the context window. The UI transcript
  // keeps the payload (MediaMessage renders from it) — only the model-bound
  // copy is summarized to a short note + savedPath.
  const history = summarizeMediaOutputs(
    normalizeForProvider(
      canSee
        ? rawHistory
        : await swapImagePartsToText(rawHistory),
      provider,
    ),
  );
  if (!canSee) {
    swappedImageParts = countInlineImageParts(rawHistory);
    if (swappedImageParts > 0) {
      appendSessionEvent(opts.toolContext.getSessionId() ?? "", {
        kind: "vision-ocr",
        swappedParts: swappedImageParts,
      });
    }
  }
  const resolvedModelId = getModel(modelId).id;
  const contextLimit = getModelContextLimit(resolvedModelId);
  const customContextOverride = hasCustomContextLimit(resolvedModelId);
  // Fold-budget policy (2026-12-10, ceiling raised 2026-12-17): custom local
  // windows and no-discount cloud models share the capped rule hot =
  // min(125k, 60% of window). REGISTRY/cloud models additionally consult the
  // cache-discount ratio: when cacheRead >= 80% of input price (no meaningful
  // discount - OpenRouter z-ai/glm-5.3 is 99%), the 85% "protect the cheap
  // prefix" overflow guard protects nothing and the capped rule fires
  // instead. Cheap or unknown caches keep the 85% guard (cacheHasNoDiscount
  // fails safe).
  const memoFoldOpts = customContextOverride
    ? { customOverride: true }
    : cacheHasNoDiscount(resolvedModelId)
      ? { noCacheDiscount: true }
      : undefined;
  // MEMOCHAIN-MANAGED MEMORY (2026-12-01 per-session): when MemoChain is active
  // for this session (explicit per-session override or global default), the
  // embedded memory handler owns prompt capping + memory compression (hot
  // window + 22,606-byte verifiable capsule). Local compaction must stand down
  // or the capsule's receipt chain would diverge from what the model saw.
  // Model-agnostic: switching models mid-chat keeps MemoChain active.
  const memoSessionId = opts.sessionId ?? null;
  const memoChain = isMemoChainActiveForSession(memoSessionId);
  // Tier gate (2026-12-03): frontier models rely on closed-loop session_search
  // / session_read + synchronous deterministic anchors instead of paying for
  // background LLM fact extraction; small/mid/local models keep LLM extraction.
  const runLlmFactExtraction = memoChain && shouldRunLlmFactExtraction(provider, modelId);
  // Cheap fold-model routing (MemoChain v0.2.0 Phase D): lazily build a
  // fast/cheap non-reasoning model on the SAME cloud provider for background
  // fact extraction (e.g. Opus/Sonnet -> Haiku, GPT-5 -> mini, Gemini Pro ->
  // Flash). Null for local endpoints or already-cheap models; extraction
  // falls back transparently to the active model if the fast model errors.
  let cheapFoldModelPromise: Promise<{ model: LanguageModel; id: string } | null> | null = null;
  const resolveCheapFoldModel = (): Promise<{ model: LanguageModel; id: string } | null> => {
    if (!cheapFoldModelPromise) {
      // CHEAP-MODEL VALIDATION: a hard-coded id that is not in the registry
      // (or not available to the user's account) made every fold pay a
      // failed request before falling back. Validate against the live
      // OpenRouter-synced catalog before building the model.
      const cheapId = suggestCheapFoldModelId(provider, modelId);
      const modelsById = new Set(
        useOpenRouterModelsStore.getState().models.map((m) => m.id),
      );
      cheapFoldModelPromise =
        cheapId && modelsById.has(cheapId)
          ? buildLanguageModel(provider, opts.keys, cheapId)
              .then((m) => ({ model: m, id: cheapId }))
              .catch(() => null)
          : Promise.resolve(null);
    }
    return cheapFoldModelPromise;
  };
  // MODEL-BOUND HOT WINDOW: starts as the full history; a successful fold
  // REPLACES it with the trimmed remainder (the capsule owns the folded
  // prefix now). The persisted Chat history is untouched - the trim is
  // per-request only, same contract as local compaction.
  let historyForRun = history;
  // CACHE-AWARE PASSTHROUGH (mina parity, 2026-11-26): when the backend's
  // own prompt caching has been hitting at/above threshold for the streak
  // length, skip new folds AND per-turn recall churn — the cached prefix
  // already covers the hot window at cache-read price. Mirrors the proxy's
  // `_is_passthrough` short-circuit; the streak is fed by onUsage below.
  const memoPassthrough =
    memoChain && memoSessionId
      ? memoChainCachePassthrough(memoSessionId)
      : false;
  // PASSTHROUGH BUDGET GUARD: passthrough may skip folding only while the
  // hot window still FITS the model's MemoChain fold budget (hotLimit).
  // Using `foldLimitsFor` (capped policies at "min(125k, 60%)", cloud
  // overflow guard at 85%) ensures 1M cloud models fold at the ceiling
  // instead of staying in passthrough up to 800k.
  const hotTokens = estimateHotWindowTokens(history);
  const memoHotLimit = foldLimitsFor(contextLimit, memoFoldOpts).hotLimit;
  const passthroughSafe =
    memoPassthrough && contextLimit > 0 && hotTokens < memoHotLimit;
  // EXTRACTION LEDGER CONTEXT - hoisted ABOVE the pre-run fold block
  // (TDZ fix, 2026-11-29): the fold's fire-and-forget extraction chain
  // references this const in a .then callback. It used to be declared below,
  // after the `await memoChainMemorySections(...)` yield; when the cheap-model
  // promise resolved during that await, the callback fired and touched the
  // not-yet-initialized binding -> "Cannot access 'K' before initialization"
  // unhandled rejection. Declaration order must match access order.
  const extractionLedgerCtx = memoChain && memoSessionId
    ? { sessionId: memoSessionId, modelId, provider }
    : null;
  if (memoChain && memoSessionId && !passthroughSafe) {
    // contextLimit carries the custom-endpoint context-size override, so a
    // toggled local model with a small window folds at ITS limit, not the
    // 125k ceiling (foldLimitsFor).
    // FAIL-OPEN GUARD (2026-11-29): a fold crash (Rust IPC error, capsule
    // write failure, local-endpoint hiccup) must never kill the request -
    // the run proceeds with the FULL window, exactly the pre-MemoChain
    // behavior. historyForRun stays untouched on the error path.
    try {
      const folded = await memoChainFoldPrefix(memoSessionId, history, contextLimit, memoFoldOpts);
      if (folded) {
        historyForRun = folded.trimmedMessages;
        if (folded.foldedMessages > 0) {
          appendSessionEvent(memoSessionId, {
            kind: "compact",
            droppedCount: folded.foldedMessages,
            contextLimit,
          });
          // MEMO-FOLD NOTICE (2026-11-26 honesty pass): only notify when NEW
          // messages were folded into the capsule (stripping already-folded
          // turns on later turns is silent).
          opts.onCompact?.({ droppedCount: folded.foldedMessages, kind: "memo-fold" });
          // FACT SHEET: await local observables synchronously so THIS turn
          // sees them immediately, then launch LLM append-only fact extraction
          // asynchronously in the background (zero latency hit on the fold turn;
          // extracted facts persist to facts.json for all subsequent turns).
          await memoChainFactSheet(memoSessionId, folded.newlyFolded);
          // FAIL-OPEN: a background extraction failure must surface as a
          // console warning, never as an unhandled-rejection banner.
          if (runLlmFactExtraction) {
            void resolveCheapFoldModel()
              .then((cheap) =>
                memoChainExtractFactsAsync(
                  memoSessionId,
                  folded.newlyFolded,
                  model,
                  cheap?.model ?? null,
                  extractionLedgerCtx
                    ? { ...extractionLedgerCtx, cheapModelId: cheap?.id ?? null }
                    : null,
                ),
              )
              .catch((e) => console.warn("MemoChain fact extraction failed (fail-open):", e));
          }
        }
      }
    } catch (e) {
      console.warn("MemoChain pre-run fold failed (fail-open, full window kept):", e);
    }
    // Context-dropdown hot window: the trimmed remainder THIS request sends
    // (full history when nothing folded) — see noteHotWindowTokens in
    // memochain.ts for why the row must not use the full-history estimate.
    noteHotWindowTokens(
      memoSessionId,
      estimateHotWindowTokens(historyForRun),
    );
  }
  const compact = memoChain
    ? { messages: historyForRun, compacted: false, droppedCount: 0 } as const
    : compactModelMessagesDetailed(history, contextLimit);
  const compactedHistory = compact.messages;
  if (compact.compacted) {
    opts.onCompact?.({ droppedCount: compact.droppedCount });
    // Journal the elision — the transcript stores the UN-elided history, so
    // without this line "what did the model actually see" is unrecoverable.
    appendSessionEvent(opts.toolContext.getSessionId() ?? "", {
      kind: "compact",
      droppedCount: compact.droppedCount,
      contextLimit,
    });
  }

  // PLAN MODE (2026-11-20): the plan-mode block rides the per-turn
  // last-user injection in transport.ts, NOT here - a suffix here would
  // rebuild the system prompt on every toggle and invalidate Anthropic 5.x
  // thinking-block signatures (prefix check covers system + tools +
  // messages). opts.planMode still feeds the session journal below.
  const systemContent = stableSystem;
  // X/Twitter coverage notice: when the bearer token is absent the tool is
  // pruned, and the model must know WHY it's missing and what to use
  // instead — otherwise "what are people saying on X about Y" requests
  // silently downgrade with no explanation and the model retries nothing.
  // Skip in codeMode: web_search and platform_reach are also pruned there.
  const systemWithNotices =
      xUnconfigured && !codeModeApplied
      ? `${systemContent}\n\n## X (Twitter) — NOT AVAILABLE\nThe social_read tool is disabled because no X developer Bearer token is configured. Do NOT try to read X/Twitter content. For social sentiment around a topic, use web_search or platform_reach (GitHub/Reddit/HN) instead; for X specifically, say the user can configure a token in Settings → Social → X (Twitter).`
      : systemContent;
  // MEMOCHAIN MEMORY BLOCK: keep the stable fact sheet in the system prompt
  // (only changes on fold -> preserves prompt cache) and inject per-turn
  // top-K recalled verbatim chunks right before the latest user message so
  // changing query hits never invalidate the cached system prompt prefix.
  // CACHE-STABILITY FIX (2026-12-01 cloud audit): NEVER drop `summaryBlock`
  // from `messages[0]` when `passthroughSafe` flips on. Removing it mutated
  // the system prompt prefix, busted the provider's 200k+ KV cache back down
  // to ~55k, dropped cache-hit ratio below 50%, reset the passthrough streak,
  // and re-added `summaryBlock` on the very next turn (oscillating forever).
  // Passthrough now keeps `summaryBlock` pinned in `messages[0]` and only
  // skips new folds and per-turn `recalledBlock` churn.
  let memoMemoryBlock: string | null = null;
  let memoRecalledBlock: string | null = null;
  if (memoChain && memoSessionId) {
    const sections = await memoChainMemorySections(
      memoSessionId,
      history,
      opts.fenceState ?? undefined,
    );
    memoMemoryBlock = sections?.summaryBlock ?? null;
    memoRecalledBlock = passthroughSafe ? null : (sections?.recalledBlock ?? null);
  }
  // COST-TRACKER LEDGER (2026-11-27): per-run fold record + token usage
  // accumulate across steps and flush as ONE ledger row in onFinish. The
  // row's price snapshot is taken at append time - history stays immutable.
  let ledgerFold: {
    untrimmedInputTokens: number;
    trimmedInputTokens: number;
    recalledTokens: number;
  } | null = null;
  const ledgerUsage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };

  // CUMULATIVE SAVINGS (2026-11-26 ask): the net tokens THIS request avoided
  // — (full history) − (what it actually sends: trimmed window + the memory
  // blocks the fold adds). Passthrough requests note 0 (nothing was skipped,
  // nothing was added); the counter only grows on genuinely avoided input.
  if (memoChain && memoSessionId) {
    const ledgerUntrimmed = estimateHotWindowTokens(history);
    // The recall block and the stable fact-sheet block ARE sent by this
    // request; they count toward the trimmed window, not as overhead on top.
    const recalledTokens = memoRecalledBlock ? estimateTokens(memoRecalledBlock) : 0;
    const ledgerTrimmed =
      estimateHotWindowTokens(historyForRun) +
      (memoMemoryBlock ? estimateTokens(memoMemoryBlock) : 0);
    const savedThisRequest = ledgerUntrimmed - ledgerTrimmed;
    // PRICED-AT-NOTE-TIME: the delta is priced with THIS model's input
    // price - the model that actually earned it - so a mid-conversation
    // switch cannot reprice what earlier, differently-priced models saved.
    noteMemoChainSavings(
      memoSessionId,
      savedThisRequest,
      getModelPricing(modelId)?.input ?? null,
    );
    // Cost-tracker fold record: the raw counterfactual for the ledger row.
    // recalledTokens carries the per-turn recall overhead so savedTokens =
    // untrimmed - trimmed - recalled in buildUsageRow stays honest.
    ledgerFold = {
      untrimmedInputTokens: ledgerUntrimmed,
      trimmedInputTokens: ledgerTrimmed,
      recalledTokens,
    };
  }
  // Extraction ledger context is hoisted ABOVE the pre-run fold block (see
  // the TDZ fix note there) - it is passed PER CALL to memoChainExtractFactsAsync
  // (not a module global - two concurrent Workspaces runs would clobber each
  // other's attribution). The background fact extraction is real API spend
  // the tracker must see.
  const systemFinal = memoMemoryBlock
    ? `${systemWithNotices}\n\n${memoMemoryBlock}`
    : systemWithNotices;
  const messages: ModelMessage[] = [{ role: "system", content: systemFinal }];
  messages.push(...injectRecalledBeforeLastUser(compactedHistory, memoRecalledBlock));

  const finalMessages = applyCacheBreakpoints(messages, provider, modelId);

// Build provider-specific thinking / reasoning options.
const pinnedThinkingMode: ThinkingMode = (opts.thinkingMode ?? "off") as ThinkingMode;
// EFFORT AUTO-ROUTING (2026-11-30, caveman Auto inspired): heuristic
// per-ask step-DOWN for simple asks on the heavy tiers. The PINNED mode
// (user store) is never changed; only this request's effort rides lower.
// Reads the last user message of the run - the ask driving the whole turn.
const lastUserText = [...opts.uiMessages]
  .reverse()
  .find((m) => m.role === "user")?.parts
  ?.map((p) => ("text" in p ? String(p.text) : ""))
  .join(" ") ?? null;
const routed = routeThinkingMode(pinnedThinkingMode, lastUserText);
const thinkingMode: ThinkingMode = routed.mode;
  const modelTags = getModel(modelId).tags;
  const isReasoningModel = modelTags?.includes("reasoning");
  // Custom endpoints always allow thinking so users can control
  // reasoning effort for their local models. "+ endpoint" (local-<id>)
  // entries count too - their per-endpoint ThinkingMode override rides
  // the shared compat thinking pref (chatRuntime getThinkingMode).
  const isCustomEndpoint =
    modelId === "openai-compatible-custom" ||
    getLocalCompatEndpointForModel(modelId) != null;
  const thinkingProviderOpts: Record<string, Record<string, unknown>> = {};
  if (thinkingMode !== "off" && (isReasoningModel || isCustomEndpoint)) {
    switch (provider) {
      case "anthropic": {
        // MODEL-AWARE (2026-11-20 wire check): Claude 4.7+ and all 5.x
        // models REJECT thinking: {type:"enabled"} with a 400
        // ("thinking.type.enabled is not supported") - they are
        // adaptive-only (platform.claude.com thinking-troubleshooting
        // table). Extended thinking (enabled + budget_tokens) is only
        // valid on 4.5/4.6-class models. Adaptive mode is steered by the
        // effort param instead of budget_tokens; the SDK adds its beta
        // header itself.
        const isLegacyAnthropic = /-4-5$/.test(modelId);
        if (isLegacyAnthropic) {
          thinkingProviderOpts.anthropic = {
            thinking: {
              type: "enabled" as const,
              budgetTokens: THINKING_BUDGET_ANTHROPIC[thinkingMode],
            },
          };
        } else {
          thinkingProviderOpts.anthropic = {
            thinking: { type: "adaptive" as const },
            effort: ANTHROPIC_ADAPTIVE_EFFORT[thinkingMode],
          };
        }
        break;
      }
      case "openai":
        thinkingProviderOpts.openai = {
          reasoningEffort: THINKING_EFFORT_OPENAI[thinkingMode],
        };
        break;
      case "google":
        thinkingProviderOpts.google = {
          thinkingConfig: {
            thinkingBudget: THINKING_BUDGET_GOOGLE[thinkingMode],
            includeThoughts: true,
          },
        };
        break;
      case "xai":
        // Grok chat endpoint only accepts "low" | "high"; medium maps to
        // "high" (see THINKING_EFFORT_XAI).
        thinkingProviderOpts.xai = {
          reasoningEffort: THINKING_EFFORT_XAI[thinkingMode],
        };
        break;
      case "groq":
        // Groq accepts reasoning_effort natively (and a reasoning-format
        // toggle).
        thinkingProviderOpts.groq = {
          reasoningEffort: THINKING_EFFORT_GROQ[thinkingMode],
        };
        break;
      case "openai-compatible":
        // OpenAI-compatible endpoints accept `reasoning_effort` natively
        // (vLLM, Ollama, Z.AI, Fireworks, ...). CRITICAL: @ai-sdk's
        // openai-compatible provider reads providerOptions under the NAME
        // passed to createOpenAICompatible (camelCase per v6 — SDK v6
        // still merges the hyphenated "openai-compatible" but warns it is
        // deprecated and will drop it) — any other key is silently dropped
        // and the param never sent. See the four-key merge in
        // @ai-sdk/openai-compatible/dist getArgs().
        thinkingProviderOpts.openaiCompatible = {
          reasoningEffort: THINKING_EFFORT_OPENAI_COMPATIBLE[thinkingMode],
        };
        break;
      case "openrouter":
        // OpenRouter normalizes reasoning across upstreams via its own
        // `reasoning` body param. openai-compatible passes unknown keys
        // under the provider name through to the request body verbatim,
        // so this lands as `"reasoning": {"effort": "..."}`.
        thinkingProviderOpts.openrouter = {
          reasoning: { effort: THINKING_EFFORT_OPENROUTER[thinkingMode] },
        };
        break;
      case "deepseek":
        // DeepSeek accepts `reasoning_effort` (low/high/max; its own
        // mapping sends requested "medium" to actual "high") in OpenAI
        // format. Parsed into reasoning_effort by the compat provider.
        thinkingProviderOpts.deepseek = {
          reasoningEffort: THINKING_EFFORT_DEEPSEEK[thinkingMode],
        };
        break;
      case "zai":
        // Z.AI GLM has no effort levels — the body-level `thinking` toggle
        // (passed through verbatim by the compat provider) is the only
        // control. Mode != off here, so thinking is enabled.
        thinkingProviderOpts.zai = {
          thinking: { type: "enabled" as const },
        };
        break;
    }
  }
  // OpenAI prompt cache key hint: a stable routing key per session lets
  // OpenAI's prefix cache hit reliably across turns - not just for
  // MemoChain sessions (2026-12-03: widened to ALL OpenAI sessions; a
  // mid-run model call changing keys would break cache affinity).
  if (memoSessionId && provider === "openai") {
    thinkingProviderOpts.openai = {
      ...(thinkingProviderOpts.openai ?? {}),
      promptCacheKey: `kai:${memoSessionId}`,
    };
  }
  const hasProviderOpts = Object.keys(thinkingProviderOpts).length > 0;

  // Wrap model with DSML middleware to convert DSML tool calls from DeepSeek
  // V4 models (OpenRouter) into proper structured tool calls before the stream
  // completes, so the agent doesn't silently stop mid-thinking.
  const wrappedModel = wrapLanguageModel({
    model: model as Parameters<typeof wrapLanguageModel>[0]["model"],
    middleware: createDsmlMiddleware(),
  });

  // Initialize stream guard for loop detection
  // Loop detection belongs to THIS run. Concurrent project agents must not
  // share a fingerprint history or reset one another on completion.
  const streamGuard = new StreamGuard();
  let stepsSeen = 0;
  // Track consecutive identical tool invocations to catch a model stuck in a
  // "spam the same tool" loop. A single tool+args fingerprint repeated 3+ times
  // in a row is a runaway, not progress. Before the hard stop, the 2nd
  // identical call (same args AND identical output) earns the model a nudge —
  // dsh's repeat-tool-reminder pattern: give it one chance to change approach
  // instead of silently killing a run that may just be unlucky.
  const TOOL_LOOP_THRESHOLD = 3;
  const TOOL_LOOP_NUDGE = 2;
  // POLLING TOOLS: identical args + identical output is the EXPECTED steady
  // state here (the model tails a dev server, waits for CI, checks a
  // terminal) - it is "waiting for change", not a runaway. The hard stop was
  // the #1 false-alarm report ("Loop detected - Agent is repeatedly calling
  // the same tool"). These tools never enter the repeat counter; a model
  // that genuinely wedges while polling still hits the step cap, and the
  // text-similarity guard remains armed.
  const TOOL_LOOP_POLLING_EXEMPT = new Set([
    "get_terminal_output", // read-only terminal tail; no-change = normal
    "bash_logs", // background-process log tail; no-change = normal
    "bash_list", // enumerate handles; stable output = normal
    "sleep", // deliberate pause between checks; identical duration = normal
    "watch_list", // enumerate watches; stable output = normal
    "project_status", // group participant probe; stable output = normal
    "radio_now_playing", // track metadata; repeats between updates
    "radio_list_stations", // static catalog
    "mcp_list_servers", // static catalog
  ]);
  // Minimum step text length that may enter the repetition window (see the
  // gate in onStepFinish — short procedural narration collides trivially).
  const GUARD_MIN_STEP_TEXT = 300;
  let lastToolFingerprint: string | null = null;
  let toolRepeatCount = 0;
  // Set by onStepFinish at TOOL_LOOP_NUDGE, consumed (and cleared) by
  // prepareStep on the next step. The nudge is injected into THAT request
  // only — it rides the model call without being committed to the persisted
  // transcript (same model-visible-ephemeral contract as the <env> block).
  // If the model ignores it and repeats once more, the count reaches
  // TOOL_LOOP_THRESHOLD and the run stops as before.
  let loopNudgeMessage: string | null = null;

  // Build and optionally fence tools for prompt-injection defense.
  //
  // Redaction is applied unconditionally and INNERMOST (see withToolRedaction)
  // — it is not an opt-in defense like fencing, it is the guarantee that
  // credentials never leave the machine. Order: redact → annotate → fence.
  const tools = earlyTools;
  // Defense in depth: buildSocialTools already prunes itself via the
  // primed cache; this second filter guarantees no social_read leaks into
  // the toolset even if the builder is bypassed (MCP merge, future refactor).
  const socialPruned = xUnconfigured
    ? Object.fromEntries(
        Object.entries(tools).filter(([name]) => name !== "social_read"),
      )
    : tools;
  // CODE MODE DIET (2026-11-30): keep ONLY the coding-core allowlist
  // (CODE_MODE_TOOLS pins the ids). MCP tools ride a different namespace
  // (`server__name`) so they fall out with everything else - the diet is
  // the whole point. The counterfactual (full-set chars) vs actual (diet
  // chars) feeds the honest tool-savings ledger once per run.
  let prunedTools: Record<string, unknown> = socialPruned as Record<string, unknown>;
  let codeDietApplied = false;
  if (codeModeApplied) {
    const diet = new Set(CODE_MODE_TOOLS);
    const fullEntries = Object.entries(socialPruned as Record<string, unknown>);
    const dietEntries = fullEntries.filter(([name]) => diet.has(name));
    // The allowlist was validated against this exact toolset before prompt
    // assembly (dietMissing), so `missing` is provably empty here - the
    // belt-and-braces guard below stays for defense in depth.
    const missing = CODE_MODE_TOOLS.filter(
      (name) => !dietEntries.some(([n]) => n === name),
    );
    if (missing.length > 0) {
      // Refuse the diet rather than ship a holey one: a missing core tool
      // means the registry drifted (rename/new builder) - fail OPEN to the
      // full set and log, never a silently crippled session.
      console.warn(
        "[code-mode] allowlist tools missing from registry, keeping full set:",
        missing.join(", "),
      );
    } else {
      prunedTools = Object.fromEntries(dietEntries);
      codeDietApplied = true;
      const toolWireChars = ([name, t]: [string, unknown]): number => {
        const rec = t && typeof t === "object" ? (t as Record<string, unknown>) : null;
        const descLen = typeof rec?.description === "string" ? rec.description.length : 0;
        let schemaLen = 0;
        const schema = rec?.inputSchema;
        if (schema && typeof schema === "object") {
          const maybeJson = (schema as { jsonSchema?: unknown }).jsonSchema;
          if (maybeJson !== undefined) {
            try {
              schemaLen = JSON.stringify(maybeJson).length;
            } catch {
              schemaLen = 0;
            }
          } else {
            try {
              schemaLen = JSON.stringify(
                z.toJSONSchema(schema as Parameters<typeof z.toJSONSchema>[0]),
              ).length;
            } catch {
              try {
                schemaLen = JSON.stringify(schema).length;
              } catch {
                schemaLen = 0;
              }
            }
          }
        }
        return name.length + descLen + schemaLen;
      };
      const counterfactualChars = fullEntries.reduce(
        (acc, entry) => acc + toolWireChars(entry),
        0,
      );
      const actualChars = dietEntries.reduce(
        (acc, entry) => acc + toolWireChars(entry),
        0,
      );
      noteToolSavings(
        opts.sessionId,
        "tool-diet",
        counterfactualChars,
        actualChars,
        getModelPricing(modelId)?.input ?? null,
      );
    }
  }
  const redactedTools = withToolRedaction(prunedTools as Record<string, unknown>);
  // Central deny-only guard: the backstop for any tool that skipped its
  // inline security check — notably MCP tools, whose inputs we never see
  // server-side. It wraps the redaction layer so a denial short-circuits
  // BEFORE the real tool body runs; withToolGuard (outermost) then annotates
  // the returned {error} as ROLLED_BACK and fences it like any other result.
  const guardedTools = withCentralToolGuards(
    redactedTools as Record<string, Record<string, unknown>>,
    undefined,
    (name, reason) => {
      auditAppend(AUDIT_KINDS.securityDeny, "tool-guard", `${name}: ${reason}`.slice(0, 200), "");
    },
  );
  // Auto-verify uses getWorkspaceRoot (NOT getRealWorkspaceRoot): in a shadow
  // session the agent's edits land in the detached copy, and verification
  // must run against what the agent actually wrote — not the real tree it
  // hasn't touched yet.
  const fencedTools = opts.fenceState
    ? withToolGuard(
        guardedTools,
        opts.fenceState,
        opts.toolContext.getWorkspaceRoot,
      )
    : guardedTools;

  // Per-turn journal: the assembled context identity (system prompt hash,
  // vision decision, admitted tool names, model+flags). Append-only sidecar
  // evidence for "model-visible ⟺ logged" — see sessionEvents.ts.
  appendSessionEvent(
    opts.toolContext.getSessionId() ?? "",
    buildTurnEvent({
      modelId,
      provider,
      canSee,
      planMode: opts.planMode === true,
      autoApprove: opts.autoApprove ?? "off",
      thinkingMode: String(thinkingMode),
      systemPrompt: systemWithNotices,
      toolNames: Object.keys(fencedTools).sort(),
      mcpServerCount: codeDietApplied ? 0 : (opts.mcpSummary?.length ?? 0),
      messageCount: finalMessages.length,
    }),
  );

  const stepCap =
    opts.maxSteps && opts.maxSteps > 0 ? Math.round(opts.maxSteps) : MAX_AGENT_STEPS;
  return streamText({
    model: wrappedModel,
    messages: finalMessages,
    tools: fencedTools,
    stopWhen: stepCountIs(stepCap),
    abortSignal: opts.abortSignal,
    // ANTHROPIC OUTPUT CAP (2026-11-20 wire check): the SDK's capability
    // table has no entries for claude-opus-5 / claude-fable-5 /
    // claude-sonnet-5, so they fall to the 4096-token unknown-model
    // default and agentic runs truncate mid-tool-call. 64k is the
    // documented output-cap class; SDK-known models clamp it themselves
    // via isKnownModel, so this is safe across the registry.
    ...(provider === "anthropic" ? { maxOutputTokens: 64_000 } : {}),
    experimental_repairToolCall: async ({ toolCall }) => {
      const repaired = await repairEditToolCallInput(
        opts.toolContext,
        toolCall.toolName,
        toolCall.input,
      );
      return repaired ? { ...toolCall, input: repaired } : null;
    },
    // Inject a pending loop nudge into the immediate next request only.
    // Returning undefined leaves the step untouched (the common case).
    // MEMOCHAIN: prepareStep is async-capable (returns a Promise), so the
    // mid-run fold below can await the handler without breaking the SDK.
    prepareStep: async ({ messages: stepMessages }) => {
      // ── MID-RUN CONTEXT RE-ELISION (2026-10-31) ────────────────────────
      // The pre-run compaction above elides ONCE at send time, but a long
      // multi-step run (heavy bash output, big reads) re-attaches fresh
      // tool results to every subsequent step's request. Nothing trimmed
      // MID-RUN - so a run that started at 30% could still push past the
      // window by its last step, while a RESTART of the same session sailed
      // through (the restart path compacts at every send). Same elision,
      // same thresholds, applied per step: if it changes anything, we
      // override THIS step's messages. Ephemeral by design - the persisted
      // transcript keeps the full text (the turn's "compact" journal entry
      // already records the pre-run elision; this logs its own event).
      let messages = stepMessages;
      // MEMOCHAIN-MANAGED MEMORY: same gate as the pre-run elision above —
      // a MemoChain-toggled session never re-elides mid-run; the handler
      // folds the overflowing prefix itself (see memoChainFoldPrefix).
      const stepCompact = memoChain
        ? { messages, compacted: false, droppedCount: 0 } as const
        : compactModelMessagesDetailed(messages, contextLimit);
      if (stepCompact.compacted) {
        messages = stepCompact.messages;
        opts.onCompact?.({ droppedCount: stepCompact.droppedCount });
        appendSessionEvent(opts.toolContext.getSessionId() ?? "", {
          kind: "compact",
          droppedCount: stepCompact.droppedCount,
          contextLimit,
        });
      }
      // Mid-run fold: fresh tool results attached since the pre-run fold can
      // push THIS step's request over the hot limit. The fold TRIMS the
      // step's model-bound window (same hot-window contract as the pre-run
      // fold; the Chat history keeps everything). Same fail-open contract -
      // errors leave the step's messages untouched.
      // PER-STEP BUDGET CHECK (2026-11-28 review fix): passthroughSafe was
      // decided at pre-run time from the pre-run history; mid-run tool
      // results can push a passthrough step PAST the context limit with
      // every trimmer disabled (local compaction off, fold gated off) - a
      // hard request failure. Recompute the budget per step so passthrough
      // still skips folding on healthy steps but an overflowing step folds
      // like any other.
      const stepOverBudget =
        contextLimit > 0 &&
        estimateHotWindowTokens(messages) >= memoHotLimit;
      // STEP-0 GUARD (2026-12-01 cloud audit): prepareStep runs before Step 0
      // (stepsSeen === 0), whose history was ALREADY folded and recorded into
      // ledgerFold pre-run. Gate mid-run fold & ledger accumulation to
      // `stepsSeen > 0` so Step 0 is never double-counted.
      if (memoChain && memoSessionId && stepsSeen > 0 && (!passthroughSafe || stepOverBudget)) {
        const stepTokensBefore = estimateHotWindowTokens(messages);
        // FAIL-OPEN GUARD: same contract as the pre-run fold - a mid-run
        // fold crash leaves `messages` untouched and the step proceeds with
        // the full window.
        try {
          const stepFold = await memoChainFoldPrefix(
            memoSessionId,
            messages,
            contextLimit,
            memoFoldOpts,
          );
          if (stepFold) {
            messages = stepFold.trimmedMessages;
            if (stepFold.foldedMessages > 0) {
              appendSessionEvent(memoSessionId, {
                kind: "compact",
                droppedCount: stepFold.foldedMessages,
                contextLimit,
              });
              opts.onCompact?.({ droppedCount: stepFold.foldedMessages, kind: "memo-fold" });
              await memoChainFactSheet(memoSessionId, stepFold.newlyFolded);
              // FAIL-OPEN: same contract as the pre-run chain above.
              if (runLlmFactExtraction) {
                void resolveCheapFoldModel()
                  .then((cheap) =>
                    memoChainExtractFactsAsync(
                      memoSessionId,
                      stepFold.newlyFolded,
                      model,
                      cheap?.model ?? null,
                      extractionLedgerCtx
                        ? { ...extractionLedgerCtx, cheapModelId: cheap?.id ?? null }
                        : null,
                    ),
                  )
                  .catch((e) => console.warn("MemoChain fact extraction failed (fail-open):", e));
              }
            }
          }
        } catch (e) {
          console.warn("MemoChain mid-run fold failed (fail-open, full window kept):", e);
        }
        // Keep the mid-run hot window current too (prepareStep can attach
        // fresh tool results, then fold them back down).
        noteHotWindowTokens(
          memoSessionId,
          estimateHotWindowTokens(messages),
        );
        // Mid-run savings: the delta THIS step's request avoided (fresh tool
        // results folded back down before the request went out).
        const stepTokensAfter = estimateHotWindowTokens(messages);
        noteMemoChainSavings(
          memoSessionId,
          stepTokensBefore - stepTokensAfter,
          getModelPricing(modelId)?.input ?? null,
        );
        ledgerFold = {
          untrimmedInputTokens:
            (ledgerFold?.untrimmedInputTokens ?? 0) + stepTokensBefore,
          trimmedInputTokens: (ledgerFold?.trimmedInputTokens ?? 0) + stepTokensAfter,
          recalledTokens: ledgerFold?.recalledTokens ?? 0,
        };
      }
      // USER-MESSAGE IMAGE HANDOFF: vision model on a compat wire — splice
      // its queued screenshot into THIS request as a user message.
      const pendingImages = opts.toolContext.consumePendingToolImages?.() ?? [];
      if (pendingImages.length > 0) {
        appendSessionEvent(opts.toolContext.getSessionId() ?? "", {
          kind: "vision-splice",
          images: pendingImages.length,
        });
        messages = [...messages, ...splicePendingToolImages(pendingImages)];
      }
      const nudge = loopNudgeMessage;
      if (nudge) {
        loopNudgeMessage = null;
        return {
          messages: extendCacheBreakpointTail(
            [...messages, { role: "user", content: nudge }],
            provider,
            modelId,
          ),
        };
      }
      // MID-RUN STEERING (2026-12-28, T3 parity): a follow-up the user sent
      // while a tool was executing is drained HERE and appended to this
      // step's request as a user message. The run is never aborted: the
      // model reads the steer on the next step, after the tool's result.
      // Gated on stepsSeen > 0 so step 0 (the pre-run prompt) is untouched;
      // anything injected is recorded so the finished assistant message can
      // be split at the injection points by the UI (T3 timeline parity).
      const steerSessionId = opts.toolContext.getSessionId() ?? "";
      const injectedSteers =
        steerSessionId && stepsSeen > 0 ? takePendingSteers(steerSessionId) : [];
      if (steerSessionId && injectedSteers.length > 0) {
        const steerMessages: ModelMessage[] = injectedSteers.map((entry) => {
          const content: Array<
            { type: "text"; text: string } | { type: "file"; mediaType: string; data: string }
          > = [];
          for (const p of entry.parts) {
            if (p.type === "text" && typeof p.text === "string") {
              content.push({ type: "text", text: p.text });
            } else if (p.type === "file") {
              const mediaType = String(p.mediaType ?? "");
              const url = String(p.url ?? "");
              const comma = url.indexOf(",");
              const data = url.startsWith("data:") && comma >= 0 ? url.slice(comma + 1) : url;
              if (mediaType.startsWith("image/") && data) {
                content.push({ type: "file", mediaType, data });
              }
            }
          }
          return { role: "user", content } as ModelMessage;
        });
        noteConsumedSteers(
          steerSessionId,
          injectedSteers.map((e) => e.parts),
          stepsSeen,
        );
        appendSessionEvent(steerSessionId, {
          kind: "steer",
          count: injectedSteers.length,
          afterSteps: stepsSeen,
        });
        if (opts.onStep) opts.onStep("Steering");
        return {
          messages: extendCacheBreakpointTail(
            [...messages, ...steerMessages],
            provider,
            modelId,
          ),
        };
      }
      // MID-RUN CACHE EXTENSION: mark the (possibly new) tail so this step's
      // request re-uses the previous steps' cached prefix at cache-read price.
      const tailMarked = extendCacheBreakpointTail(messages, provider, modelId);
      return tailMarked === stepMessages
        ? undefined
        : { messages: tailMarked };
    },
    ...(hasProviderOpts ? { providerOptions: thinkingProviderOpts } : {}),
    onChunk: (chunk) => {
      // Live token-rate source for providers that don't report usage. A chunk
      // is a text delta; estimate ~4 chars/token (matches the compact.ts
      // approximation). This is the ONLY signal local endpoints emit.
      if (chunk.chunk.type === "text-delta" && chunk.chunk.text) {
        opts.onTextDelta?.(chunk.chunk.text);
      }
    },
    onStepFinish: (step) => {
      stepsSeen++;

      // Check for loop detection on BOTH visible text and reasoning output.
      // A "thinking loop" (model stuck re-deriving the same reasoning with no
      // visible text) is exactly the runaway case the user reported — reasoning
      // can blow past the context window while `step.text` stays empty.
      // GATE 1: only substantive text enters the similarity window. Short step
      // narrations ("Let me check that.") share almost their entire vocabulary,
      // so word-set Jaccard collide at >=0.85 across unrelated steps and the
      // guard killed healthy runs — which surfaced as "the agent just stops
      // after a tool call" (the stop wipes the error patch, see chatRuntime).
      // GATE 2 (2026-10-31, "loop detection fires too often"): a step that
      // made TOOL CALLS is progress by definition — the output-aware tool
      // fingerprint above owns "same call, same result" detection. Thinking
      // models legitimately recap the same plan each step WHILE doing
      // different tool work; accumulating those recaps in the text window
      // fired the guard on healthy runs. So tool steps RESET the text window;
      // only a model narrating/reasoning with NO tool calls across 3+
      // consecutive steps can trip the text guard.
      const stepHadToolCalls = (step.toolCalls?.length ?? 0) > 0;
      const loopCandidate =
        step.text || (step as { reasoningText?: string }).reasoningText;
      if (stepHadToolCalls) {
        streamGuard.reset();
      } else if (
        loopCandidate &&
        loopCandidate.length >= GUARD_MIN_STEP_TEXT &&
        opts.onLoopDetected
      ) {
        const loopResult = streamGuard.check(loopCandidate);
        if (loopResult.isLooping) {
          opts.onLoopDetected(loopResult);
        }
      }

      // Detect repeated identical tool calls across steps (the "spamming" case
      // where the model re-issues the same command/file over and over). The
      // fingerprint includes tool OUTPUT digests, not just inputs — same args
      // with new output (log tailing, CI polling, re-running a test after an
      // edit) is progress, not a loop, and the old input-only check stopped
      // exactly those runs. Any *different* fingerprint resets the counter.
      const toolFingerprint = toolLoopFingerprint(step);
      if (toolFingerprint) {
        const stepTools = step.toolCalls?.map((tc) => tc.toolName) ?? [];
        const allPolling =
          stepTools.length > 0 && stepTools.every((t) => TOOL_LOOP_POLLING_EXEMPT.has(t));
        if (allPolling) {
          // A polling-only step never advances the repeat counter. The
          // fingerprint still updates so a later MUTATING repeat starts
          // counting from fresh history.
          lastToolFingerprint = toolFingerprint;
          toolRepeatCount = 0;
        } else if (toolFingerprint === lastToolFingerprint) {
          toolRepeatCount++;
          // One advisory before the kill: the model already got byte-identical
          // output from a byte-identical call. Tell it to change approach,
          // summarize what it has, or stop — the very next repeat hard-stops.
          if (toolRepeatCount === TOOL_LOOP_NUDGE) {
            const toolName = step.toolCalls?.[0]?.toolName ?? "the same tool";
            appendSessionEvent(opts.toolContext.getSessionId() ?? "", {
              kind: "loop-nudge",
              toolName,
              repeatCount: toolRepeatCount,
            });
            loopNudgeMessage =
              `[kai loop guard] You have now called "${toolName}" ${toolRepeatCount} times in a row with identical arguments and received identical results back. Repeating the exact same call again will not change the outcome. Either change your approach (different arguments, a different tool, or read the result you already have), tell the user what you found and why you are stuck, or finish your turn. The next identical repetition stops this run.`;
          }
          if (toolRepeatCount >= TOOL_LOOP_THRESHOLD && opts.onLoopDetected) {
            opts.onLoopDetected({
              isLooping: true,
              detectedPattern: `Repeated tool: ${step.toolCalls?.[0]?.toolName ?? "?"}`,
              confidence: 0.95,
              suggestion:
                "Agent is repeatedly calling the same tool and getting identical results back. The run was stopped to break the loop.",
            });
          }
        } else {
          lastToolFingerprint = toolFingerprint;
          toolRepeatCount = 1;
        }
      } else {
        lastToolFingerprint = null;
        toolRepeatCount = 0;
      }

      if (opts.onStep) {
        const last = step.toolCalls?.[step.toolCalls.length - 1];
        if (last) {
          const status = presentationFor(last.toolName).status;
          opts.onStep(
            status
              ? status((last.input ?? {}) as Record<string, unknown>)
              : `Calling ${last.toolName}`,
          );
        } else if (step.text) {
          opts.onStep("Writing");
        }
      }
      if (opts.onUsage && step.usage) {
        const u = step.usage;
        const stepInput = u.inputTokens ?? 0;
        const stepCached = u.inputTokenDetails?.cacheReadTokens ?? 0;
        // COST-TRACKER LEDGER: accumulate the run's real per-step usage.
        ledgerUsage.inputTokens += stepInput;
        ledgerUsage.cachedInputTokens += stepCached;
        ledgerUsage.outputTokens += u.outputTokens ?? 0;
        ledgerUsage.reasoningTokens += u.outputTokenDetails?.reasoningTokens ?? 0;
        // FEED THE PASSTHROUGH STREAK: the session's cache-hit ratio drives
        // the cache-aware passthrough above (mina parity).
        if (memoChain && memoSessionId && stepInput > 0) {
          noteMemoChainCacheHitRatio(
            memoSessionId,
            memoChainCacheHitRatio(stepInput, stepCached),
          );
        }
        opts.onUsage({
          inputTokens: stepInput,
          outputTokens: u.outputTokens ?? 0,
          cachedInputTokens: stepCached,
          lastInputTokens: stepInput,
          lastCachedTokens: stepCached,
        });
      }
    },
    onFinish: (result) => {
      opts.onStep?.(null);
      // Reset stream guard on finish
      streamGuard.reset();
      // STALE HANDOFF QUEUE DRAIN: a screenshot registered by the final tool
      // call of a run (or a run that ended on stop/step-cap/error right
      // after a capture) never got spliced — no later prepareStep ran for
      // it. Drain so a queued image cannot leak into the session's NEXT run
      // (model switch to a text-only provider would otherwise deliver it as
      // an image part its wire swaps to OCR text, or worse, an old screen
      // state rides an unrelated later question).
      opts.toolContext.consumePendingToolImages?.();
      const finishReason =
        (result as { finishReason?: string } | undefined)?.finishReason ?? "";
      opts.onFinishMeta?.({
        // 2026-12-30 review: reaching the cap is not the same as being
        // STOPPED by it. A run that ends naturally on its last allowed step
        // reported a false "hit cap" (and a stray Continue affordance). Only
        // count it when the model was still calling tools - the step-count
        // stopWhen fires with a tool-calls finish, a natural stop is "stop".
        hitStepCap:
          stepsSeen >= stepCap && (finishReason === "" || finishReason === "tool-calls" || finishReason === "unknown"),
        finishReason,
      });
      // COST-TRACKER LEDGER: ONE content-free row per run with the price
      // snapshot frozen NOW. Fire-and-forget; a failed append must never
      // break the run. Rows with zero usage (aborted before any step
      // reported) still land — request count is part of the story.
      // LOCAL ENDPOINTS ARE OUT: a user-run OpenAI-compatible server
      // (Ollama/LM Studio/vLLM) costs nothing per request; appending its
      // runs would only inflate the "unpriced" count and the request total.
      // The custom endpoint is the registry's unpriced placeholder, so the
      // price-less check is exact (priced compat models, if ever added, stay
      // in the tracker via their real MODEL_PRICING entry).
      const localRun = provider === "openai-compatible" && getModelPricing(modelId) === null;
      if (!localRun) {
        appendUsageRows([
          buildUsageRow({
            sessionId: opts.toolContext.getSessionId() ?? "unknown",
            modelId,
            provider,
            usage: ledgerUsage,
            fold: ledgerFold,
          }),
        ]);
      }
    },
  } as Parameters<typeof streamText>[0]);
}

export { EMPTY_USAGE };
