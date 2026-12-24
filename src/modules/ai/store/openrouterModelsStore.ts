import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { LazyStore } from "@tauri-apps/plugin-store";
import type { ModelInfo, ModelPricing, ModelTag } from "../config";
import { MODELS, registerDynamicContextLimits, registerDynamicPricing, registerExternalModelLookup } from "../config";
import { type PersistedCatalog, reviveCatalog } from "./catalog";
import { useChatStore } from "./chatStore";

// ── Types ───────────────────────────────────────────────────────────────────

type OpenRouterModelRaw = {
  id: string;
  name?: string;
  description?: string;
  context_length?: number;
  architecture?: { modality?: string; instruct_type?: string; tokenizer?: string };
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string };
  top_provider?: { is_moderated?: boolean };
};

type OpenRouterResponse = {
  data?: OpenRouterModelRaw[];
};

// ── Store ───────────────────────────────────────────────────────────────────

/** Re-emit the current model selection after the catalog registers. Any
 *  consumer that resolved `getModel(selectedModelId)` BEFORE the OpenRouter
 *  lookup existed (session restore is faster than the picker mount) cached
 *  the synthetic "Unknown model" fallback; a same-value set notifies every
 *  `selectedModelId` subscriber so they re-resolve with real data.
 *
 *  MUST be a bare setState, NOT the setSelectedModelId action (2026-11-08
 *  cross-project model bleed report): that action is a USER-SELECTION path
 *  with stamping side effects - it writes the CURRENT GLOBAL model into the
 *  active session's preferences, the active project's in-memory capture,
 *  and the persisted per-root map. The catalog registers ASYNCHRONOUSLY, so
 *  mid-project-switch it could land while the incoming project was already
 *  active but the outgoing model was still the global - stamping A's model
 *  onto B's session + project + disk, which then kept overriding B ("the
 *  models from the first project stay and override the target project's").
 *  A bare same-value setState re-runs the subscribers with zero side
 *  effects; components re-render with real data via their models-list
 *  subscription regardless. */
function announceCatalogToModelConsumers(): void {
  try {
    const { selectedModelId } = useChatStore.getState();
    useChatStore.setState({ selectedModelId });
  } catch {
    // chatStore not ready yet (early hydration) — subscribers will resolve
    // correctly on their next render since the lookup is now registered.
  }
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
/** Delay before retrying a failed catalog fetch. Static (no backoff): the
 *  fetch is cheap and rate limits on this endpoint are generous. */
const RETRY_DELAY_MS = 30_000;
/** Retry a failed fetch up to 5 times before giving up until next launch. */
const RETRY_MAX = 5;

const CATALOG_STORE_PATH = "Kai-openrouter-models.json";
const CATALOG_KEY = "catalog";
const catalogStore = new LazyStore(CATALOG_STORE_PATH, { defaults: {}, autoSave: 100 });

/** Retry timer so an in-flight retry can be identified/cancelled. */
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function clearRetry(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

type State = {
  /** Merged ModelInfo list — hardcoded MODELS + persisted/fetched OpenRouter models, deduped. */
  models: ModelInfo[];
  lastFetched: number | null;
  loading: boolean;
  error: string | null;

  fetch: () => Promise<void>;
  /** Force a re-fetch regardless of cache age. */
  refresh: () => Promise<void>;
};

export const useOpenRouterModelsStore = create<State>((set, get) => ({
  models: MODELS as unknown as ModelInfo[],
  lastFetched: null,
  loading: false,
  error: null,

  fetch: async () => {
    const { lastFetched, loading } = get();
    // Don't double-fetch.
    if (loading) return;
    // Use cache if fresh.
    if (lastFetched && Date.now() - lastFetched < CACHE_TTL_MS) return;

    // Seed from the last good catalog on disk before (or instead of) fetching,
    // so a failed startup fetch doesn't drop dynamic models for the session.
    if (lastFetched === null) {
      await hydrateFromDisk(set);
      const seeded = get().lastFetched;
      if (seeded !== null && Date.now() - seeded < CACHE_TTL_MS) return;
    }

    return get().refresh();
  },

  refresh: async () => {
    if (get().loading) return;
    clearRetry();
    set({ loading: true, error: null });
    try {
      const raw = await invoke<string>("openrouter_list_models");
      const { models: parsed, contextLimits, pricing } = parseOpenRouterModels(raw);
      const merged = mergeModels(parsed);
      // Register a lookup so getModel() can resolve dynamically-fetched models.
      registerExternalModelLookup(orModelLookup);
      announceCatalogToModelConsumers();
      // Register context limits and pricing from fetched data so dynamic
      // models get accurate context windows and cost estimates.
      registerDynamicContextLimits(contextLimits);
      registerDynamicPricing(pricing);
      const fetchedAt = Date.now();
      set({ models: merged, lastFetched: fetchedAt, loading: false });
      // Persist so every instance/process starts from the last good catalog.
      void catalogStore
        .set(CATALOG_KEY, {
          fetchedAt,
          models: parsed,
          contextLimits,
          pricing,
        } satisfies PersistedCatalog)
        .catch((e) => console.error("[openrouter-models] persist failed:", e));
    } catch (e) {
      set({ error: String(e), loading: false });
      // Keep the previous model list on error — never degrade.
      console.error("[openrouter-models] fetch failed:", e);
      scheduleRetry(get);
    }
  },
}));

/** Stable lookup fn handed to the model registry (never re-created, so the
 *  registry keeps ONE OpenRouter source across re-fetches). */
function orModelLookup(id: string): ModelInfo | undefined {
  return useOpenRouterModelsStore.getState().models.find((m) => m.id === id);
}

/** Schedule up to `remaining` re-fetch attempts after a failure. The pending
 *  timer is cancelled by any manual refresh(). */
function scheduleRetry(get: () => State, remaining: number = RETRY_MAX): void {
  clearRetry();
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void get()
      .refresh()
      .then(() => {
        if (get().error !== null && remaining > 1) scheduleRetry(get, remaining - 1);
      });
  }, RETRY_DELAY_MS);
}

