import type { ProviderId } from "./providers";

/** 1 (lowest) – 5 (highest). For `cost`, higher = cheaper. */
export type CapabilityScore = 1 | 2 | 3 | 4 | 5;

export type ModelCapabilities = {
  intelligence: CapabilityScore;
  speed: CapabilityScore;
  cost: CapabilityScore;
};

export type ModelTag = "vision" | "reasoning" | "tools" | "coding" | "free";

/** Vision capability for user-configured endpoints (LM Studio /
 *  OpenAI-compatible) whose registry entry is a placeholder. "auto" detects
 *  from the runtime model name (vl / vision / llava / …); "on" / "off"
 *  override the detection — for models whose name gives no hint. */
export type VisionOverride = "auto" | "on" | "off";

/** Thinking / extended reasoning mode. Off = no thinking. Low/Med/High map to
 *  provider-specific budget tokens or effort levels. Only applies to models
 *  tagged "reasoning". XHIGH (2026-11-30): Claude 5.x adaptive effort and the
 *  OpenRouter gateway accept a level above high (xhigh / ~95% budget); the
 *  ladder exposes it and each provider map translates or CLAMPS it - never
 *  send a value the target API rejects. */
export type ThinkingMode = "off" | "low" | "medium" | "high" | "xhigh";

/** Token budgets per thinking mode for Anthropic (thinking.budgetTokens). */
export const THINKING_BUDGET_ANTHROPIC: Record<ThinkingMode, number> = {
  off: 0,
  low: 4000,
  medium: 16000,
  high: 32000,
  xhigh: 64000,
};

/** Effort levels per thinking mode for Anthropic ADAPTIVE thinking
 *  (4.6+ / 5.x models - these reject thinking:{type:"enabled"}). */
export const ANTHROPIC_ADAPTIVE_EFFORT: Record<ThinkingMode, string> = {
  off: "low",
  low: "low",
  medium: "medium",
  high: "high",
  // Claude 5.x effort enum goes to xhigh above high (OpenRouter's
  // normalization table: low, medium, high, xhigh, max).
  xhigh: "xhigh",
};

/** Reasoning effort strings per mode for OpenAI. */
export const THINKING_EFFORT_OPENAI: Record<ThinkingMode, string> = {
  off: "",
  low: "low",
  medium: "medium",
  high: "high",
  // OpenAI's direct enum stops at high (minimal/low/medium/high) - clamp.
  xhigh: "high",
};

/** Reasoning effort strings per mode for OpenAI-COMPATIBLE endpoints (vLLM,
 *  Ollama, LM Studio, SGLang, Z.AI, Fireworks, ...). DISTINCT from the OpenAI
 *  map on xhigh (2026-11-30 backend check, docs.vllm.ai reasoning-outputs +
 *  docs.sglang.ai openai_api_completions):
 *  - vLLM accepts the full ladder at the API layer (none/minimal/low/medium/
 *    high/xhigh/max) and auto-injects enable_thinking; the model's chat
 *    template decides the actual levels, and the server's --reasoning-effort-
 *    map rewrites values the template does not know.
 *  - SGLang's Python server accepts reasoning_effort and forwards it into the
 *    chat template kwargs; templates are model-specific (e.g. Qwen3.8 flash
 *    templates declare low|medium|xhigh). (Its Rust gateway is not yet
 *    7-tier - sgl-project/sglang#37912.)
 *  So xhigh is sent AS xhigh, never clamped down to high: the backend and its
 *  template own the translation, not us. */
export const THINKING_EFFORT_OPENAI_COMPATIBLE: Record<ThinkingMode, string> = {
  off: "",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
};

/** Reasoning effort strings per mode for OpenRouter's `reasoning` param. */
export const THINKING_EFFORT_OPENROUTER: Record<ThinkingMode, string> = {
  off: "",
  low: "low",
  medium: "medium",
  high: "high",
  // The gateway accepts xhigh natively and translates it to each
  // upstream's own vocabulary (OpenRouter reasoning-tokens docs).
  xhigh: "xhigh",
};

/** Reasoning effort strings per mode for DeepSeek's OpenAI-format
 *  `reasoning_effort` (accepts low/high/max; its own mapping sends a
 *  requested "medium" to actual "high", so medium maps to high here). */
export const THINKING_EFFORT_DEEPSEEK: Record<ThinkingMode, string> = {
  off: "",
  low: "low",
  medium: "high",
  high: "high",
  // DeepSeek accepts low/high/max; its enum has no xhigh - clamp to high
  // ("max" would silently max out EVERY medium+ request, not just xhigh).
  xhigh: "high",
};

/** Thinking budget tokens for Google Gemini. */
export const THINKING_BUDGET_GOOGLE: Record<ThinkingMode, number> = {
  off: 0,
  low: 4096,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
};

/** Reasoning effort strings per mode for xAI (Grok). The chat endpoint only
 *  accepts "low" | "high", so "medium" maps up to "high". */
export const THINKING_EFFORT_XAI: Record<ThinkingMode, string> = {
  off: "",
  low: "low",
  medium: "high",
  high: "high",
  // xhigh exists from grok-4.6 onward but the chat endpoint enum we target
  // is low/high only - clamp.
  xhigh: "high",
};

/** Reasoning effort strings per mode for Groq. Groq's `reasoning_effort`
 *  enum is `none | default | low | medium | high`; we mirror the OpenAI
 *  strings so `thinkingMode` semantics stay consistent across providers. */
export const THINKING_EFFORT_GROQ: Record<ThinkingMode, string> = {
  off: "",
  low: "low",
  medium: "medium",
  high: "high",
  // Groq's enum is none/default/low/medium/high - clamp.
  xhigh: "high",
};

export type ModelInfo = {
  id: string;
  provider: ProviderId;
  label: string;
  /** One short word for the dropdown trigger. */
  hint: string;
  /** One-line marketing-style description shown under the label. */
  description: string;
  capabilities: ModelCapabilities;
  tags?: readonly ModelTag[];
};

