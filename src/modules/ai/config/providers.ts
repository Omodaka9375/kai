export const KEYRING_SERVICE = "kai";

export type ProviderId =
  | "openai"
  | "anthropic"
  | "google"
  | "xai"
  | "cerebras"
  | "groq"
  | "deepseek"
  | "mistral"
  | "openrouter"
  | "openai-compatible"
  | "zai"
  | "assemblyai"
  | "brave"
  | "claude-cli"
  | "codex-cli"
  | "antigravity-cli"
  | "opencode-cli"
  | "copilot-cli"
  | "kiro-cli"
  | "pi-cli"
  | "muse-cli";

export type ProviderInfo = {
  id: ProviderId;
  label: string;
  keyringAccount: string;
  keyPrefix: string | null;
  consoleUrl: string;
  /** Provider accepts (but does not require) an API key. */
  keyOptional?: boolean;
  /** Subscription-CLI provider: no API key, the user's CLI login (claude /
   *  codex) backs the run. Settings shows a status card, not a key card. */
  cli?: { program: string; loginHint: string };
};

export const PROVIDERS: readonly ProviderInfo[] = [
  {
    id: "openai",
    label: "OpenAI",
    keyringAccount: "openai-api-key",
    keyPrefix: "sk-",
    consoleUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    keyringAccount: "anthropic-api-key",
    keyPrefix: "sk-ant-",
    consoleUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    id: "google",
    label: "Google",
    keyringAccount: "google-api-key",
    keyPrefix: null,
    consoleUrl: "https://aistudio.google.com/apikey",
  },
  {
    id: "xai",
    label: "xAI",
    keyringAccount: "xai-api-key",
    keyPrefix: "xai-",
    consoleUrl: "https://console.x.ai/",
  },
  {
    id: "cerebras",
    label: "Cerebras",
    keyringAccount: "cerebras-api-key",
    keyPrefix: "csk-",
    consoleUrl: "https://cloud.cerebras.ai/",
  },
  {
    id: "groq",
    label: "Groq",
    keyringAccount: "groq-api-key",
    keyPrefix: "gsk_",
    consoleUrl: "https://console.groq.com/keys",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    keyringAccount: "deepseek-api-key",
    keyPrefix: "sk-",
    consoleUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "mistral",
    label: "Mistral",
    keyringAccount: "mistral-api-key",
    keyPrefix: null,
    consoleUrl: "https://console.mistral.ai/api-keys/",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    keyringAccount: "openrouter-api-key",
    keyPrefix: "sk-or-",
    consoleUrl: "https://openrouter.ai/keys",
  },
  {
    id: "openai-compatible",
    label: "OpenAI Compatible",
    keyringAccount: "openai-compatible-api-key",
    keyPrefix: null,
    consoleUrl: "https://platform.openai.com/docs/api-reference",
    keyOptional: true,
  },
  {
    id: "zai",
    label: "Z.ai (GLM)",
    keyringAccount: "zai-api-key",
    keyPrefix: null,
    consoleUrl: "https://z.ai/model-api",
  },
  {
    // VOICE provider, not a chat-model provider: the key powers AssemblyAI
    // STT (composer mic) and TTS (voice replies) in Settings > Voice. Listed
    // here so it rides the same keychain storage + key card UI; there are
    // NO chat models for this id and none must be added to models.ts.
    id: "assemblyai",
    label: "AssemblyAI",
    keyringAccount: "assemblyai-api-key",
    keyPrefix: null,
    consoleUrl: "https://www.assemblyai.com/dashboard/api-keys",
  },
  {
    // SEARCH provider, not a chat-model provider: the key powers the Brave
    // Search API in web_search (engine ladder's top rung). Listed here so it
    // rides the same keychain storage + key card UI; there are NO chat
    // models for this id and none must be added to models.ts - reaching
    // buildLanguageModel with this id throws (same contract as assemblyai).
    // Brave is the only major search API with its OWN index (no Google/Bing
    // dependency - Microsoft retired the Bing Search APIs and Google's
    // Custom Search JSON API closes to new customers and shuts down Jan 1,
    // 2027, so the scrape-based fallbacks are on borrowed time).
    id: "brave",
    label: "Brave Search",
    keyringAccount: "brave-search-api-key",
    keyPrefix: null,
    consoleUrl: "https://api-dashboard.search.brave.com/app/keys",
  },
  {
    // SUBSCRIPTION-CLI provider (docs/subscription-oauth.md section 8): the
    // user's Claude Code login backs the run. No key is stored - KAI spawns
    // the `claude` CLI (Rust cli_agent scrubs API-key env vars so the
    // subscription, not an API key, is billed). Settings shows a status
    // card (installed / signed in), NOT a key card.
    id: "claude-cli",
    label: "Claude Code (subscription)",
    keyringAccount: "claude-cli-status",
    keyPrefix: null,
    consoleUrl: "https://claude.ai/download",
    cli: { program: "claude", loginHint: "Run `claude` in a terminal and use /login." },
  },
  {
    // SUBSCRIPTION-CLI provider: the user's ChatGPT sign-in in the Codex CLI
    // backs the run. Same contract as claude-cli - status card, no key.
    id: "codex-cli",
    label: "Codex (subscription)",
    keyringAccount: "codex-cli-status",
    keyPrefix: null,
    consoleUrl: "https://developers.openai.com/codex/",
    cli: { program: "codex", loginHint: "Run `codex login` in a terminal." },
  },
  {
    // SUBSCRIPTION-CLI provider: the user's Google sign-in in the Antigravity
    // CLI (`agy acp`, Agent Client Protocol over stdio) backs the run. Same
    // contract as claude-cli - status card, no key. Google API-key env vars
    // are scrubbed by Rust so the subscription, not an API key, is billed.
    id: "antigravity-cli",
    label: "Antigravity (subscription)",
    keyringAccount: "antigravity-cli-status",
    keyPrefix: null,
    consoleUrl: "https://antigravity.google/",
    cli: {
      program: "agy",
      loginHint: "Install `agy` (antigravity.google) then run `agy login` in a terminal.",
    },
  },
  // ACP-CLI providers (T3 parity 2026-12-28: OpenCode / Copilot / Kiro / Pi /
  // Muse): subscription agents speaking Agent Client Protocol over stdio,
  // driven by the same ACP adapter as antigravity-cli. Keyless — the login
  // lives inside each CLI's own auth store.
  {
    id: "opencode-cli",
    label: "OpenCode (subscription)",
    keyringAccount: "opencode-cli-status",
    keyPrefix: null,
    consoleUrl: "https://opencode.ai/docs/cli/",
    cli: {
      program: "opencode",
      loginHint: "Install `@opencode/cli` then run `opencode login` in a terminal.",
    },
  },
  {
    id: "copilot-cli",
    label: "GitHub Copilot (subscription)",
    keyringAccount: "copilot-cli-status",
    keyPrefix: null,
    consoleUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli",
    cli: {
      program: "copilot",
      loginHint: "npm install -g @github/copilot, then sign in via `copilot` in a terminal (or reuse your gh login).",
    },
  },
  {
    id: "kiro-cli",
    label: "Kiro (subscription)",
    keyringAccount: "kiro-cli-status",
    keyPrefix: null,
    consoleUrl: "https://kiro.dev/docs/cli/",
    cli: {
      program: "kiro-cli",
      loginHint: "Install the Kiro CLI (cli.kiro.dev) then run `kiro-cli login` in a terminal.",
    },
  },
  {
    id: "pi-cli",
    label: "Pi (subscription)",
    keyringAccount: "pi-cli-status",
    keyPrefix: null,
    consoleUrl: "https://pi.dev",
    cli: {
      program: "pi",
      loginHint: "Install Pi (npm i -g @earendil-works/pi-coding-agent) then run `pi` and /login in a terminal.",
    },
  },
  {
    id: "muse-cli",
    label: "Muse Code (subscription)",
    keyringAccount: "muse-cli-status",
    keyPrefix: null,
    consoleUrl: "https://dev.meta.ai/docs/muse-code",
    cli: {
      program: "muse",
      loginHint: "Install Muse Code then run `muse login` in a terminal.",
    },
  },
] as const;