// ── Parser ──────────────────────────────────────────────────────────────────

/** Tags we derive from the modality field. */
function tagsFromModality(modality: string | undefined): ModelTag[] {
  if (!modality) return [];
  const tags: ModelTag[] = [];
  const m = modality.toLowerCase();
  if (m.includes("image") || m.includes("text+image")) tags.push("vision");
  return tags;
}

/** Tags we derive from model id / name / description heuristics. */
function tagsFromHeuristics(id: string, name: string, desc: string): ModelTag[] {
  const tags: ModelTag[] = [];
  const haystack = `${id} ${name} ${desc}`.toLowerCase();

  if (
    /\b(reasoning|reasoner|thinking|chain.of.thought)\b/.test(haystack) ||
    /\b(reasoning)\b/.test(id)
  ) {
    tags.push("reasoning");
  }

  if (
    /\b(code|coder|coding|codex|programming|software)\b/.test(haystack) ||
    /(\bcoding\b)/.test(desc)
  ) {
    tags.push("coding");
  }

  // "tools" tag: models that claim function calling, tool use, or agentic work.
  if (
    /\b(function.calling|tool.use|agent|agentic)\b/.test(haystack) ||
    // Most non-legacy models support tools — tag unless explicitly not.
    (!/\b(embed|rerank|moderation|legacy|deprecated)\b/.test(haystack))
  ) {
    tags.push("tools");
  }

  return tags;
}