export const MODELS = [
  // ── OpenAI ────────────────────────────────────────────────────────────────
  {
    id: "gpt-5.6-sol",
    provider: "openai",
    label: "GPT-5.6 Sol",
    hint: "Flagship",
    description: "Newest flagship — parallel subagents, max reasoning, top-tier coding.",
    capabilities: { intelligence: 5, speed: 3, cost: 1 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "gpt-5.6-terra",
    provider: "openai",
    label: "GPT-5.6 Terra",
    hint: "Balanced",
    description: "GPT-5.5-class quality at half the price.",
    capabilities: { intelligence: 4, speed: 4, cost: 3 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "gpt-5.6-luna",
    provider: "openai",
    label: "GPT-5.6 Luna",
    hint: "Fastest",
    description: "Cheapest tier for high-volume, speed-sensitive work.",
    capabilities: { intelligence: 3, speed: 5, cost: 4 },
    tags: ["vision", "tools"],
  },
  {
    id: "gpt-5.5",
    provider: "openai",
    label: "GPT-5.5",
    hint: "Previous",
    description: "Previous-gen frontier reasoning and code.",
    capabilities: { intelligence: 5, speed: 3, cost: 1 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "gpt-5.4-mini",
    provider: "openai",
    label: "GPT-5.4 mini",
    hint: "Fast",
    description: "Snappy default at low cost.",
    capabilities: { intelligence: 4, speed: 4, cost: 4 },
    tags: ["vision", "tools"],
  },
  {
    id: "gpt-5.4-nano",
    provider: "openai",
    label: "GPT-5.4 nano",
    hint: "Fastest",
    description: "Tiny and instant — great for quick snippets.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["tools"],
  },
  {
    id: "gpt-5.3-codex",
    provider: "openai",
    label: "GPT-5.3 Codex",
    hint: "Coding",
    description: "Tuned for code and tool use.",
    capabilities: { intelligence: 4, speed: 4, cost: 3 },
    tags: ["tools", "coding"],
  },

  // ── Anthropic ─────────────────────────────────────────────────────────────
  {
    id: "claude-fable-5",
    provider: "anthropic",
    label: "Claude Fable 5",
    hint: "Extreme",
    description: "Anthropic's Mythos-class frontier model. State-of-the-art reasoning.",
    capabilities: { intelligence: 5, speed: 2, cost: 1 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "claude-opus-5",
    provider: "anthropic",
    label: "Claude Opus 5",
    hint: "Best",
    description: "Latest Opus for complex agentic coding and enterprise work.",
    capabilities: { intelligence: 5, speed: 3, cost: 1 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "claude-sonnet-5",
    provider: "anthropic",
    label: "Claude Sonnet 5",
    hint: "Balanced",
    description: "Best combination of speed and intelligence. 1M context.",
    capabilities: { intelligence: 4, speed: 4, cost: 2 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "claude-opus-4-8",
    provider: "anthropic",
    label: "Claude Opus 4.8",
    hint: "Legacy",
    description: "Previous-gen Opus flagship.",
    capabilities: { intelligence: 5, speed: 2, cost: 2 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "claude-opus-4-7",
    provider: "anthropic",
    label: "Claude Opus 4.7",
    hint: "Best",
    description: "Anthropic's flagship for long reasoning.",
    capabilities: { intelligence: 5, speed: 2, cost: 1 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "claude-sonnet-4-6",
    provider: "anthropic",
    label: "Claude Sonnet 4.6",
    hint: "Balanced",
    description: "Sweet spot of quality and speed.",
    capabilities: { intelligence: 4, speed: 4, cost: 1 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "claude-haiku-4-5",
    provider: "anthropic",
    label: "Claude Haiku 4.5",
    hint: "Fast",
    description: "Quick, cheap, multimodal.",
    capabilities: { intelligence: 3, speed: 5, cost: 4 },
    tags: ["vision", "tools"],
  },
  {
    id: "claude-opus-4-6",
    provider: "anthropic",
    label: "Claude Opus 4.6",
    hint: "Legacy",
    description: "Previous-gen Opus.",
    capabilities: { intelligence: 5, speed: 2, cost: 1 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },

  // ── Google ────────────────────────────────────────────────────────────────
  {
    id: "gemini-4-neon",
    provider: "google",
    label: "Gemini 4 Neon",
    hint: "Latest",
    description: "Frontier-level reasoning at Neon cost - balances depth and efficiency for complex agentic work.",
    capabilities: { intelligence: 5, speed: 4, cost: 3 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "gemini-4-carbon",
    provider: "google",
    label: "Gemini 4 Carbon",
    hint: "Flagship",
    description: "Hardest, long-horizon projects - deep reasoning for complex verification.",
    capabilities: { intelligence: 5, speed: 3, cost: 2 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "gemini-4-hydrogen",
    provider: "google",
    label: "Gemini 4 Hydrogen",
    hint: "Fast",
    description: "Fast everyday execution - the only Gemini 4 on the free API tier.",
    capabilities: { intelligence: 4, speed: 5, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "gemini-3.6-flash",
    provider: "google",
    label: "Gemini 3.6 Flash",
    hint: "Latest",
    description: "Latest Flash — speed with intelligence for agentic and multimodal tasks.",
    capabilities: { intelligence: 4, speed: 5, cost: 4 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "gemini-3.1-pro",
    provider: "google",
    label: "Gemini 3.1 Pro",
    hint: "Flagship",
    description: "Strong reasoning, 1M context.",
    capabilities: { intelligence: 5, speed: 3, cost: 2 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "gemini-3.5-flash",
    provider: "google",
    label: "Gemini 3.5 Flash",
    hint: "Fast",
    description: "Fast multimodal, 1M context.",
    capabilities: { intelligence: 4, speed: 5, cost: 4 },
    tags: ["vision", "tools"],
  },
  {
    id: "gemini-2.5-pro",
    provider: "google",
    label: "Gemini 2.5 Pro",
    hint: "Stable",
    description: "Production-stable Gemini.",
    capabilities: { intelligence: 4, speed: 3, cost: 3 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "gemini-2.5-flash",
    provider: "google",
    label: "Gemini 2.5 Flash",
    hint: "Cheap",
    description: "Bulk throughput at low cost.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["vision", "tools"],
  },

  // ── xAI ───────────────────────────────────────────────────────────────────
  {
    id: "grok-4.20-reasoning",
    provider: "xai",
    label: "Grok 4.20 Reasoning",
    hint: "Reasoning",
    description: "Frontier reasoning with extended thinking.",
    capabilities: { intelligence: 5, speed: 2, cost: 2 },
    tags: ["reasoning", "tools", "coding"],
  },
  {
    id: "grok-4.20-non-reasoning",
    provider: "xai",
    label: "Grok 4.20",
    hint: "Fast",
    description: "Fast tier for chat and tools.",
    capabilities: { intelligence: 4, speed: 4, cost: 3 },
    tags: ["tools"],
  },
  {
    id: "grok-4-fast-reasoning",
    provider: "xai",
    label: "Grok 4 Fast",
    hint: "Reasoning",
    description: "Cheaper Grok 4 with vision and reasoning.",
    capabilities: { intelligence: 4, speed: 4, cost: 4 },
    tags: ["vision", "reasoning", "tools"],
  },

  // ── DeepSeek ──────────────────────────────────────────────────────────────
  {
    id: "deepseek-v4-pro",
    provider: "deepseek",
    label: "DeepSeek V4 Pro",
    hint: "Best",
    description: "Strong open-weight code model.",
    capabilities: { intelligence: 5, speed: 3, cost: 4 },
    tags: ["reasoning", "tools", "coding"],
  },
  {
    id: "deepseek-v4-flash",
    provider: "deepseek",
    label: "DeepSeek V4 Flash",
    hint: "Fast",
    description: "Cheap and fast everyday tier.",
    capabilities: { intelligence: 4, speed: 5, cost: 5 },
    tags: ["tools"],
  },
  {
    id: "deepseek-reasoner",
    provider: "deepseek",
    label: "DeepSeek Reasoner",
    hint: "Thinking",
    description: "Chain-of-thought at open-weight prices.",
    capabilities: { intelligence: 5, speed: 2, cost: 4 },
    tags: ["reasoning", "coding"],
  },

  // ── Mistral ────────────────────────────────────────────────────────────────
  {
    id: "mistral-large-latest",
    provider: "mistral",
    label: "Mistral Large 3",
    hint: "Best",
    description: "Flagship Mistral model with 128K context.",
    capabilities: { intelligence: 5, speed: 3, cost: 3 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "mistral-medium-latest",
    provider: "mistral",
    label: "Mistral Medium 3.5",
    hint: "Balanced",
    description: "Good balance of speed and intelligence.",
    capabilities: { intelligence: 4, speed: 4, cost: 4 },
    tags: ["vision", "tools"],
  },
  {
    id: "codestral-latest",
    provider: "mistral",
    label: "Codestral",
    hint: "Code",
    description: "Purpose-built coding model from Mistral.",
    capabilities: { intelligence: 4, speed: 4, cost: 4 },
    tags: ["coding"],
  },

  // ── Cerebras (fast-tier) ─────────────────────────────────────────────────
  {
    id: "gpt-oss-120b",
    provider: "cerebras",
    label: "GPT-OSS 120B",
    hint: "Ultra-fast",
    description: "Fastest inference on Cerebras silicon.",
    capabilities: { intelligence: 4, speed: 5, cost: 4 },
    tags: ["tools", "coding"],
  },
  {
    id: "llama3.3-70b",
    provider: "cerebras",
    label: "Llama 3.3 70B",
    hint: "Fast",
    description: "Meta's open model on wafer-scale silicon.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["tools"],
  },
  {
    id: "qwen-3-32b",
    provider: "cerebras",
    label: "Qwen 3 32B",
    hint: "Fast",
    description: "Multilingual model at extreme speed.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["tools", "coding"],
  },

  // ── Groq (fast-tier) ─────────────────────────────────────────────────────
  {
    id: "openai/gpt-oss-20b",
    provider: "groq",
    label: "GPT-OSS 20B",
    hint: "Ultra-fast",
    description: "Sub-second responses on Groq LPU.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["tools", "coding"],
  },
  {
    id: "llama-3.3-70b-versatile",
    provider: "groq",
    label: "Llama 3.3 70B",
    hint: "Versatile",
    description: "Fast and broadly capable.",
    capabilities: { intelligence: 4, speed: 5, cost: 5 },
    tags: ["tools"],
  },
  {
    id: "deepseek-r1-distill-llama-70b",
    provider: "groq",
    label: "DeepSeek R1 Distill 70B",
    hint: "Thinking",
    description: "Reasoning-distilled Llama on Groq.",
    capabilities: { intelligence: 4, speed: 5, cost: 5 },
    tags: ["reasoning", "tools"],
  },

  // ── OpenRouter (gateway — curated cross-provider routes) ──────────────────
  {
    id: "openai/gpt-5.5",
    provider: "openrouter",
    label: "GPT-5.5",
    hint: "OpenRouter",
    description: "OpenAI flagship via OpenRouter.",
    capabilities: { intelligence: 5, speed: 3, cost: 1 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "openai/gpt-5.4-mini",
    provider: "openrouter",
    label: "GPT-5.4 mini",
    hint: "OpenRouter",
    description: "Snappy GPT via OpenRouter.",
    capabilities: { intelligence: 4, speed: 4, cost: 4 },
    // reasoning tag (2026-11-30 live-catalog check): OR lists efforts
    // xhigh,high,medium,low,none for this id - the missing tag gated
    // thinking off entirely, hiding a native xhigh model.
    tags: ["vision", "reasoning", "tools"],
  },
  {
    id: "google/gemini-3.1-pro-preview",
    provider: "openrouter",
    label: "Gemini 3.1 Pro",
    hint: "OpenRouter",
    description: "Google flagship via OpenRouter.",
    capabilities: { intelligence: 5, speed: 3, cost: 2 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "deepseek/deepseek-v4-pro",
    provider: "openrouter",
    label: "DeepSeek V4 Pro",
    hint: "OpenRouter",
    description: "Open-weight coding model.",
    capabilities: { intelligence: 5, speed: 3, cost: 5 },
    tags: ["reasoning", "tools", "coding"],
  },
  {
    id: "meta-llama/llama-4-maverick",
    provider: "openrouter",
    label: "Llama 4 Maverick",
    hint: "OpenRouter",
    description: "Meta's flagship open multimodal model.",
    capabilities: { intelligence: 4, speed: 3, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "moonshotai/kimi-k2.5",
    provider: "openrouter",
    label: "Kimi K2.5",
    hint: "OpenRouter",
    description: "Moonshot's agentic flagship.",
    capabilities: { intelligence: 5, speed: 3, cost: 4 },
    tags: ["vision", "reasoning", "tools", "coding"], // reasoning tag (2026-11-30 live-catalog check): default_enabled true (effort enum unpublished; gateway translates)
  },
  {
    id: "moonshotai/kimi-k3",
    provider: "openrouter",
    label: "Kimi K3",
    hint: "OpenRouter",
    description: "Moonshot's latest flagship with 1M context and enhanced reasoning.",
    capabilities: { intelligence: 5, speed: 3, cost: 3 },
    tags: ["vision", "reasoning", "tools", "coding"], // reasoning tag (2026-11-30 live-catalog check): efforts max,high,low,none
  },
  {
    id: "qwen/qwen3.7-max",
    provider: "openrouter",
    label: "Qwen 3.7 Max",
    hint: "OpenRouter",
    description: "Alibaba's flagship multilingual reasoner.",
    capabilities: { intelligence: 5, speed: 3, cost: 4 },
    tags: ["reasoning", "tools", "coding"],
  },
  {
    id: "qwen/qwen3.7-plus",
    provider: "openrouter",
    label: "Qwen 3.7 Plus",
    hint: "OpenRouter",
    description: "High-speed balanced model from Alibaba.",
    capabilities: { intelligence: 4, speed: 4, cost: 4 },
    tags: ["reasoning", "tools", "coding"], // reasoning tag (2026-11-30 live-catalog check): default_enabled true
  },
  {
    id: "qwen/qwen3.7-flash",
    provider: "openrouter",
    label: "Qwen 3.7 Flash",
    hint: "OpenRouter",
    description: "Fast, cheap Qwen tier for high-throughput tasks.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["reasoning", "tools"], // reasoning tag (2026-11-30 live-catalog check): default_enabled true
  },
  {
    id: "qwen/qwen3.6-27b",
    provider: "openrouter",
    label: "Qwen 3.6 27B",
    hint: "OpenRouter",
    description: "Compact Qwen for lightweight coding and chat.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["reasoning", "tools", "coding"], // reasoning tag (2026-11-30 live-catalog check): default_enabled true
  },
  {
    id: "z-ai/glm-5.2",
    provider: "openrouter",
    label: "GLM 5.2",
    hint: "OpenRouter",
    description: "Zhipu's 744B MoE flagship coding model with 1M-token context. MIT-licensed.",
    capabilities: { intelligence: 5, speed: 4, cost: 5 },
    tags: ["reasoning", "tools", "coding"],
  },
  {
    id: "z-ai/glm-5.3",
    provider: "openrouter",
    label: "GLM 5.3",
    hint: "OpenRouter",
    description: "Zhipu's newest flagship — 1.3M context, stronger coding and reasoning than GLM 5.2.",
    capabilities: { intelligence: 5, speed: 4, cost: 5 },
    tags: ["reasoning", "tools", "coding"],
  },
  {
    id: "z-ai/glm-5.3-flash",
    provider: "openrouter",
    label: "GLM 5.3 Flash",
    hint: "OpenRouter",
    description: "320B sparse-linear hybrid flagship at flash cost — native multimodal, 1.3M context.",
    capabilities: { intelligence: 5, speed: 5, cost: 5 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "z-ai/glm-5.3-flashx",
    provider: "openrouter",
    label: "GLM 5.3 FlashX",
    hint: "OpenRouter",
    description: "High-speed Flash variant — up to 200 tok/s, native multimodal, 1M context.",
    capabilities: { intelligence: 4, speed: 5, cost: 5 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },

  // ── New OpenRouter additions (July 2026) ───────────────────────────────
  {
    id: "minimax/minimax-m3",
    provider: "openrouter",
    label: "MiniMax M3",
    hint: "OpenRouter",
    description: "Multimodal 1M-context model — agentic work, coding, long-horizon.",
    capabilities: { intelligence: 4, speed: 4, cost: 4 },
    tags: ["vision", "reasoning", "tools", "coding"], // reasoning tag (2026-11-30 live-catalog check): default_enabled true
  },
  {
    id: "google/gemini-3.5-flash-lite",
    provider: "openrouter",
    label: "Gemini 3.5 Flash Lite",
    hint: "OpenRouter",
    description: "Ultra-efficient subagent tier — focused tasks in multi-agent workflows.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["vision", "reasoning", "tools"], // reasoning tag (2026-11-30 live-catalog check): efforts high,medium,low,minimal
  },
  {
    id: "poolside/laguna-s-2.1",
    provider: "openrouter",
    label: "Laguna S 2.1",
    hint: "OpenRouter",
    description: "Poolside's coding agent specialist — 118B MoE, 8B active.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["tools", "coding"],
  },
  {
    id: "thinkingmachines/inkling",
    provider: "openrouter",
    label: "Inkling",
    hint: "OpenRouter",
    description: "Open-weight multimodal MoE — 41B active / 975B total.",
    capabilities: { intelligence: 4, speed: 3, cost: 4 },
    tags: ["vision", "reasoning", "tools", "coding"], // reasoning tag (2026-11-30 live-catalog check): efforts max,high,medium,low,minimal,none
  },
  {
    id: "meituan/longcat-2.0",
    provider: "openrouter",
    label: "LongCat 2.0",
    hint: "OpenRouter",
    description: "Sparse MoE for coding and long-horizon problem solving — 48B/1.6T.",
    capabilities: { intelligence: 4, speed: 3, cost: 4 },
    tags: ["tools", "coding"],
  },
  {
    id: "x-ai/grok-build-0.1",
    provider: "openrouter",
    label: "Grok Build 0.1",
    hint: "OpenRouter",
    description: "xAI's coding-specific model for agentic software engineering.",
    capabilities: { intelligence: 4, speed: 5, cost: 4 },
    tags: ["tools", "coding"],
  },

  // ── Generic OpenAI-compatible (user-defined endpoint) ─────────────────────
  {
    id: "openai-compatible-custom",
    provider: "openai-compatible",
    label: "Custom endpoint",
    hint: "Configurable",
    description: "Any OpenAI-compatible endpoint — local/LAN (Ollama, vLLM, llama.cpp, LM Studio) or remote. Configure in Settings → Models.",
    capabilities: { intelligence: 3, speed: 3, cost: 3 },
  },

  // ── Z.ai (GLM) ─────────────────────────────────────────────────────────────
  {
    id: "glm-5.3",
    provider: "zai",
    label: "GLM 5.3",
    hint: "Flagship",
    description: "Latest flagship reasoning and coding model with 1M-token context.",
    capabilities: { intelligence: 5, speed: 4, cost: 5 },
    tags: ["reasoning", "tools", "coding"],
  },
  {
    id: "glm-5.3-flash",
    provider: "zai",
    label: "GLM 5.3 Flash",
    hint: "Fast",
    description: "Multimodal hybrid-attention flagship at flash cost, 1M context.",
    capabilities: { intelligence: 5, speed: 5, cost: 5 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "glm-5.3-flashx",
    provider: "zai",
    label: "GLM 5.3 FlashX",
    hint: "Turbo",
    description: "High-speed Flash variant — up to 200 tok/s, native multimodal.",
    capabilities: { intelligence: 4, speed: 5, cost: 5 },
    tags: ["vision", "reasoning", "tools", "coding"],
  },
  {
    id: "glm-5.2",
    provider: "zai",
    label: "GLM 5.2",
    hint: "Flagship",
    description: "Latest 744B MoE flagship coding and reasoning model with 1M-token context.",
    capabilities: { intelligence: 5, speed: 4, cost: 5 },
    tags: ["reasoning", "tools", "coding"],
  },
  {
    id: "glm-5.1",
    provider: "zai",
    label: "GLM 5.1",
    hint: "Fast",
    description: "Advanced reasoning with ultra-fast inference.",
    capabilities: { intelligence: 4, speed: 5, cost: 5 },
    tags: ["reasoning", "tools", "coding"],
  },
  {
    id: "glm-4.7",
    provider: "zai",
    label: "GLM 4.7",
    hint: "Stable",
    description: "Production-stable GLM model.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["tools", "coding"],
  },
  // ── Subscription CLIs ─────────────────────────────────────────────────────
  // These spawn the official CLI (claude / codex) with the user's subscription
  // login; the CLI's own tools and approval protocol run the turn (docs/
  // subscription-oauth.md section 8). Model ids are the CLIs' own aliases,
  // NOT the API catalog - availability is plan-gated and errors come from
  // the CLI. `cost` is 5 because a subscription turn bills the plan, not
  // tokens (usage ledger marks these rows "included in plan").
  {
    id: "claude-opus-cli",
    provider: "claude-cli",
    label: "Claude Code Opus",
    hint: "Max",
    description: "Claude Code on your Claude subscription. Opus-class model; the CLI runs the tools.",
    capabilities: { intelligence: 5, speed: 2, cost: 5 },
    tags: ["vision", "tools", "coding"], // vision: CLI sends images natively
  },
  {
    id: "claude-sonnet-cli",
    provider: "claude-cli",
    label: "Claude Code Sonnet",
    hint: "Balanced",
    description: "Claude Code on your Claude subscription. Sonnet-class model; the CLI runs the tools.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "claude-haiku-cli",
    provider: "claude-cli",
    label: "Claude Code Haiku",
    hint: "Fast",
    description: "Claude Code on your Claude subscription. Haiku-class model; the CLI runs the tools.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "codex-cli-astra",
    provider: "codex-cli",
    label: "Codex Astra",
    hint: "Flagship",
    description: "Codex on your ChatGPT subscription. Top-tier model; the CLI runs the tools.",
    capabilities: { intelligence: 5, speed: 3, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "codex-cli-sol",
    provider: "codex-cli",
    label: "Codex Sol",
    hint: "Balanced",
    description: "Codex on your ChatGPT subscription. Balanced model; the CLI runs the tools.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "codex-cli-luna",
    provider: "codex-cli",
    label: "Codex Luna",
    hint: "Fast",
    description: "Codex on your ChatGPT subscription. Fast tier; the CLI runs the tools.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  // Antigravity CLI (agy acp) — subscription models, verified 2026-12-20
  // via `agy models` (Helium / Hydrogen families; cliModelAlias maps
  // helium-high -> configId "gemini-helium" + thought_level "high").
  {
    id: "antigravity-cli-helium-xhigh",
    provider: "antigravity-cli",
    label: "Antigravity Helium (XHigh)",
    hint: "Flagship",
    description: "Antigravity on your Google subscription. Gemini Helium, maximum thinking; the CLI runs the tools.",
    capabilities: { intelligence: 5, speed: 2, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "antigravity-cli-helium-high",
    provider: "antigravity-cli",
    label: "Antigravity Helium (High)",
    hint: "Balanced",
    description: "Antigravity on your Google subscription. Gemini Helium, high thinking; the CLI runs the tools.",
    capabilities: { intelligence: 5, speed: 3, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "antigravity-cli-helium-medium",
    provider: "antigravity-cli",
    label: "Antigravity Helium (Medium)",
    hint: "Balanced",
    description: "Antigravity on your Google subscription. Gemini Helium, medium thinking; the CLI runs the tools.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "antigravity-cli-helium-low",
    provider: "antigravity-cli",
    label: "Antigravity Helium (Low)",
    hint: "Fast",
    description: "Antigravity on your Google subscription. Gemini Helium, low thinking; the CLI runs the tools.",
    capabilities: { intelligence: 4, speed: 5, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "antigravity-cli-hydrogen-xhigh",
    provider: "antigravity-cli",
    label: "Antigravity Hydrogen (XHigh)",
    hint: "Flagship",
    description: "Antigravity on your Google subscription. Gemini 4 Hydrogen, maximum thinking; the CLI runs the tools.",
    capabilities: { intelligence: 5, speed: 2, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "antigravity-cli-hydrogen-high",
    provider: "antigravity-cli",
    label: "Antigravity Hydrogen (High)",
    hint: "Balanced",
    description: "Antigravity on your Google subscription. Gemini 4 Hydrogen, high thinking; the CLI runs the tools.",
    capabilities: { intelligence: 4, speed: 3, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "antigravity-cli-hydrogen-medium",
    provider: "antigravity-cli",
    label: "Antigravity Hydrogen (Medium)",
    hint: "Balanced",
    description: "Antigravity on your Google subscription. Gemini 4 Hydrogen, medium thinking; the CLI runs the tools.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  {
    id: "antigravity-cli-hydrogen-low",
    provider: "antigravity-cli",
    label: "Antigravity Hydrogen (Low)",
    hint: "Fast",
    description: "Antigravity on your Google subscription. Gemini 4 Hydrogen, low thinking; the CLI runs the tools.",
    capabilities: { intelligence: 3, speed: 5, cost: 5 },
    tags: ["vision", "tools", "coding"],
  },
  // ACP subscription CLIs (T3 parity 2026-12-28). One entry per provider:
  // these CLIs pick their own default model per login; KAI exposes a single
  // "Auto" alias and the ACP config option is best-effort (a rejected
  // session/set_config_option never kills the turn).
  {
    id: "opencode-cli-auto",
    provider: "opencode-cli",
    label: "OpenCode (Auto)",
    hint: "Subscription",
    description: "OpenCode on your subscription. The CLI runs the tools; model follows your OpenCode login.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["tools", "coding"],
  },
  {
    id: "copilot-cli-auto",
    provider: "copilot-cli",
    label: "Copilot (Auto)",
    hint: "Subscription",
    description: "GitHub Copilot on your Copilot plan. The CLI runs the tools; model follows your Copilot account.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["tools", "coding"],
  },
  {
    id: "kiro-cli-auto",
    provider: "kiro-cli",
    label: "Kiro (Auto)",
    hint: "Subscription",
    description: "Kiro on your Kiro account. The CLI runs the tools; model follows your Kiro login.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["tools", "coding"],
  },
  {
    id: "pi-cli-auto",
    provider: "pi-cli",
    label: "Pi (Auto)",
    hint: "Subscription",
    description: "Pi on your pi.dev account. The CLI runs the tools; model follows your Pi login.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["tools", "coding"],
  },
  {
    id: "muse-cli-auto",
    provider: "muse-cli",
    label: "Muse Code (Auto)",
    hint: "Subscription",
    description: "Muse Code on your Meta account. The CLI runs the tools; model follows your Muse login.",
    capabilities: { intelligence: 4, speed: 4, cost: 5 },
    tags: ["tools", "coding"],
  },
] as const satisfies readonly ModelInfo[];

export type ModelId = (typeof MODELS)[number]["id"];

/** Resolvers populated by dynamic model sources (the OpenRouter models store,
 *  the local OpenAI-compatible endpoint store) so getModel() can find models
 *  that aren't in the hardcoded MODELS array. */
const externalModelLookups: Array<(id: string) => ModelInfo | undefined> = [];
export function registerExternalModelLookup(fn: (id: string) => ModelInfo | undefined): void {
  // Replace an existing source rather than stacking duplicates (the OpenRouter
  // store registers repeatedly on each fetch).
  const i = externalModelLookups.indexOf(fn);
  if (i >= 0) externalModelLookups[i] = fn;
  else externalModelLookups.push(fn);
}
function lookupExternal(id: string): ModelInfo | undefined {
  for (const fn of externalModelLookups) {
    const hit = fn(id);
    if (hit) return hit;
  }
  return undefined;
}

// ── Local / LAN OpenAI-compatible endpoints (2026-12-24) ────────────────────

/** Legacy single custom-endpoint slot id (Settings → Models → "Custom
 *  endpoint"). Stays in the hardcoded registry; every "+"-added endpoint
 *  (below) is a SEPARATE picker entry so several local/LAN servers can run
 *  side by side (e.g. LM Studio on :1234 AND vLLM on sparky.local:8000). */
export const LEGACY_COMPAT_MODEL_ID = "openai-compatible-custom";

/** One user-defined OpenAI-compatible endpoint (Settings → Models →
 *  "+ Local / LAN endpoint"). `id` is a stable slug; the picker/registry id
 *  is `local-${id}` so a saved selection survives label edits. */
export type LocalCompatEndpoint = {
  id: string;
  /** Short label shown in the picker. */
  name: string;
  /** Base URL, e.g. http://127.0.0.1:1234/v1 or http://sparky.local:8000/v1. */
  baseURL: string;
  /** Model id the endpoint serves (sent as the OpenAI `model` param). */
  modelId: string;
  /** Per-endpoint context override in tokens (0/absent = registry default). */
  contextSize?: number;
  /** Per-endpoint vision override. Absent = fall back to the shared
   *  OpenAI-compatible Vision preference. */
  vision?: VisionOverride;
  /** Per-endpoint reasoning effort. Absent = fall back to the shared
   *  OpenAI-compatible Reasoning preference. */
  thinkingMode?: ThinkingMode;
};

export function localEndpointModelId(epId: string): string {
  return `local-${epId}`;
}

/** Mirror of the persisted endpoint list (pushed by the preferences sync). */
const localEndpoints = new Map<string, LocalCompatEndpoint>();

/** Push the current endpoint list (Settings → Models) into the registry.
 *  Full replace — removed endpoints must not linger in the picker. */
export function registerLocalEndpoints(
  eps: readonly LocalCompatEndpoint[],
): void {
  localEndpoints.clear();
  for (const ep of eps) {
    if (!ep.id) continue;
    localEndpoints.set(ep.id, ep);
  }
}

/** Resolve a picker model id (`local-<endpoint id>`) back to its endpoint. */
export function getLocalCompatEndpointForModel(
  modelId: string,
): LocalCompatEndpoint | undefined {
  if (!modelId.startsWith("local-")) return undefined;
  return localEndpoints.get(modelId.slice("local-".length));
}

export function localCompatEndpointModelInfo(
  ep: LocalCompatEndpoint,
): ModelInfo {
  return {
    id: localEndpointModelId(ep.id),
    provider: "openai-compatible",
    label: ep.name.trim() || `Local (${ep.id})`,
    hint: "Local / LAN",
    description: `OpenAI-compatible endpoint at ${
      ep.baseURL.trim() || "(no URL)"
    }, model id "${ep.modelId.trim() || "(unset)"}".`,
    capabilities: { intelligence: 3, speed: 3, cost: 3 },
    tags: ["tools"],
  };
}

/** Picker pool for the current endpoint list (in persisted order). */
export function localCompatEndpointModelInfos(): ModelInfo[] {
  return [...localEndpoints.values()].map(localCompatEndpointModelInfo);
}

/** Row label for a picker model: the legacy custom-endpoint slot shows the
 *  CONFIGURED MODEL ID (its "name") instead of the generic
 *  "Custom endpoint" catalog label - the trigger already does this, the
 *  dropdown row used to stay generic, hiding what the slot actually runs. */
export function modelDisplayLabel(
  model: Pick<ModelInfo, "id" | "label">,
  compatModelId: string | undefined | null,
): string {
  if (model.id === LEGACY_COMPAT_MODEL_ID) {
    const id = compatModelId?.trim();
    if (id) return id;
  }
  return model.label;
}

/** Resolve the vision override for a picker model id: a per-ENDPOINT
 *  override wins; absent falls back to the shared OpenAI-compatible
 *  preference (the caller passes it - the config module stays
 *  preference-free). null when the id is not a local-* endpoint. */
export function localEndpointVisionOverride(
  modelId: string,
  fallback: VisionOverride,
): VisionOverride | null {
  const ep = getLocalCompatEndpointForModel(modelId);
  if (!ep) return null;
  return ep.vision ?? fallback;
}

/** Resolve the reasoning effort for a picker model id the same way. */
export function localEndpointThinkingMode(
  modelId: string,
  fallback: ThinkingMode,
): ThinkingMode | null {
  const ep = getLocalCompatEndpointForModel(modelId);
  if (!ep) return null;
  return ep.thinkingMode ?? fallback;
}

// Stable fn: registered ONCE so getModel()/isKnownModelId() resolve endpoint
// entries from the live map above (the list registry replaces by identity,
// so re-registration per sync would stack duplicates).
function localEndpointLookup(id: string): ModelInfo | undefined {
  const ep = getLocalCompatEndpointForModel(id);
  return ep ? localCompatEndpointModelInfo(ep) : undefined;
}
registerExternalModelLookup(localEndpointLookup);

/** True when the id resolves to a REAL catalog entry (hardcoded registry or
 *  a dynamic OpenRouter model), false when getModel would fall back to the
 *  synthetic "Unknown" entry. Surfaces that list raw persisted ids
 *  (favorites, recents) use this to skip ids that outlived the registry -
 *  e.g. the removed MemoChain proxy endpoint slot (3.5.4) still favorited
 *  on disk: getModel() would happily synthesize an entry and the Workspaces
 *  card model pill would offer a dead model to click. */
export function isKnownModelId(id: string): boolean {
  return (
    (MODELS as readonly ModelInfo[]).some((x) => x.id === id) ||
    lookupExternal(id) !== undefined
  );
}

/** Ids already warned about in this process (see getModel). */
const warnedUnknownModels = new Set<string>();

export function getModel(id: ModelId): ModelInfo {
  // Check hardcoded models first.
  const m =
    (MODELS as readonly ModelInfo[]).find((x) => x.id === id) ??
    lookupExternal(id);
  if (!m) {
    // Fall back to a synthetic entry instead of crashing. A saved session
    // may reference a model that was removed from MODELS or hasn't loaded
    // yet via the OpenRouter dynamic fetch. The user can switch models.
    // Warn ONCE per id per process: at boot every consumer of the selected
    // model id (pickers, capability checks, meta, context math) resolves
    // before the OpenRouter dynamic list lands, which used to spam the
    // on-disk log with dozens of identical warnings for one unknown id.
    if (!warnedUnknownModels.has(id)) {
      warnedUnknownModels.add(id);
      console.warn(`Unknown model "${id}" — using synthetic fallback.`);
    }
    return {
      id,
      provider: "openrouter" as ProviderId,
      label: id.split("/").pop() ?? id,
      hint: "Unknown",
      description: `Model "${id}" not found in the registry. You may need to switch to a known model.`,
      capabilities: { intelligence: 3, speed: 3, cost: 3 },
    };
  }
  return m;
}

export const DEFAULT_MODEL_ID: ModelId = "gpt-5.4-mini";

/** Approximate context window (in tokens) per model. Used for the
 *  context-usage indicator in the AI mini-window header. Conservative
 *  estimates — actual provider limits may shift. */
export const MODEL_CONTEXT_LIMITS: Record<string, number> = {
  "gpt-5.6-sol": 1_050_000,
  "gpt-5.6-terra": 1_050_000,
  "gpt-5.6-luna": 1_050_000,
  "gpt-5.5": 1_050_000,
  "gpt-5.4-mini": 400_000,
  "gpt-5.4-nano": 400_000,
  "gpt-5.3-codex": 400_000,
  "claude-fable-5": 1_000_000,
  "claude-opus-5": 1_000_000,
  "claude-sonnet-5": 1_000_000,
  "claude-opus-4-8": 1_000_000,
  "claude-opus-4-7": 1_000_000,
  "claude-sonnet-4-6": 1_000_000,
  "claude-haiku-4-5": 200_000,
  "claude-opus-4-6": 1_000_000,
  "gemini-3.6-flash": 1_000_000,
  "gemini-4-neon": 1_048_576,
  "gemini-4-carbon": 1_048_576,
  "gemini-4-hydrogen": 1_048_576,
  "google/gemini-4-neon": 1_048_576,
  "google/gemini-4-carbon": 1_048_576,
  "google/gemini-4-hydrogen": 1_048_576,
  "gemini-3.1-pro": 1_000_000,
  "gemini-3.5-flash": 1_000_000,
  "gemini-2.5-pro": 1_000_000,
  "gemini-2.5-flash": 1_000_000,
  "grok-4.20-reasoning": 2_000_000,
  "grok-4.20-non-reasoning": 2_000_000,
  "grok-4-fast-reasoning": 2_000_000,
  "deepseek-v4-pro": 1_000_000,
  "deepseek-v4-flash": 1_000_000,
  "deepseek-reasoner": 128_000,
  "gpt-oss-120b": 128_000,
  "llama3.3-70b": 128_000,
  "qwen-3-32b": 32_000,
  "openai/gpt-oss-20b": 128_000,
  "llama-3.3-70b-versatile": 128_000,
  "deepseek-r1-distill-llama-70b": 128_000,
  "openai/gpt-5.6-sol": 1_050_000,
  "openai/gpt-5.6-terra": 1_050_000,
  "anthropic/claude-opus-5": 1_000_000,
  "anthropic/claude-sonnet-5": 1_000_000,
  "google/gemini-3.6-flash": 1_000_000,
  "openai/gpt-5.5": 1_050_000,
  "openai/gpt-5.4-mini": 400_000,
  "google/gemini-3.1-pro": 1_000_000,
  "google/gemini-3.1-pro-preview": 1_000_000,
  "deepseek/deepseek-v4-pro": 1_000_000,
  "meta-llama/llama-4-maverick": 1_000_000,
  "moonshotai/kimi-k3": 1_000_000,
  "moonshotai/kimi-k2.5": 262_144,
  "minimax/minimax-m3": 1_048_576,
  "google/gemini-3.5-flash-lite": 1_000_000,
  "poolside/laguna-s-2.1": 1_048_576,
  "thinkingmachines/inkling": 1_048_576,
  "meituan/longcat-2.0": 1_048_756,
  "x-ai/grok-build-0.1": 256_000,
  "qwen/qwen3.7-flash": 1_000_000,
  "qwen/qwen3.7-max": 1_000_000,
  "qwen/qwen3.7-plus": 1_000_000,
  "qwen/qwen3.6-27b": 262_144,
  "z-ai/glm-5.2": 1_000_000,
  "z-ai/glm-5.3": 1_310_720,
  "z-ai/glm-5.3-flash": 1_310_720,
  "z-ai/glm-5.3-flashx": 1_048_576,
  "glm-5.2": 1_000_000,
  "glm-5.3": 1_000_000,
  "glm-5.3-flash": 1_000_000,
  "glm-5.3-flashx": 1_000_000,
  "glm-5.1": 205_000,
  "glm-4.7": 128_000,
  "openai-compatible-custom": 128_000,
  "mistral-large-latest": 131_072,
  "mistral-medium-latest": 32_768,
  "codestral-latest": 256_000,
};

/** Runtime overrides for custom endpoint context sizes, set by the preferences store. */
const customContextOverrides: Record<string, number> = {};

/** Called by the preferences layer to push custom context sizes into the config module. */
/** Dynamic limit registry — populated by the OpenRouter models store at fetch time. */
const dynamicContextLimits: Record<string, number> = {};

export function registerDynamicContextLimits(limits: Record<string, number>): void {
  Object.assign(dynamicContextLimits, limits);
}

export function setCustomContextLimit(modelId: string, size: number): void {
  if (size > 0) customContextOverrides[modelId] = size;
  else delete customContextOverrides[modelId];
}

/** True when the user explicitly configured a custom context size for this
 *  model (Settings -> Models -> Context (tokens) for local/compat endpoints).
 *  Distinguishes an explicit user override (which MemoChain honors at the
 *  capped min(125k, 60%) rule)
 *  from a cloud registry limit (which follows the cached overflow-guard or
 *  the 125k capped ceiling for MemoChain's hot window). */
export function hasCustomContextLimit(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const override = customContextOverrides[modelId];
  return typeof override === "number" && override > 0;
}

/** Global MemoChain default (2026-12-01), pushed from the preferences store
 *  by `preferences.ts syncMemoChainDefault`. Replaces the former per-model
 *  `memoChainModelIds` set: MemoChain capsules are per-session and
 *  model-agnostic, so toggling by session (with a global default) preserves
 *  capsule continuity when switching models mid-chat. */
let memoChainDefault = false;

/** Push the persisted global MemoChain default into the config module. */
export function setMemoChainDefault(enabled: boolean): void {
  memoChainDefault = enabled === true;
}

/** Read the current global MemoChain default (non-reactive). */
export function getMemoChainDefault(): boolean {
  return memoChainDefault;
}

/** Tunable MemoChain hot-window ceiling (2026-12-17): the absolute token cap
 *  for the CAPPED fold policies (custom local override and no-discount cloud)
 *  — hot = min(ceiling, 60% of the model's context window). Pushed from the
 *  preferences store by `preferences.ts syncMemoChainCeiling`. Default 125k
 *  (see MEMOCHAIN_HOT_CEILING in lib/memochain.ts). */
export const MEMOCHAIN_HOT_CEILING_DEFAULT = 125_000;
export const MEMOCHAIN_HOT_CEILING_MIN = 20_000;
export const MEMOCHAIN_HOT_CEILING_MAX = 500_000;

let memoChainHotCeiling = MEMOCHAIN_HOT_CEILING_DEFAULT;

/** Push the persisted ceiling into the config module. Out-of-range or
 *  non-finite values fall back to the default (same clamp contract as the
 *  preferences store's clampMemoChainHotCeiling). */
export function setMemoChainHotCeiling(value: number | null | undefined): void {
  const n = Number(value);
  memoChainHotCeiling =
    Number.isFinite(n) && n > 0
      ? Math.min(
          MEMOCHAIN_HOT_CEILING_MAX,
          Math.max(MEMOCHAIN_HOT_CEILING_MIN, Math.round(n)),
        )
      : MEMOCHAIN_HOT_CEILING_DEFAULT;
}

/** Read the current fold-ceiling override (non-reactive). */
export function getMemoChainHotCeiling(): number {
  return memoChainHotCeiling;
}

/** Resolve whether MemoChain durable memory is active for a session:
 *  - Explicit per-session override (`true` / `false`) always wins.
 *  - `undefined` (unset) inherits the global default (`memoChainDefault`). */
export function isMemoChainEnabled(sessionOverride?: boolean): boolean {
  if (typeof sessionOverride === "boolean") return sessionOverride;
  return memoChainDefault;
}

/** Global Code mode default (2026-12-03), pushed from the preferences store
 *  by `preferences.ts syncCodeModeDefault`. Sessions with an explicit /code
 *  override keep it; unset sessions inherit this. */
let codeModeDefault = false;

export function setCodeModeDefault(enabled: boolean): void {
  codeModeDefault = enabled === true;
}

export function getCodeModeDefault(): boolean {
  return codeModeDefault;
}

/** Resolve whether Code mode is active for a session: explicit per-session
 *  override wins; unset inherits the global default. */
export function isCodeModeEnabled(sessionOverride?: boolean): boolean {
  if (typeof sessionOverride === "boolean") return sessionOverride;
  return codeModeDefault;
}

export function getModelContextLimit(modelId: string | undefined): number {
  if (!modelId) return 128_000;
  const override = customContextOverrides[modelId];
  if (override && override > 0) return override;
  if (MODEL_CONTEXT_LIMITS[modelId] != null) return MODEL_CONTEXT_LIMITS[modelId];
  if (dynamicContextLimits[modelId] != null) return dynamicContextLimits[modelId];
  return 128_000;
}

export type ModelPricing = {
  input: number;
  output: number;
  cacheRead?: number;
};

export const MODEL_PRICING: Record<string, ModelPricing> = {
  // Checked 2026-11-27 against OpenRouter live catalog + docs.z.ai pricing.
  // OpenRouter per-token prices multiplied to $/1M.
  "gpt-5.6-sol": { input: 4, output: 20, cacheRead: 0.4 },
  "gpt-5.6-terra": { input: 2, output: 12, cacheRead: 0.2 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cacheRead: 0.02 },
  "gpt-5.5": { input: 5, output: 30, cacheRead: 0.5 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cacheRead: 0.075 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25, cacheRead: 0.02 },
  "gpt-5.3-codex": { input: 1.75, output: 14, cacheRead: 0.175 },
  "claude-fable-5": { input: 10, output: 50, cacheRead: 1.0 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-7": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1 },
  "gemini-3.6-flash": { input: 0.75, output: 3.75, cacheRead: 0.075 },
  // Gemini 4 pricing checked 2026-11-27: Carbon introductory $2/$10 through
  // 2026-11-30, then $4/$20; Neon $3/$15 stable; Hydrogen $1.50/$7.50 stable
  // (only Gemini 4 on the free tier).
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.3 },
  "gemini-4-carbon": { input: 2, output: 10, cacheRead: 0.2 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.15 },
  "gemini-3.1-pro": { input: 2, output: 12, cacheRead: 0.2 },
  "gemini-3.5-flash": { input: 1.5, output: 9, cacheRead: 0.15 },
  "gemini-2.5-pro": { input: 1.25, output: 10, cacheRead: 0.125 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.03 },
  "grok-4.20-reasoning": { input: 1.25, output: 2.5, cacheRead: 0.2 },
  "grok-4.20-non-reasoning": { input: 1.25, output: 2.5, cacheRead: 0.2 },
  "grok-4-fast-reasoning": { input: 0.2, output: 0.5 },
  // DeepSeek bills peak/off-peak (off-peak = half). Off-peak listed here;
  // peak is 2x. Legacy deepseek-v4-flash is served by V4.1-Flash at the Flash
  // price (docs.deepseek.com, checked 2026-11-27).
  "deepseek-v4-pro": { input: 0.66, output: 1.98, cacheRead: 0.022 },
  "deepseek-v4-flash": { input: 0.15, output: 0.6, cacheRead: 0.003 },
  // R1/reasoner: last official DeepSeek listing (no longer on the pricing
  // page; OpenRouter's r1-0528 mirrors it).
  "deepseek-reasoner": { input: 0.55, output: 2.19, cacheRead: 0.14 },
  // Cerebras developer tier (cerebras.ai/pricing, checked 2026-11-15).
  "gpt-oss-120b": { input: 0.35, output: 0.75 },
  "z-ai/glm-5.2": { input: 0.62, output: 2.42, cacheRead: 0.14 },
  "z-ai/glm-5.2[1m]": { input: 1.4, output: 4.4, cacheRead: 0.26 },
  "glm-5.2": { input: 1.4, output: 4.4, cacheRead: 0.26 },
  "glm-5.2[1m]": { input: 1.4, output: 4.4, cacheRead: 0.26 },
  "glm-5.1": { input: 1.4, output: 4.4, cacheRead: 0.26 },
  "glm-4.7": { input: 0.6, output: 2.2, cacheRead: 0.11 },
  "z-ai/glm-5.3": { input: 0.07, output: 1.4, cacheRead: 0.069 },
  "z-ai/glm-5.3-flash": { input: 0.15, output: 0.5, cacheRead: 0.03 },
  "z-ai/glm-5.3-flashx": { input: 0.37, output: 1.25, cacheRead: 0.075 },
  "glm-5.3": { input: 1.4, output: 4.4, cacheRead: 0.26 },
  "glm-5.3-flash": { input: 0.15, output: 0.5, cacheRead: 0.03 },
  "glm-5.3-flashx": { input: 0.37, output: 1.25, cacheRead: 0.075 },
  "qwen/qwen3.7-max": { input: 1.475, output: 4.425, cacheRead: 0.295 },
  "qwen/qwen3.7-plus": { input: 0.32, output: 1.28, cacheRead: 0.064 },
  "qwen/qwen3.7-flash": { input: 0.03, output: 0.13, cacheRead: 0.006 },
  "moonshotai/kimi-k3": { input: 0.192, output: 16, cacheRead: 0.182 },
  "minimax/minimax-m3": { input: 0.3, output: 1.2, cacheRead: 0.06 },
  "google/gemini-3.5-flash-lite": { input: 0.3, output: 2.5, cacheRead: 0.03 },
  "poolside/laguna-s-2.1": { input: 0.09, output: 0.18, cacheRead: 0.009 },
  "thinkingmachines/inkling": { input: 1.0, output: 4.05, cacheRead: 0.17 },
  "meituan/longcat-2.0": { input: 0.3, output: 1.2, cacheRead: 0.006 },
  "x-ai/grok-build-0.1": { input: 1.0, output: 2.0 },
  "qwen/qwen3.6-27b": { input: 0.32, output: 3.2 },
};

/** Dynamic pricing registry — populated by the OpenRouter models store at fetch time. */
const dynamicPricing: Record<string, ModelPricing> = {};

export function registerDynamicPricing(pricing: Record<string, ModelPricing>): void {
  Object.assign(dynamicPricing, pricing);
}

/**
 * $/1M tokens for a model, or null when KAI has no price for it. Checks the
 * hand-maintained registry first, then the OpenRouter catalog fetched at
 * runtime. This is the ONLY pricing lookup the UI may use: the bundled
 * `tokenlens` catalog resolved just 12 of the 69 registry models and priced
 * the rest at $0.00, which is worse than admitting we do not know.
 */
export function getModelPricing(modelId: string | undefined): ModelPricing | null {
  if (!modelId) return null;
  return MODEL_PRICING[modelId] ?? dynamicPricing[modelId] ?? null;
}

/** Cache-discount fold policy (2026-12-10): true when the provider's cache
 *  reads cost >= 80% of fresh input — i.e. prompt caching exists but saves
 *  almost nothing (z-ai/glm-5.3 on OpenRouter: 0.069 vs 0.07). MemoChain's
 *  late-folding "overflow guard" exists to protect a CHEAP cached prefix;
 *  with no discount that rationale is void and it folds early instead
 *  (see foldLimitsFor's noCacheDiscount arm). False for cheap caches
 *  (DeepSeek 0.03, Anthropic 0.10, Gemini 0.10) and — deliberately — for
 *  UNKNOWN pricing: "no price reported" must fail safe to the 85% guard,
 *  because some providers cache without publishing prices. Local custom
 *  endpoints never consult this (their min(125k, 60%) capped rule already
 *  fires early); the caller gates on customOverride before using this. */
export function cacheHasNoDiscount(modelId: string | undefined): boolean {
  const p = getModelPricing(modelId);
  if (!p || !p.cacheRead || !p.input || p.input <= 0) return false;
  return p.cacheRead / p.input >= 0.8;
}

export function estimateCost(
  modelId: string | undefined,
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number },
): number | null {
  const p = getModelPricing(modelId);
  if (!p) return null;
  const fresh = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const cached = usage.cachedInputTokens;
  return (
    (fresh * p.input + cached * (p.cacheRead ?? p.input) + usage.outputTokens * p.output) /
    1_000_000
  );
}