export function getProvider(id: ProviderId): ProviderInfo {
  const p = PROVIDERS.find((x) => x.id === id);
  if (!p) throw new Error(`Unknown provider: ${id}`);
  return p;
}

/** Providers that do not require an API key (local servers, key-optional,
 *  subscription CLIs whose login lives inside the CLI itself). */
export const KEYLESS_PROVIDERS: readonly ProviderId[] = [
  "openai-compatible",
  "claude-cli",
  "codex-cli",
  "antigravity-cli",
  "opencode-cli",
  "copilot-cli",
  "kiro-cli",
  "pi-cli",
  "muse-cli",
] as const;

/** Subscription-CLI providers riding the ACP adapter (all providers whose
 *  turns are `program acp` JSON-RPC sessions — the antigravity-cli bridge
 *  generalized, T3 parity 2026-12-28). */
export const ACP_CLI_PROVIDERS: readonly ProviderId[] = [
  "antigravity-cli",
  "opencode-cli",
  "copilot-cli",
  "kiro-cli",
  "pi-cli",
  "muse-cli",
] as const;

export function isAcpCliProvider(id: ProviderId): boolean {
  return ACP_CLI_PROVIDERS.includes(id);
}

/** True for subscription-CLI providers (claude-cli / codex-cli / the ACP
 *  CLIs): the run is driven by spawning the official CLI; there is no
 *  LanguageModel and no API key. Settings renders a status card for these. */
export function isCliProvider(id: ProviderId): boolean {
  return id === "claude-cli" || id === "codex-cli" || isAcpCliProvider(id);
}

export function providerNeedsKey(id: ProviderId): boolean {
  return !KEYLESS_PROVIDERS.includes(id);
}

/** True for providers that accept an API key — required *or* optional.
 *  Used by Settings to decide whether to render a key card at all.
 *  Subscription-CLI providers never render a key card (status card instead). */
export function providerSupportsKey(id: ProviderId): boolean {
  if (isCliProvider(id)) return false;
  if (providerNeedsKey(id)) return true;
  const p = getProvider(id);
  return !!p.keyOptional;
}

export const OPENAI_COMPATIBLE_DEFAULT_BASE_URL = "";