/** Extract a short label from the model's OpenRouter id and name. */
function deriveLabel(id: string, name: string | undefined): string {
  if (name) {
    // "OpenAI: GPT-4o" → "GPT-4o"
    const colon = name.indexOf(":");
    if (colon !== -1) return name.slice(colon + 1).trim();
    // "google/gemini-2.5-pro" → "Gemini 2.5 Pro" (if name looks like id)
    return name.trim();
  }
  // Fallback: beautify the id segment after the slash.
  const slash = id.lastIndexOf("/");
  const slug = slash !== -1 ? id.slice(slash + 1) : id;
  return slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Quick capability score from context length relative to peers. */
function deriveCapabilities(
  ctx: number | undefined,
  desc: string,
  isFree = false,
): { intelligence: 1 | 2 | 3 | 4 | 5; speed: 1 | 2 | 3 | 4 | 5; cost: 1 | 2 | 3 | 4 | 5 } {
  const d = desc.toLowerCase();
  // Intelligence: flag "frontier", "flagship", "state-of-the-art" → 5
  let intelligence: 1 | 2 | 3 | 4 | 5 = 3;
  if (/\b(frontier|flagship|state.of.the.art|best.in.class|leading)\b/.test(d)) intelligence = 5;
  else if (/\b(advanced|high.performance|powerful|premium)\b/.test(d)) intelligence = 4;
  else if (/\b(fast|efficient|lite|lightweight|tiny|small|nano|mini)\b/.test(d)) intelligence = 2;

  // Speed: small models are fast
  let speed: 1 | 2 | 3 | 4 | 5 = 3;
  if (ctx && ctx >= 1_000_000) speed = 2;
  else if (ctx && ctx >= 500_000) speed = 3;
  else speed = 4;
  if (/\b(fast|quick|instant|real.time|low.latency|turbo|flash)\b/.test(d)) speed = 5;
  if (/\b(reasoning|think|chain.of.thought)\b/.test(d)) speed = Math.max(1, speed - 1) as 1|2|3|4|5;

  // Cost: OpenRouter models are generally cheap
  let cost: 1 | 2 | 3 | 4 | 5 = 4;
  if (/\b(free|cheap|low.cost|affordable)\b/.test(d)) cost = 5;
  if (/\b(frontier|flagship|premium|enterprise)\b/.test(d)) cost = 3;
  // Pricing is authoritative: a free model must show maximum affordability
  // even when its prose description is empty or says "frontier".
  if (isFree) cost = 5;

  return { intelligence, speed, cost };
}

/** Skip ancient/legacy model IDs that are no longer relevant for chat.
 *  The `shouldSkip` function handles the general case (embeddings, TTS, etc.). */
const SKIP_PREFIXES = [
  "openai/whisper",
  "openai/tts",
  "openai/dall-e",
  "openai/text-embedding",
  "openai/text-moderation",
  "google/palm",
  "google/embedding",
  "google/text-embedding",
  "google/aqa",
  "google/code-gecko",
  "anthropic/claude-1",
  "anthropic/claude-2",
  "anthropic/claude-instant",
  "meta-llama/llama-2",
  "meta-llama/codellama",
  "mistralai/mistral-7b",
  "mistralai/mistral-tiny",
  "mistralai/mixtral-8x7b",
  "mistralai/mixtral-8x22b",
  "qwen/qvq",
  "qwen/qwq",
];

function shouldSkip(id: string): boolean {
  const lower = id.toLowerCase();
  // Skip embeddings, moderation, TTS, STT, and other non-chat models.
  if (
    lower.includes("embedding") ||
    lower.includes("moderation") ||
    lower.includes("whisper") ||
    lower.includes("tts") ||
    lower.includes("dall-e") ||
    lower.includes("rerank") ||
    lower.includes("guard") ||
    lower.includes("safety") ||
    lower.includes("classifier")
  ) {
    return true;
  }
  for (const prefix of SKIP_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  return false;
}

export function parseOpenRouterModels(rawJson: string): { models: ModelInfo[]; contextLimits: Record<string, number>; pricing: Record<string, ModelPricing> } {
  let data: OpenRouterModelRaw[];
  try {
    const parsed: OpenRouterResponse = JSON.parse(rawJson);
    data = parsed.data ?? [];
  } catch {
    return { models: [], contextLimits: {}, pricing: {} };
  }

  const out: ModelInfo[] = [];
  const contextLimits: Record<string, number> = {};
  const pricing: Record<string, ModelPricing> = {};
  for (const m of data) {
    if (!m.id) continue;
    if (shouldSkip(m.id)) continue;
    // NOTE: do NOT filter on top_provider.is_moderated. It means the provider
    // applies content filtering to the endpoint, NOT that the model is
    // unreachable. The old comment claimed the latter and silently hid
    // current flagships: the Claude Fable and Meta Muse lines ship with
    // is_moderated: true, so they never reached the picker at all.

    const label = deriveLabel(m.id, m.name);
    const isFree =
      (m.pricing?.prompt === "0" && m.pricing?.completion === "0") ||
      m.id.endsWith(":free");
    const modalityTags = tagsFromModality(m.architecture?.modality);
    const heuristicTags = tagsFromHeuristics(m.id, m.name ?? "", m.description ?? "");
    const freeTag: ModelTag[] = isFree ? ["free"] : [];
    // Deduplicate tags.
    const tags = [...new Set([...modalityTags, ...heuristicTags, ...freeTag])];
    const capabilities = deriveCapabilities(
      m.context_length,
      m.description ?? "",
      isFree,
    );

    out.push({
      id: m.id,
      provider: "openrouter" as const,
      label,
      hint: "OpenRouter",
      description: m.description ?? "",
      capabilities,
      tags: tags.length > 0 ? tags : undefined,
    });

    // Collect context limits from the API response so dynamic models
    // don't fall back to the 128K default.
    if (m.context_length && m.context_length > 0) {
      contextLimits[m.id] = m.context_length;
    }
    // Collect pricing from the API response so dynamic models show
    // cost estimates in the session tracker.
    if (m.pricing?.prompt != null && m.pricing?.completion != null) {
      const input = parseFloat(m.pricing.prompt);
      const output = parseFloat(m.pricing.completion);
      if (Number.isFinite(input) && Number.isFinite(output)) {
        // OpenRouter prices are per-token; convert to $/1M tokens. The
        // multiply reintroduces float dust (8e-7 * 1e6 = 0.7999999999999999),
        // so round to 6 decimals — finer than any real per-million price and
        // enough to keep the persisted catalog and the UI output clean.
        const perMillion = (perToken: number): number =>
          Math.round(perToken * 1_000_000 * 1_000_000) / 1_000_000;
        // A free variant registers at $0 instead of being skipped: with no
        // entry estimateCost() returns null and the "Session cost" row
        // vanishes, which reads as "unknown" on a model that genuinely costs
        // nothing.
        const entry: ModelPricing = {
          input: perMillion(input),
          output: perMillion(output),
        };
        // Cache reads cost ~10x less than fresh input on most providers. This
        // field was never read, so every cache hit billed at full input price.
        const cacheRead =
          m.pricing.input_cache_read != null
            ? parseFloat(m.pricing.input_cache_read)
            : NaN;
        if (Number.isFinite(cacheRead) && cacheRead >= 0) {
          entry.cacheRead = perMillion(cacheRead);
        }
        pricing[m.id] = entry;
      }
    }
  }

  // Sort: high-intelligence first, then alphabetically.
  out.sort((a, b) => {
    if (a.capabilities.intelligence !== b.capabilities.intelligence) {
      return b.capabilities.intelligence - a.capabilities.intelligence;
    }
    return a.label.localeCompare(b.label);
  });

  return { models: out, contextLimits, pricing };
}

// ── Disk cache ──────────────────────────────────────────────────────────────

/** Seed the store from the persisted catalog, if one exists and is fresh.
 *  Called once from fetch() before any network attempt. */
async function hydrateFromDisk(set: (partial: Partial<State>) => void): Promise<void> {
  try {
    const raw = await catalogStore.get<unknown>(CATALOG_KEY);
    const catalog = reviveCatalog(raw);
    if (!catalog) return;
    const merged = mergeModels(catalog.models);
    registerExternalModelLookup(orModelLookup);
    announceCatalogToModelConsumers();
    registerDynamicContextLimits(catalog.contextLimits);
    registerDynamicPricing(catalog.pricing);
    set({ models: merged, lastFetched: catalog.fetchedAt, loading: false });
  } catch (e) {
    console.error("[openrouter-models] disk hydrate failed:", e);
  }
}

// ── Merge ───────────────────────────────────────────────────────────────────

/** Merge hardcoded MODELS with fetched OpenRouter models, deduping by id. */
function mergeModels(fetched: ModelInfo[]): ModelInfo[] {
  const seen = new Set<string>();
  const merged: ModelInfo[] = [];

  // Hardcoded models first (they have curated descriptions/capabilities).
  for (const m of MODELS) {
    seen.add(m.id);
    merged.push(m as unknown as ModelInfo);
  }

  // Fetched models that aren't already hardcoded.
  for (const m of fetched) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      merged.push(m);
    }
  }

  return merged;
}