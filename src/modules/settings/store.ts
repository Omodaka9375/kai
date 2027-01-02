import {
  DEFAULT_MODEL_ID,
  MEMOCHAIN_HOT_CEILING_DEFAULT as CONFIG_MEMOCHAIN_HOT_CEILING_DEFAULT,
  MEMOCHAIN_HOT_CEILING_MAX as CONFIG_MEMOCHAIN_HOT_CEILING_MAX,
  MEMOCHAIN_HOT_CEILING_MIN as CONFIG_MEMOCHAIN_HOT_CEILING_MIN,
  OPENAI_COMPATIBLE_DEFAULT_BASE_URL,
  type LocalCompatEndpoint,
  type ModelId,
  type ThinkingMode,
  type VisionOverride,
} from "@/modules/ai/config";
import type { KeyBinding, ShortcutId } from "@/modules/shortcuts/shortcuts";
import {
  DEFAULT_REPLY_STYLE,
  sanitizeReplyStyle,
  type ReplyStyle,
} from "@/modules/ai/lib/replyStyle";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { LazyStore } from "@tauri-apps/plugin-store";

export type ThemePref = "system" | "light" | "dark";

export const EDITOR_THEMES = [
  "atomone",
  "aura",
  "copilot",
  "github-dark",
  "github-light",
  "nord",
  "tokyo-night",
  "xcode-dark",
  "xcode-light",
] as const;

export type EditorThemeId = (typeof EDITOR_THEMES)[number];

export const EDITOR_THEME_LABELS: Record<EditorThemeId, string> = {
  atomone: "Atom One",
  aura: "Aura",
  copilot: "Copilot",
  "github-dark": "GitHub Dark",
  "github-light": "GitHub Light",
  nord: "Nord",
  "tokyo-night": "Tokyo Night",
  "xcode-dark": "Xcode Dark",
  "xcode-light": "Xcode Light",
};

export type Preferences = {
  theme: ThemePref;
  defaultModelId: ModelId;
  /** Default model for swarm/group persona members with no pin of their
   *  own (Settings -> Models -> Swarm default model). null = follow the
   *  app's selected model (pre-existing behavior). */
  swarmDefaultModelId: ModelId | null;
  editorTheme: EditorThemeId;
  customInstructions: string;
  autostart: boolean;
  restoreWindowState: boolean;
  openaiCompatibleBaseURL: string;
  openaiCompatibleModelId: string;
  /** Global default for MemoChain durable memory (2026-12-01): when true,
   *  new and non-overridden sessions route through the embedded MemoChain
   *  memory handler (bundled weights, verifiable 22,606-byte capsule) instead
   *  of KAI's local summarization/compaction machinery. Individual sessions
   *  can override on/off from the context dropdown or `/memo`. Replaces the
   *  former per-model `memoChainModelIds` picker (auto-migrated on load: any
   *  non-empty legacy list seeds `memoChainEnabled: true`). */
  memoChainEnabled: boolean;
  /** MemoChain hot-window fold ceiling in tokens (2026-12-17): the absolute
   *  cap for the capped fold policies (custom local override + no-discount
   *  cloud), hot = min(ceiling, 60% of the model context window). Default
   *  125,000. Tunable from Settings -> Models -> MemoChain. */
  memoChainHotCeiling: number;
  /** Global default for Code mode (2026-12-03): when true, new and
   *  non-overridden sessions run the /code token diet (coding-core tools
   *  + slim prompt). Individual sessions override with /code or /code off. */
  codeModeEnabled: boolean;
  favoriteModelIds: string[];
  recentModelIds: string[];
  vimMode: boolean;
  editorWordWrap: boolean;
  showHidden: boolean;
  terminalWebglEnabled: boolean;
  terminalFontSize: number;
  terminalScrollback: number;
  zoomLevel: number;
  shortcuts: Record<ShortcutId, KeyBinding[]>;
  /** Preferred shell on Windows: "auto", "cmd", "powershell", "pwsh", or a custom path. */
  defaultShell: string;
  /** Last workspace directory — restored on next launch if no launch dir. */
  lastWorkspaceCwd: string;
  /** Context window size in tokens for OpenAI-compatible model. 0 = use default (128k). */
  openaiCompatibleContextSize: number;
  /** Thinking mode for the OpenAI-compatible endpoint model. off/low/medium/high. */
  openaiCompatibleThinkingMode: ThinkingMode;
  /** Vision capability for the OpenAI-compatible endpoint model. "auto" =
   *  detect from the model name (vl/vision/llava/…); "on"/"off" override
   *  the detection. */
  openaiCompatibleVision: VisionOverride;
  /** Local/LAN OpenAI-compatible endpoints added via Settings → Models →
   *  "+ endpoint". Each becomes its own picker entry (`local-<id>`). */
  localCompatEndpoints: LocalCompatEndpoint[];
  /** Active UI color theme. "default" uses the built-in Kai palette;
   *  "custom:<id>" selects a user-authored custom theme (2026-12-28). */
  uiThemeId: string;
  /** User-authored custom UI themes (T3 parity 2026-12-28): palette vars +
   *  optional custom CSS. Selected via uiThemeId "custom:<id>". */
  customUiThemes: import("@/modules/theme/customThemes").CustomUiTheme[];
  /** UI language preference (T3 parity 2026-12-28). "system" follows the
   *  OS language; otherwise a concrete locale id from locales.ts. */
  uiLanguage: import("./themeLocaleReexport").LocalePref;
  /** List of recently opened projects/folders. */
  recentProjects: string[];
  /** Per-project last-used model ID. Keys are normalized workspace roots. */
  projectModelIds: Record<string, string>;
  /** Max steps a subagent may take before it is stopped. Default 24. */
  subagentMaxSteps: number;
  /** Max steps a main agent turn may take before it stops with the
   *  "Hit the step limit" Continue row. Default 100 (the historical
   *  MAX_AGENT_STEPS). Long coding runs raise this. */
  mainMaxSteps: number;
  /** Extended thinking / reasoning mode. Applies to models tagged "reasoning". */
  thinkingMode: ThinkingMode;
  /** Per-model thinking overrides, keyed by ModelId. A model with no entry
   *  falls back to the global `thinkingMode`. */
  modelThinkingModes: Record<string, ThinkingMode>;
  /** GPG commit signing. Off by default. */
  commitSigningEnabled: boolean;
  /** "auto" sets global git config (all commits signed); "approval" signs only
   *  source-control panel commits after a per-commit confirm. */
  commitSigningMode: "auto" | "approval";
  /** Fingerprint of the user-selected GPG signing key (empty when unset). */
  commitSigningKey: string;
  /** Sidebar width in pixels (persisted across launches). */
  sidebarWidth: number;
  /** Model-picker popover width in pixels (persisted across launches). */
  modelPickerWidth: number;
  /** Active sidebar panel view. */
  sidebarView: "explorer" | "source-control" | "extensions";
  /** Timestamp (ms) of the last automatic update check. */
  updaterLastCheck: number;
  /** Chat font size in pixels for BOTH AI-chat and group-chat panels.
   *  Ctrl+scroll and Ctrl+plus/minus/0 (when an AI/group window is hovered)
   *  adjust it live. */
  chatFontSize: number;
  /** Follow-up behavior while the agent is busy (T3 parity, 2026-12-28):
   *  "steer" injects the message into the running turn's next step (mid-run
   *  steering - the run is never killed); "queue" holds it and sends it as
   *  the next turn once the run settles. */
  followUpBehavior: "steer" | "queue";
  /** SomaFM status-bar radio - opt-in chill music feature. */
  radioEnabled: boolean;
  /** Show the model's inner-thinking (reasoning) blocks in the chat.
   *  On = the animated brain pill that expands to the reasoning text.
   *  Off = reasoning is hidden entirely from the UI. The toggle lives in
   *  Settings -> General -> Chat. */
  showModelThinking: boolean;
  /** Mute desktop (toast) notifications entirely - General -> Notifications.
   *  false (default) = current behavior (toasts only while KAI is hidden);
   *  true = never toast, even when hidden/minimized. */
  notificationsMuted: boolean;
  /** Persisted SomaFM station id (empty = none picked yet). */
  radioStationId: string;
  /** Custom group-chat name pool, one name per line. Empty = built-in pool. */
  groupNamePool: string;
  /** Voice input mode: "api" (OpenAI whisper), "assemblyai" (Universal-3.5
   *  Pro via the Sync STT API), "local" (whisper.cpp), "browser"
   *  (SpeechRecognition fallback). */
  voiceSttMode: "api" | "assemblyai" | "local" | "browser";
  /** Local STT model name (whisper.cpp quantized ggml). */
  voiceSttModel: string;
  /** API STT model id. */
  voiceSttApiModel: string;
  /** How a voice recording ends: "manual" (click to stop — turn-based) or
   *  "auto" (silence detection ends it after speech, one click total).
   *  Browser STT route has no audio access — auto only applies to the
   *  local and API routes. */
  voiceSttEndMode: "manual" | "auto";
  /** Text-to-speech mode: "off" | "api" (OpenAI TTS) | "assemblyai"
   *  (AssemblyAI-TTS-1) | "local" (Piper). */
  voiceTtsMode: "off" | "api" | "assemblyai" | "local";
  /** AssemblyAI TTS voice slug (aai-jane, aai-audrey, ...). */
  voiceTtsAssemblyVoice: string;
  /** API TTS voice (alloy/echo/...). */
  voiceTtsApiVoice: string;
  /** API TTS model id. */
  voiceTtsApiModel: string;
  /** Local TTS voice name (Piper). */
  voiceTtsLocalVoice: string;
  /** Agent network policy. "full" = unrestricted; "lan" = agent web/shell
   *  tools may only reach private/loopback endpoints (no internet). Model
   *  provider calls are NEVER restricted — the agent must stay able to
   *  think. Policy layer, not an OS firewall (that's Sandbox workspaceOnly). */
  networkPolicy: "full" | "lan";
  /** Structured "how to write to me" fields (Settings -> Agents), rendered
   *  into a prompt block next to custom instructions. Inspired by the
   *  HUMANS.md 0.3 draft. Preferences only - never permissions. */
  replyStyle: ReplyStyle;
  /** Standing-authority tools the user explicitly granted via the approval
   *  card's "Always Allow" button — these stop asking for approval in BOTH
   *  Ask and Allow modes. Managed/revoked in Settings → Security.
   *  LEGACY shape (pre-2026-11-25): a global flat list covering EVERY
   *  project. Kept as the migration source and a fallback for projects
   *  with no per-project entry (trusted projects only - new grants go to
   *  standingAuthorityGrantProjects). */
  standingAuthorityAlwaysAllowed: string[];
  /** PER-PROJECT "Always Allow" grants (2026-11-25 security hardening):
   *  canonical project id -> authority tools granted there. A "yes"
   *  clicked in one project must NOT count in a different (possibly
   *  untrusted, freshly cloned) project. This map wins over the legacy
   *  flat list wherever an entry exists for the project. */
  standingAuthorityGrantProjects: Record<string, string[]>;
  /** Workspaces grid card order - project ids in display order. Ids absent
   *  from the array sort after it (natural order). Sanitized on load/write:
   *  strings only, deduped, capped. */
  gridOrder: string[];
  /** Workspaces grid layout SHAPE (2026-12-01): "auto" follows the open-
   *  project count tier (gridLayoutFor); any concrete shape pins the grid
   *  regardless of count (extra projects get no card, same as the cap).
   *  "hero" = one tall left card + a 2x2 right grid (extends to 2x3 for 6-7). */
  gridLayoutShape: GridLayoutShape;
};

const STORE_PATH = "Kai-settings.json";
const KEY_THEME = "theme";
const KEY_DEFAULT_MODEL = "defaultModelId";
const KEY_SWARM_DEFAULT_MODEL = "swarmDefaultModelId";
const KEY_EDITOR_THEME = "editorTheme";
const KEY_CUSTOM_INSTRUCTIONS = "customInstructions";
const KEY_AUTOSTART = "autostart";
const KEY_RESTORE_WINDOW = "restoreWindowState";
const KEY_OPENAI_COMPAT_BASE_URL = "openaiCompatibleBaseURL";
const KEY_OPENAI_COMPAT_MODEL_ID = "openaiCompatibleModelId";
const KEY_MEMOCHAIN_ENABLED = "memoChainEnabled";
const KEY_MEMOCHAIN_HOT_CEILING = "memoChainHotCeiling";
const KEY_CODE_MODE_ENABLED = "codeModeEnabled";
const LEGACY_KEY_MEMOCHAIN_MODELS = "memoChainModelIds";
const KEY_FAVORITE_MODELS = "favoriteModelIds";
const KEY_RECENT_MODELS = "recentModelIds";
const KEY_VIM_MODE = "vimMode";
const KEY_EDITOR_WORD_WRAP = "editorWordWrap";
const KEY_SHOW_HIDDEN = "showHidden";
const LEGACY_KEY_SHOW_HIDDEN_DIRS = "showHiddenDirectories";
const KEY_TERMINAL_WEBGL_ENABLED = "terminalWebglEnabled";
const KEY_TERMINAL_FONT_SIZE = "terminalFontSize";
const KEY_TERMINAL_SCROLLBACK = "terminalScrollback";
const KEY_ZOOM_LEVEL = "zoomLevel";
const KEY_SHORTCUTS = "shortcuts";
const KEY_DEFAULT_SHELL = "defaultShell";
const KEY_LAST_WORKSPACE_CWD = "lastWorkspaceCwd";
const KEY_RECENT_PROJECTS = "recentProjects";
const KEY_COMPAT_CTX_SIZE = "openaiCompatibleContextSize";
const KEY_COMPAT_THINKING = "openaiCompatibleThinkingMode";
const KEY_COMPAT_VISION = "openaiCompatibleVision";
const KEY_LOCAL_COMPAT_ENDPOINTS = "localCompatEndpoints";
const KEY_UI_THEME = "uiThemeId";
const KEY_CUSTOM_UI_THEMES = "customUiThemes";
const KEY_UI_LANGUAGE = "uiLanguage";
const KEY_SUBAGENT_MAX_STEPS = "subagentMaxSteps";
const KEY_MAIN_MAX_STEPS = "mainMaxSteps";
const KEY_THINKING_MODE = "thinkingMode";
const KEY_MODEL_THINKING_MODES = "modelThinkingModes";
const KEY_COMMIT_SIGNING_ENABLED = "commitSigningEnabled";
const KEY_COMMIT_SIGNING_MODE = "commitSigningMode";
const KEY_COMMIT_SIGNING_KEY = "commitSigningKey";
const KEY_SIDEBAR_WIDTH = "sidebarWidth";
const KEY_MODEL_PICKER_WIDTH = "modelPickerWidth";
const KEY_SIDEBAR_VIEW = "sidebarView";

/** Persisted-shape guard for the local/LAN endpoint list (Settings → Models →
 *  "+ endpoint"): drops malformed rows, trims fields, dedupes ids (slug), and
 *  keeps entry order stable so the picker list matches the settings list. */
function sanitizeLocalCompatEndpoints(
  raw: LocalCompatEndpoint[] | undefined | null,
): LocalCompatEndpoint[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LocalCompatEndpoint[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const ep: LocalCompatEndpoint = {
      id: String(row.id ?? "").trim(),
      name: String(row.name ?? "").trim(),
      baseURL: String(row.baseURL ?? "").trim(),
      modelId: String(row.modelId ?? "").trim(),
      ...(typeof row.contextSize === "number" && row.contextSize > 0
        ? { contextSize: Math.round(row.contextSize) }
        : {}),
      ...(row.vision === "on" || row.vision === "off"
        ? { vision: row.vision as VisionOverride }
        : {}),
      ...(typeof row.thinkingMode === "string" &&
      ["off", "low", "medium", "high", "xhigh"].includes(row.thinkingMode)
        ? { thinkingMode: row.thinkingMode as ThinkingMode }
        : {}),
    };
    if (!ep.id || seen.has(ep.id)) continue;
    seen.add(ep.id);
    out.push(ep);
  }
  return out;
}


const KEY_UPDATER_LAST_CHECK = "updaterLastCheck";
const KEY_CHAT_FONT_SIZE = "chatFontSize";
const KEY_RADIO_ENABLED = "radioEnabled";
const KEY_SHOW_MODEL_THINKING = "showModelThinking";
const KEY_NOTIFICATIONS_MUTED = "notificationsMuted";
const KEY_RADIO_STATION = "radioStationId";
const KEY_GROUP_NAME_POOL = "groupNamePool";
/** User-accepted spell-check words (AI input "Add to dictionary"). */
const KEY_SPELL_USER_WORDS = "spellUserWords";
const KEY_VOICE_STT_MODE = "voiceSttMode";
const KEY_VOICE_STT_MODEL = "voiceSttModel";
const KEY_VOICE_STT_API_MODEL = "voiceSttApiModel";
const KEY_VOICE_STT_END_MODE = "voiceSttEndMode";
const KEY_VOICE_TTS_MODE = "voiceTtsMode";
const KEY_VOICE_TTS_API_VOICE = "voiceTtsApiVoice";
const KEY_VOICE_TTS_API_MODEL = "voiceTtsApiModel";
const KEY_VOICE_TTS_LOCAL_VOICE = "voiceTtsLocalVoice";
const KEY_VOICE_TTS_ASSEMBLY_VOICE = "voiceTtsAssemblyVoice";
const KEY_NETWORK_POLICY = "networkPolicy";
const KEY_STANDING_AUTHORITY_ALWAYS_ALLOWED = "standingAuthorityAlwaysAllowed";
const KEY_STANDING_AUTHORITY_GRANT_PROJECTS = "standingAuthorityGrantProjects";
const KEY_REPLY_STYLE = "replyStyle";
const KEY_FOLLOW_UP_BEHAVIOR = "followUpBehavior";
const KEY_GRID_ORDER = "gridOrder";
const KEY_GRID_LAYOUT_SHAPE = "gridLayoutShape";

export const TERMINAL_FONT_SIZE_DEFAULT = 14;
export const TERMINAL_FONT_SIZE_MIN = 8;
export const TERMINAL_FONT_SIZE_MAX = 32;

// ── AI/group chat font size (Settings → General → Chat; Ctrl+scroll / Ctrl+±)
export const CHAT_FONT_SIZE_DEFAULT = 12;
export const CHAT_FONT_SIZE_MIN = 9;
export const CHAT_FONT_SIZE_MAX = 24;

function clampChatFontSize(value: number): number {
  if (!Number.isFinite(value)) return CHAT_FONT_SIZE_DEFAULT;
  return Math.min(
    CHAT_FONT_SIZE_MAX,
    Math.max(CHAT_FONT_SIZE_MIN, Math.round(value)),
  );
}

export async function setChatFontSize(value: number): Promise<void> {
  await writePref(KEY_CHAT_FONT_SIZE, clampChatFontSize(value));
}

export const TERMINAL_FONT_SIZES = [
  10, 12, 13, 14, 15, 16, 18, 20, 22, 24,
] as const;

export const CHAT_FONT_SIZES = [
  9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24,
] as const;

export const TERMINAL_SCROLLBACK_DEFAULT = 2000;
export const TERMINAL_SCROLLBACK_MIN = 200;
export const TERMINAL_SCROLLBACK_MAX = 50_000;
export const TERMINAL_SCROLLBACK_PRESETS = [
  500, 1000, 2000, 5000, 10_000, 25_000,
] as const;

export const DEFAULT_PREFERENCES: Preferences = {
  theme: "system",
  defaultModelId: DEFAULT_MODEL_ID,
  swarmDefaultModelId: null,
  editorTheme: "atomone",
  customInstructions: "",
  autostart: false,
  restoreWindowState: true,
  openaiCompatibleBaseURL: OPENAI_COMPATIBLE_DEFAULT_BASE_URL,
  openaiCompatibleModelId: "",
    memoChainEnabled: false,
  memoChainHotCeiling: CONFIG_MEMOCHAIN_HOT_CEILING_DEFAULT,
    codeModeEnabled: false,
  favoriteModelIds: [],
  recentModelIds: [],
  vimMode: false,
  // Wrap by default: long lines in markdown/text/code fold at the pane edge
  // instead of a horizontal scrollbar. Users who turn it off persist `false`
  // (get(KEY) ?? DEFAULT keeps their explicit choice).
  editorWordWrap: true,
  // Show dotfiles/.git in the explorer by default — developers expect them.
  // Users who turn it off persist `false` (get(KEY) ?? DEFAULT keeps their
  // explicit choice).
  showHidden: true,
  terminalWebglEnabled: true,
  terminalFontSize: TERMINAL_FONT_SIZE_DEFAULT,
  terminalScrollback: TERMINAL_SCROLLBACK_DEFAULT,
  zoomLevel: 1.0,
  shortcuts: {} as Record<ShortcutId, KeyBinding[]>,
  defaultShell: "auto",
  lastWorkspaceCwd: "",
  openaiCompatibleContextSize: 0,
  openaiCompatibleThinkingMode: "off" as ThinkingMode,
  openaiCompatibleVision: "auto" as VisionOverride,
  localCompatEndpoints: [] as LocalCompatEndpoint[],
  uiThemeId: "default",
  customUiThemes: [] as import("@/modules/theme/customThemes").CustomUiTheme[],
  uiLanguage: "system" as import("./themeLocaleReexport").LocalePref,
  recentProjects: [],
  gridOrder: [],
  gridLayoutShape: "auto",
  projectModelIds: {},
  subagentMaxSteps: 24,
  mainMaxSteps: 100,
  thinkingMode: "off" as ThinkingMode,
  modelThinkingModes: {},
  commitSigningEnabled: false,
  commitSigningMode: "auto",
  commitSigningKey: "",
  sidebarWidth: 201,
  modelPickerWidth: 544,
  sidebarView: "explorer",

  updaterLastCheck: 0,
  chatFontSize: CHAT_FONT_SIZE_DEFAULT,
  followUpBehavior: "steer",
  radioEnabled: false,
  showModelThinking: true,
  notificationsMuted: false,
  radioStationId: "",
  groupNamePool: "",
  voiceSttMode: "api",
  voiceSttModel: "base.en",
  voiceSttApiModel: "whisper-1",
  voiceSttEndMode: "manual",
  voiceTtsMode: "off",
    voiceTtsAssemblyVoice: "",
  voiceTtsApiVoice: "alloy",
  voiceTtsApiModel: "gpt-4o-mini-tts",
  voiceTtsLocalVoice: "en_US-lessac-medium",
  networkPolicy: "full",
  replyStyle: DEFAULT_REPLY_STYLE,
  standingAuthorityAlwaysAllowed: [],
  standingAuthorityGrantProjects: {},
};

const store = new LazyStore(STORE_PATH, { defaults: {}, autoSave: 200 });

// LazyStore.onChange only fires within the writing process. The settings
// page lives in a separate webview, so writes there never reach the main
// window's subscribers. Mirror every setter through a Tauri event so any
// window can listen.
const PREFS_CHANGED_EVENT = "Kai://prefs-changed";

async function writePref<T>(key: string, value: T): Promise<void> {
  await store.set(key, value);
  await store.save();
  await emit(PREFS_CHANGED_EVENT, { key, value });
}

export async function loadPreferences(): Promise<Preferences> {
  // Single IPC roundtrip — fetching keys individually fans out to one
  // `plugin:store|get` per setting and is the dominant boot cost.
  const entries = await store.entries();
  const map = new Map<string, unknown>(entries);
  const get = <T>(k: string): T | undefined => map.get(k) as T | undefined;
  return {
    theme: get<ThemePref>(KEY_THEME) ?? DEFAULT_PREFERENCES.theme,
    defaultModelId:
      get<ModelId>(KEY_DEFAULT_MODEL) ?? DEFAULT_PREFERENCES.defaultModelId,
    swarmDefaultModelId:
      get<ModelId>(KEY_SWARM_DEFAULT_MODEL) ??
      DEFAULT_PREFERENCES.swarmDefaultModelId,
    editorTheme:
      get<EditorThemeId>(KEY_EDITOR_THEME) ?? DEFAULT_PREFERENCES.editorTheme,
    customInstructions:
      get<string>(KEY_CUSTOM_INSTRUCTIONS) ??
      DEFAULT_PREFERENCES.customInstructions,
    autostart: get<boolean>(KEY_AUTOSTART) ?? DEFAULT_PREFERENCES.autostart,
    restoreWindowState:
      get<boolean>(KEY_RESTORE_WINDOW) ??
      DEFAULT_PREFERENCES.restoreWindowState,
    openaiCompatibleBaseURL:
      get<string>(KEY_OPENAI_COMPAT_BASE_URL) ??
      DEFAULT_PREFERENCES.openaiCompatibleBaseURL,
    openaiCompatibleModelId:
      get<string>(KEY_OPENAI_COMPAT_MODEL_ID) ??
      DEFAULT_PREFERENCES.openaiCompatibleModelId,
    codeModeEnabled:
      get<boolean>(KEY_CODE_MODE_ENABLED) ??
      DEFAULT_PREFERENCES.codeModeEnabled,
    memoChainEnabled: (() => {
      const explicit = get<boolean>(KEY_MEMOCHAIN_ENABLED);
      if (typeof explicit === "boolean") return explicit;
      // One-way read migration from the former per-model toggle list: if the
      // user had any model enabled, default MemoChain ON so existing sessions
      // keep folding seamlessly without re-configuration.
      const legacy = get<string[]>(LEGACY_KEY_MEMOCHAIN_MODELS);
      if (Array.isArray(legacy) && legacy.some((id) => typeof id === "string" && id.trim().length > 0)) {
        return true;
      }
      return DEFAULT_PREFERENCES.memoChainEnabled;
    })(),
    memoChainHotCeiling: clampMemoChainHotCeiling(
      get<number>(KEY_MEMOCHAIN_HOT_CEILING) ??
        DEFAULT_PREFERENCES.memoChainHotCeiling,
    ),
    favoriteModelIds:
      get<string[]>(KEY_FAVORITE_MODELS) ??
      DEFAULT_PREFERENCES.favoriteModelIds,
    recentModelIds:
      get<string[]>(KEY_RECENT_MODELS) ?? DEFAULT_PREFERENCES.recentModelIds,
    vimMode: get<boolean>(KEY_VIM_MODE) ?? DEFAULT_PREFERENCES.vimMode,
    editorWordWrap:
      get<boolean>(KEY_EDITOR_WORD_WRAP) ?? DEFAULT_PREFERENCES.editorWordWrap,
    showHidden:
      get<boolean>(KEY_SHOW_HIDDEN) ??
      get<boolean>(LEGACY_KEY_SHOW_HIDDEN_DIRS) ??
      DEFAULT_PREFERENCES.showHidden,
    terminalWebglEnabled:
      get<boolean>(KEY_TERMINAL_WEBGL_ENABLED) ??
      DEFAULT_PREFERENCES.terminalWebglEnabled,
    terminalFontSize:
      get<number>(KEY_TERMINAL_FONT_SIZE) ??
      DEFAULT_PREFERENCES.terminalFontSize,
    terminalScrollback: clampScrollback(
      get<number>(KEY_TERMINAL_SCROLLBACK) ??
        DEFAULT_PREFERENCES.terminalScrollback,
    ),

    zoomLevel: get<number>(KEY_ZOOM_LEVEL) ?? DEFAULT_PREFERENCES.zoomLevel,
    shortcuts:
      get<Record<ShortcutId, KeyBinding[]>>(KEY_SHORTCUTS) ??
      DEFAULT_PREFERENCES.shortcuts,
    defaultShell:
      get<string>(KEY_DEFAULT_SHELL) ??
      DEFAULT_PREFERENCES.defaultShell,
    lastWorkspaceCwd:
      get<string>(KEY_LAST_WORKSPACE_CWD) ??
      DEFAULT_PREFERENCES.lastWorkspaceCwd,
    openaiCompatibleContextSize:
      get<number>(KEY_COMPAT_CTX_SIZE) ??
      DEFAULT_PREFERENCES.openaiCompatibleContextSize,
    openaiCompatibleThinkingMode:
      get<ThinkingMode>(KEY_COMPAT_THINKING) ??
      DEFAULT_PREFERENCES.openaiCompatibleThinkingMode,
    openaiCompatibleVision:
      get<VisionOverride>(KEY_COMPAT_VISION) ??
      DEFAULT_PREFERENCES.openaiCompatibleVision,
    localCompatEndpoints: sanitizeLocalCompatEndpoints(
      get<LocalCompatEndpoint[]>(KEY_LOCAL_COMPAT_ENDPOINTS),
    ),
    uiThemeId:
      get<string>(KEY_UI_THEME) ?? DEFAULT_PREFERENCES.uiThemeId,
    customUiThemes: sanitizeCustomUiThemes(
      get<import("@/modules/theme/customThemes").CustomUiTheme[]>(KEY_CUSTOM_UI_THEMES),
    ),
    uiLanguage:
      get<import("./themeLocaleReexport").LocalePref>(KEY_UI_LANGUAGE) ??
      DEFAULT_PREFERENCES.uiLanguage,
    recentProjects:
      get<string[]>("recentProjects") ?? DEFAULT_PREFERENCES.recentProjects,
    projectModelIds:
      get<Record<string, string>>("projectModelIds") ?? DEFAULT_PREFERENCES.projectModelIds,
    subagentMaxSteps:
      get<number>(KEY_SUBAGENT_MAX_STEPS) ?? DEFAULT_PREFERENCES.subagentMaxSteps,
    mainMaxSteps:
      get<number>(KEY_MAIN_MAX_STEPS) ?? DEFAULT_PREFERENCES.mainMaxSteps,
    thinkingMode:
      get<ThinkingMode>(KEY_THINKING_MODE) ?? DEFAULT_PREFERENCES.thinkingMode,
    modelThinkingModes:
      get<Record<string, ThinkingMode>>(KEY_MODEL_THINKING_MODES) ??
      DEFAULT_PREFERENCES.modelThinkingModes,
    commitSigningEnabled:
      get<boolean>(KEY_COMMIT_SIGNING_ENABLED) ??
      DEFAULT_PREFERENCES.commitSigningEnabled,
    commitSigningMode:
      get<"auto" | "approval">(KEY_COMMIT_SIGNING_MODE) ??
      DEFAULT_PREFERENCES.commitSigningMode,
    commitSigningKey:
      get<string>(KEY_COMMIT_SIGNING_KEY) ??
      DEFAULT_PREFERENCES.commitSigningKey,
    sidebarWidth: clampSidebarWidth(
      get<number>(KEY_SIDEBAR_WIDTH) ?? DEFAULT_PREFERENCES.sidebarWidth,
    ),
    modelPickerWidth: clampModelPickerWidth(
      get<number>(KEY_MODEL_PICKER_WIDTH) ?? DEFAULT_PREFERENCES.modelPickerWidth,
    ),
    sidebarView: validSidebarView(get(KEY_SIDEBAR_VIEW)),

    updaterLastCheck:
      get<number>(KEY_UPDATER_LAST_CHECK) ??
      DEFAULT_PREFERENCES.updaterLastCheck,
    chatFontSize: clampChatFontSize(
      get<number>(KEY_CHAT_FONT_SIZE) ?? DEFAULT_PREFERENCES.chatFontSize,
    ),
    radioEnabled:
      get<boolean>(KEY_RADIO_ENABLED) ?? DEFAULT_PREFERENCES.radioEnabled,
    notificationsMuted:
      get<boolean>(KEY_NOTIFICATIONS_MUTED) ??
      DEFAULT_PREFERENCES.notificationsMuted,
    showModelThinking:
      get<boolean>(KEY_SHOW_MODEL_THINKING) ??
      DEFAULT_PREFERENCES.showModelThinking,
      radioStationId:
        get<string>(KEY_RADIO_STATION) ?? DEFAULT_PREFERENCES.radioStationId,
      groupNamePool:
        get<string>(KEY_GROUP_NAME_POOL) ?? DEFAULT_PREFERENCES.groupNamePool,
      voiceSttMode:
        (get<string>(KEY_VOICE_STT_MODE) as Preferences["voiceSttMode"]) ??
        DEFAULT_PREFERENCES.voiceSttMode,
      voiceSttModel:
        get<string>(KEY_VOICE_STT_MODEL) ?? DEFAULT_PREFERENCES.voiceSttModel,
      voiceSttApiModel:
        get<string>(KEY_VOICE_STT_API_MODEL) ?? DEFAULT_PREFERENCES.voiceSttApiModel,
      voiceSttEndMode:
        get<string>(KEY_VOICE_STT_END_MODE) === "auto" ? "auto" : "manual",
      voiceTtsMode:
        (get<string>(KEY_VOICE_TTS_MODE) as Preferences["voiceTtsMode"]) ??
        DEFAULT_PREFERENCES.voiceTtsMode,
      voiceTtsApiVoice:
        get<string>(KEY_VOICE_TTS_API_VOICE) ?? DEFAULT_PREFERENCES.voiceTtsApiVoice,
      voiceTtsApiModel:
        get<string>(KEY_VOICE_TTS_API_MODEL) ?? DEFAULT_PREFERENCES.voiceTtsApiModel,
    voiceTtsLocalVoice:
      get<string>(KEY_VOICE_TTS_LOCAL_VOICE) ?? DEFAULT_PREFERENCES.voiceTtsLocalVoice,
    voiceTtsAssemblyVoice:
      get<string>(KEY_VOICE_TTS_ASSEMBLY_VOICE) ??
      DEFAULT_PREFERENCES.voiceTtsAssemblyVoice,
    networkPolicy:
      get<Preferences["networkPolicy"]>(KEY_NETWORK_POLICY) === "lan"
        ? "lan"
        : "full",
    replyStyle: sanitizeReplyStyle(get<Partial<ReplyStyle>>(KEY_REPLY_STYLE)),
    followUpBehavior:
      get<string>(KEY_FOLLOW_UP_BEHAVIOR) === "queue" ? "queue" : "steer",
    gridOrder: sanitizeGridOrder(get<unknown>(KEY_GRID_ORDER)),
    gridLayoutShape: sanitizeGridLayoutShape(get<unknown>(KEY_GRID_LAYOUT_SHAPE)),
    standingAuthorityAlwaysAllowed:
      get<string[]>(KEY_STANDING_AUTHORITY_ALWAYS_ALLOWED)
        ?.filter((n) => typeof n === "string")
        .filter((n) => STANDING_AUTHORITY_TOOL_IDS.has(n)) ??
      DEFAULT_PREFERENCES.standingAuthorityAlwaysAllowed,
    standingAuthorityGrantProjects: sanitizeGrantProjects(
      get<unknown>(KEY_STANDING_AUTHORITY_GRANT_PROJECTS),
    ),
  };
}

export async function setTheme(value: ThemePref): Promise<void> {
  await writePref(KEY_THEME, value);
}

export async function setRecentProjects(value: string[]): Promise<void> {
  await writePref(KEY_RECENT_PROJECTS, value);
}

/** Bound on per-project model overrides. Projects are keyed by normalized root;
 * without a cap this map grows unboundedly as the user opens new projects. */
const PROJECT_MODEL_IDS_MAX = 200;

export async function setProjectModelId(workspaceRoot: string, modelId: string): Promise<void> {
  const current = await store.get<Record<string, string>>("projectModelIds") ?? {};
  current[workspaceRoot] = modelId;
  // Evict oldest-inserted entries beyond the cap (JS objects preserve string
  // key insertion order), keeping the map from leaking per-project entries.
  const keys = Object.keys(current);
  if (keys.length > PROJECT_MODEL_IDS_MAX) {
    for (const key of keys.slice(0, keys.length - PROJECT_MODEL_IDS_MAX)) {
      delete current[key];
    }
  }
  await writePref("projectModelIds", current);
}

export async function setNetworkPolicy(value: "full" | "lan"): Promise<void> {
  await writePref(KEY_NETWORK_POLICY, value === "lan" ? "lan" : "full");
}

export async function setReplyStyle(value: ReplyStyle): Promise<void> {
  await writePref(KEY_REPLY_STYLE, sanitizeReplyStyle(value));
}

export async function setFollowUpBehavior(
  value: "steer" | "queue",
): Promise<void> {
  await writePref(KEY_FOLLOW_UP_BEHAVIOR, value === "queue" ? "queue" : "steer");
}

/** Workspaces grid card order: project ids only, deduped, capped - a
 *  runaway array would grow the prefs file on every drag. */
const GRID_ORDER_MAX = 64;

function sanitizeGridOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    if (typeof v === "string" && v.trim() !== "" && !out.includes(v)) {
      out.push(v);
    }
    if (out.length >= GRID_ORDER_MAX) break;
  }
  return out;
}

export async function setGridOrder(value: string[]): Promise<void> {
  await writePref(KEY_GRID_ORDER, sanitizeGridOrder(value));
}

/** Workspaces grid shape ids (2026-12-01). Mirrors GRID_LAYOUT_SHAPES in
 *  modules/ai/store/projectChatGrid.ts — duplicated here because store.ts is
 *  the lowest-level module (importing up into the AI module would create a
 *  cycle). projectChatGrid re-exports this type. */
export type GridLayoutShape =
  | "auto"
  | "row"
  | "square"
  | "six"
  | "eight"
  | "hero";

const GRID_LAYOUT_SHAPE_IDS: ReadonlySet<string> = new Set([
  "auto",
  "row",
  "square",
  "six",
  "eight",
  "hero",
]);

function sanitizeGridLayoutShape(value: unknown): GridLayoutShape {
  return typeof value === "string" && GRID_LAYOUT_SHAPE_IDS.has(value)
    ? (value as GridLayoutShape)
    : "auto";
}

export async function setGridLayoutShape(value: GridLayoutShape): Promise<void> {
  await writePref(KEY_GRID_LAYOUT_SHAPE, sanitizeGridLayoutShape(value));
}

/** The standing-authority tools that can carry an Always Allow grant.
 *  MUST stay in lockstep with STANDING_AUTHORITY_TOOLS in
 *  modules/ai/lib/autoApprovePrediction.ts — duplicated here because store.ts
 *  is the lowest-level module (importing up into the AI module would create a
 *  cycle). autoApprovePrediction.test.ts pins the two against each other. */
const STANDING_AUTHORITY_TOOL_IDS: ReadonlySet<string> = new Set([
  "settings_update_restricted",
  "mcp_add_server",
  "create_skill",
  "update_skill",
  "install_skill",
  "watch_create",
  "delete_persona",
  "save_memory",
  "schedule_task",
  "cancel_task",
]);

export async function setStandingAuthorityAlwaysAllowed(
  value: string[],
): Promise<void> {
  const clean = Array.from(
    new Set(value.filter((n) => STANDING_AUTHORITY_TOOL_IDS.has(n))),
  );
  await writePref(KEY_STANDING_AUTHORITY_ALWAYS_ALLOWED, clean);
}

/** Sanitize the per-project grant map: project ids are non-empty strings,
 *  tool names must be in the authority set, lists deduped, project count
 *  capped (a runaway map would grow the prefs file with every grant). */
const GRANT_PROJECTS_MAX = 512;

function sanitizeGrantProjects(value: unknown): Record<string, string[]> {
  if (value == null || typeof value !== "object" || Array.isArray(value))
    return {};
  const out: Record<string, string[]> = {};
  let count = 0;
  for (const [projectId, tools] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (count >= GRANT_PROJECTS_MAX) break;
    if (typeof projectId !== "string" || projectId.trim() === "") continue;
    if (!Array.isArray(tools)) continue;
    const clean = Array.from(
      new Set(
        tools.filter(
          (n): n is string =>
            typeof n === "string" && STANDING_AUTHORITY_TOOL_IDS.has(n),
        ),
      ),
    );
    if (clean.length === 0) continue;
    out[projectId] = clean;
    count++;
  }
  return out;
}

export async function setStandingAuthorityGrantProjects(
  value: Record<string, string[]>,
): Promise<void> {
  await writePref(
    KEY_STANDING_AUTHORITY_GRANT_PROJECTS,
    sanitizeGrantProjects(value),
  );
}

export async function setDefaultModel(value: ModelId): Promise<void> {
  await writePref(KEY_DEFAULT_MODEL, value);
}

export async function setSwarmDefaultModel(value: ModelId | null): Promise<void> {
  await writePref(KEY_SWARM_DEFAULT_MODEL, value);
}

export async function setEditorTheme(value: EditorThemeId): Promise<void> {
  await writePref(KEY_EDITOR_THEME, value);
}

export async function setCustomInstructions(value: string): Promise<void> {
  await writePref(KEY_CUSTOM_INSTRUCTIONS, value);
}

export async function setAutostart(value: boolean): Promise<void> {
  await writePref(KEY_AUTOSTART, value);
}

export async function setRestoreWindowState(value: boolean): Promise<void> {
  await writePref(KEY_RESTORE_WINDOW, value);
}

export async function setRadioEnabled(value: boolean): Promise<void> {
  await writePref(KEY_RADIO_ENABLED, value);
}

export async function setShowModelThinking(value: boolean): Promise<void> {
  await writePref(KEY_SHOW_MODEL_THINKING, value);
}

export async function setNotificationsMuted(value: boolean): Promise<void> {
  await writePref(KEY_NOTIFICATIONS_MUTED, value);
}

export async function setRadioStationId(value: string): Promise<void> {
  await writePref(KEY_RADIO_STATION, value ?? "");
}

export async function setGroupNamePool(value: string): Promise<void> {
  await writePref(KEY_GROUP_NAME_POOL, value ?? "");
}

/** Load the user's personal spell-check dictionary (accepted words). */
export async function getSpellUserWords(): Promise<string[]> {
  try {
    return (await store.get<string[]>(KEY_SPELL_USER_WORDS)) ?? [];
  } catch {
    return [];
  }
}

/** Persist the user's personal spell-check dictionary. */
export async function setSpellUserWords(words: string[]): Promise<void> {
  await writePref(KEY_SPELL_USER_WORDS, words);
}

export async function setVoiceSttMode(value: Preferences["voiceSttMode"]): Promise<void> {
  await writePref(KEY_VOICE_STT_MODE, value);
}

export async function setVoiceSttModel(value: string): Promise<void> {
  await writePref(KEY_VOICE_STT_MODEL, value ?? "");
}

export async function setVoiceSttApiModel(value: string): Promise<void> {
  await writePref(KEY_VOICE_STT_API_MODEL, value ?? "");
}

export async function setVoiceSttEndMode(value: "manual" | "auto"): Promise<void> {
  await writePref(KEY_VOICE_STT_END_MODE, value);
}

export async function setVoiceTtsMode(value: Preferences["voiceTtsMode"]): Promise<void> {
  await writePref(KEY_VOICE_TTS_MODE, value);
}

export async function setVoiceTtsApiVoice(value: string): Promise<void> {
  await writePref(KEY_VOICE_TTS_API_VOICE, value ?? "");
}

export async function setVoiceTtsApiModel(value: string): Promise<void> {
  await writePref(KEY_VOICE_TTS_API_MODEL, value ?? "");
}

export async function setVoiceTtsLocalVoice(value: string): Promise<void> {
  await writePref(KEY_VOICE_TTS_LOCAL_VOICE, value ?? "");
}

export async function setVoiceTtsAssemblyVoice(value: string): Promise<void> {
  await writePref(KEY_VOICE_TTS_ASSEMBLY_VOICE, value ?? "");
}

export async function setOpenaiCompatibleBaseURL(value: string): Promise<void> {
  await writePref(KEY_OPENAI_COMPAT_BASE_URL, value);
}

export async function setOpenaiCompatibleModelId(value: string): Promise<void> {
  await writePref(KEY_OPENAI_COMPAT_MODEL_ID, value);
}

export async function setMemoChainEnabled(value: boolean): Promise<void> {
  await writePref(KEY_MEMOCHAIN_ENABLED, value);
}

export async function setMemoChainHotCeiling(value: number): Promise<void> {
  await writePref(KEY_MEMOCHAIN_HOT_CEILING, clampMemoChainHotCeiling(value));
}

export async function setCodeModeEnabled(value: boolean): Promise<void> {
  await writePref(KEY_CODE_MODE_ENABLED, value);
}

export async function setFavoriteModelIds(value: string[]): Promise<void> {
  await writePref(KEY_FAVORITE_MODELS, value);
}

export async function setRecentModelIds(value: string[]): Promise<void> {
  await writePref(KEY_RECENT_MODELS, value);
}

export async function setVimMode(value: boolean): Promise<void> {
  await writePref(KEY_VIM_MODE, value);
}

export async function setEditorWordWrap(value: boolean): Promise<void> {
  await writePref(KEY_EDITOR_WORD_WRAP, value);
}

export async function setShowHidden(value: boolean): Promise<void> {
  await writePref(KEY_SHOW_HIDDEN, value);
}

export async function setTerminalWebglEnabled(value: boolean): Promise<void> {
  await writePref(KEY_TERMINAL_WEBGL_ENABLED, value);
}

export async function setTerminalFontSize(value: number): Promise<void> {
  const clamped = Number.isFinite(value)
    ? Math.min(
        TERMINAL_FONT_SIZE_MAX,
        Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(value)),
      )
    : TERMINAL_FONT_SIZE_DEFAULT;
  await writePref(KEY_TERMINAL_FONT_SIZE, clamped);
}

function clampScrollback(value: number): number {
  if (!Number.isFinite(value)) return TERMINAL_SCROLLBACK_DEFAULT;
  return Math.min(
    TERMINAL_SCROLLBACK_MAX,
    Math.max(TERMINAL_SCROLLBACK_MIN, Math.round(value)),
  );
}

export const SIDEBAR_WIDTH_MIN = 200;
// One pixel above the collapse threshold: compact by default, but still open.
export const SIDEBAR_WIDTH_DEFAULT = SIDEBAR_WIDTH_MIN + 1;
export const SIDEBAR_WIDTH_MAX = 480;

export function clampSidebarWidth(value: number): number {
  if (!Number.isFinite(value)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.min(
    SIDEBAR_WIDTH_MAX,
    Math.max(SIDEBAR_WIDTH_MIN, Math.round(value)),
  );
}

// Single source of truth: the ceiling bounds live in the config module
// (models.ts) next to getMemoChainHotCeiling; re-exported here for the
// settings UI + clamp.
export const MEMOCHAIN_HOT_CEILING_DEFAULT = CONFIG_MEMOCHAIN_HOT_CEILING_DEFAULT;
export const MEMOCHAIN_HOT_CEILING_MIN = CONFIG_MEMOCHAIN_HOT_CEILING_MIN;
export const MEMOCHAIN_HOT_CEILING_MAX = CONFIG_MEMOCHAIN_HOT_CEILING_MAX;

export function clampMemoChainHotCeiling(value: number): number {
  if (!Number.isFinite(value)) return MEMOCHAIN_HOT_CEILING_DEFAULT;
  return Math.min(
    MEMOCHAIN_HOT_CEILING_MAX,
    Math.max(MEMOCHAIN_HOT_CEILING_MIN, Math.round(value)),
  );
}

export const MODEL_PICKER_WIDTH_DEFAULT = 544;
export const MODEL_PICKER_WIDTH_MIN = 360;
export const MODEL_PICKER_WIDTH_MAX = 800;
export const MODEL_PICKER_DESCRIPTION_MIN = 480;

export function clampModelPickerWidth(value: number): number {
  if (!Number.isFinite(value)) return MODEL_PICKER_WIDTH_DEFAULT;
  return Math.min(
    MODEL_PICKER_WIDTH_MAX,
    Math.max(MODEL_PICKER_WIDTH_MIN, Math.round(value)),
  );
}

function validSidebarView(value: unknown): Preferences["sidebarView"] {
  if (
    value === "explorer" ||
    value === "source-control" ||
    value === "extensions"
  ) {
    return value;
  }
  return "explorer";
}

export async function setTerminalScrollback(value: number): Promise<void> {
  await writePref(KEY_TERMINAL_SCROLLBACK, clampScrollback(value));
}


export async function setZoomLevel(value: number): Promise<void> {
  await writePref(KEY_ZOOM_LEVEL, value);
}

export async function setDefaultShell(value: string): Promise<void> {
  await writePref(KEY_DEFAULT_SHELL, value);
}

export async function setOpenaiCompatibleContextSize(value: number): Promise<void> {
  await writePref(KEY_COMPAT_CTX_SIZE, value);
}

export async function setOpenaiCompatibleThinkingMode(value: ThinkingMode): Promise<void> {
  await writePref(KEY_COMPAT_THINKING, value);
}

export async function setOpenaiCompatibleVision(value: VisionOverride): Promise<void> {
  await writePref(KEY_COMPAT_VISION, value);
}

export async function setLocalCompatEndpoints(
  value: LocalCompatEndpoint[],
): Promise<void> {
  await writePref(KEY_LOCAL_COMPAT_ENDPOINTS, sanitizeLocalCompatEndpoints(value));
}

export async function setUiThemeId(value: string): Promise<void> {
  await writePref(KEY_UI_THEME, value);
}

/** Keep only valid CSS-variable entries (key starts with `--`, string value).
 *  applyUiTheme hands these plus random CSSOM setProperty anyway, but a
 *  non-string value is persisted junk (2026-12-28 review nit). */
function sanitizeThemeVars(
  raw: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key.startsWith("--") || key.length > 64) continue;
    if (typeof value !== "string" || value.length > 200) continue;
    // 2026-12-30 review: a palette var is a CSS VALUE that lands in
    // CSSOM verbatim. url()/image-set/@import inside a var would fetch
    // remote resources when the var is consumed (background: var(--x)) -
    // same fail-closed gate as sanitizeCustomCss.
    if (/[@\\]|\burl\s*\(|image-set\s*\(|cross-fade\s*\(/i.test(value)) continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Fail-closed validation of persisted custom themes: shape-check each entry,
 *  drop anything malformed, cap the list (T3-style runaway guard). */
function sanitizeCustomUiThemes(
  raw: import("@/modules/theme/customThemes").CustomUiTheme[] | undefined,
): import("@/modules/theme/customThemes").CustomUiTheme[] {
  if (!Array.isArray(raw)) return [];
  const out: import("@/modules/theme/customThemes").CustomUiTheme[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.id !== "string" || typeof entry.label !== "string") continue;
    if (entry.id.length > 64 || entry.label.length > 80) continue;
    if (entry.light && typeof entry.light !== "object") continue;
    if (entry.dark && typeof entry.dark !== "object") continue;
    if (entry.css && typeof entry.css !== "string") continue;
    if (entry.swatch && typeof entry.swatch !== "string") continue;
    if (out.length >= 20) break;
    out.push({
      id: entry.id,
      label: entry.label,
      swatch: entry.swatch,
      light: sanitizeThemeVars(entry.light),
      dark: sanitizeThemeVars(entry.dark),
      css: entry.css,
    });
  }
  return out;
}

export async function setCustomUiThemes(
  value: import("@/modules/theme/customThemes").CustomUiTheme[],
): Promise<void> {
  await writePref(KEY_CUSTOM_UI_THEMES, sanitizeCustomUiThemes(value));
}

export async function setUiLanguage(
  value: import("./themeLocaleReexport").LocalePref,
): Promise<void> {
  await writePref(KEY_UI_LANGUAGE, value);
}

export async function setSubagentMaxSteps(value: number): Promise<void> {
  const clamped = Math.max(1, Math.min(200, Math.round(value)));
  await writePref(KEY_SUBAGENT_MAX_STEPS, clamped);
}

export async function setMainMaxSteps(value: number): Promise<void> {
  const clamped = Math.max(10, Math.min(1000, Math.round(value)));
  await writePref(KEY_MAIN_MAX_STEPS, clamped);
}

export async function setThinkingMode(value: ThinkingMode): Promise<void> {
  await writePref(KEY_THINKING_MODE, value);
}

export async function setCommitSigningEnabled(value: boolean): Promise<void> {
  await writePref(KEY_COMMIT_SIGNING_ENABLED, value);
}

export async function setCommitSigningMode(
  value: "auto" | "approval",
): Promise<void> {
  await writePref(KEY_COMMIT_SIGNING_MODE, value);
}

export async function setCommitSigningKey(value: string): Promise<void> {
  await writePref(KEY_COMMIT_SIGNING_KEY, value);
}

/** Set (or clear, when `null`) a model-specific thinking override. */
export async function setModelThinkingMode(
  modelId: string,
  mode: ThinkingMode | null,
): Promise<void> {
  const current =
    (await store.get<Record<string, ThinkingMode>>(KEY_MODEL_THINKING_MODES)) ??
    {};
  if (mode == null) {
    delete current[modelId];
  } else {
    current[modelId] = mode;
  }
  await writePref(KEY_MODEL_THINKING_MODES, current);
}

export async function setLastWorkspaceCwd(value: string): Promise<void> {
  await store.set(KEY_LAST_WORKSPACE_CWD, value);
  await store.save();
  // No event emit — this is written from the main window only, no
  // cross-window sync needed.
}

export async function setSidebarWidth(value: number): Promise<void> {
  await store.set(KEY_SIDEBAR_WIDTH, clampSidebarWidth(value));
  await store.save();
  // No event emit — sidebar layout is main-window-only.
}

export async function setModelPickerWidth(value: number): Promise<void> {
  await store.set(KEY_MODEL_PICKER_WIDTH, clampModelPickerWidth(value));
  await store.save();
  // Main-window-only UI preference, like sidebar layout.
}

export async function setSidebarView(
  value: Preferences["sidebarView"],
): Promise<void> {
  await store.set(KEY_SIDEBAR_VIEW, value);
  await store.save();
  // No event emit — sidebar layout is main-window-only.
}

export async function getUpdaterLastCheck(): Promise<number> {
  const value = await store.get<number>(KEY_UPDATER_LAST_CHECK);
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export async function setUpdaterLastCheck(value: number): Promise<void> {
  await store.set(KEY_UPDATER_LAST_CHECK, value);
  await store.save();
}

export async function setShortcuts(
  value: Record<ShortcutId, KeyBinding[]> | {},
): Promise<void> {
  await store.set(KEY_SHORTCUTS, value);
  await store.save();
}

export async function resetShortcuts(): Promise<void> {
  await store.set(KEY_SHORTCUTS, DEFAULT_PREFERENCES.shortcuts);
  await store.save();
}

export type PrefKey = keyof Preferences;

/** Subscribe to changes from any window (settings → main). */
export async function onPreferencesChange(
  cb: (key: PrefKey, value: unknown) => void,
): Promise<UnlistenFn> {
  const map: Record<string, PrefKey> = {
    [KEY_THEME]: "theme",
    [KEY_DEFAULT_MODEL]: "defaultModelId",
    [KEY_SWARM_DEFAULT_MODEL]: "swarmDefaultModelId",
    [KEY_EDITOR_THEME]: "editorTheme",
    [KEY_CUSTOM_INSTRUCTIONS]: "customInstructions",
    [KEY_AUTOSTART]: "autostart",
    [KEY_RESTORE_WINDOW]: "restoreWindowState",
    [KEY_OPENAI_COMPAT_BASE_URL]: "openaiCompatibleBaseURL",
    [KEY_OPENAI_COMPAT_MODEL_ID]: "openaiCompatibleModelId",
    [KEY_FAVORITE_MODELS]: "favoriteModelIds",
    [KEY_RECENT_MODELS]: "recentModelIds",
    [KEY_VIM_MODE]: "vimMode",
    [KEY_EDITOR_WORD_WRAP]: "editorWordWrap",
    [KEY_SHOW_HIDDEN]: "showHidden",
    [KEY_TERMINAL_WEBGL_ENABLED]: "terminalWebglEnabled",
    [KEY_TERMINAL_FONT_SIZE]: "terminalFontSize",
    [KEY_TERMINAL_SCROLLBACK]: "terminalScrollback",
    [KEY_RECENT_PROJECTS]: "recentProjects",
    [KEY_ZOOM_LEVEL]: "zoomLevel",
    [KEY_SHORTCUTS]: "shortcuts",
    [KEY_DEFAULT_SHELL]: "defaultShell",
    [KEY_LAST_WORKSPACE_CWD]: "lastWorkspaceCwd",
    [KEY_COMPAT_CTX_SIZE]: "openaiCompatibleContextSize",
    [KEY_COMPAT_THINKING]: "openaiCompatibleThinkingMode",
    [KEY_COMPAT_VISION]: "openaiCompatibleVision",
    [KEY_LOCAL_COMPAT_ENDPOINTS]: "localCompatEndpoints",
    [KEY_MEMOCHAIN_ENABLED]: "memoChainEnabled",
    [KEY_MEMOCHAIN_HOT_CEILING]: "memoChainHotCeiling",
    [KEY_CODE_MODE_ENABLED]: "codeModeEnabled",
    [KEY_UI_THEME]: "uiThemeId",
    [KEY_CUSTOM_UI_THEMES]: "customUiThemes",
    [KEY_UI_LANGUAGE]: "uiLanguage",
    projectModelIds: "projectModelIds",
    [KEY_SUBAGENT_MAX_STEPS]: "subagentMaxSteps",
    [KEY_MAIN_MAX_STEPS]: "mainMaxSteps",
    [KEY_THINKING_MODE]: "thinkingMode",
    [KEY_MODEL_THINKING_MODES]: "modelThinkingModes",
    [KEY_COMMIT_SIGNING_ENABLED]: "commitSigningEnabled",
    [KEY_COMMIT_SIGNING_MODE]: "commitSigningMode",
    [KEY_COMMIT_SIGNING_KEY]: "commitSigningKey",
    [KEY_SIDEBAR_WIDTH]: "sidebarWidth",
    [KEY_MODEL_PICKER_WIDTH]: "modelPickerWidth",
    [KEY_SIDEBAR_VIEW]: "sidebarView",
    [KEY_UPDATER_LAST_CHECK]: "updaterLastCheck",
    [KEY_CHAT_FONT_SIZE]: "chatFontSize",
    [KEY_RADIO_ENABLED]: "radioEnabled",
    [KEY_SHOW_MODEL_THINKING]: "showModelThinking",
    [KEY_NOTIFICATIONS_MUTED]: "notificationsMuted",
    [KEY_RADIO_STATION]: "radioStationId",
    [KEY_GROUP_NAME_POOL]: "groupNamePool",
    [KEY_VOICE_STT_MODE]: "voiceSttMode",
    [KEY_VOICE_STT_MODEL]: "voiceSttModel",
    [KEY_VOICE_STT_API_MODEL]: "voiceSttApiModel",
    [KEY_VOICE_STT_END_MODE]: "voiceSttEndMode",
    [KEY_VOICE_TTS_MODE]: "voiceTtsMode",
    [KEY_VOICE_TTS_API_VOICE]: "voiceTtsApiVoice",
    [KEY_VOICE_TTS_API_MODEL]: "voiceTtsApiModel",
    [KEY_VOICE_TTS_LOCAL_VOICE]: "voiceTtsLocalVoice",
    [KEY_VOICE_TTS_ASSEMBLY_VOICE]: "voiceTtsAssemblyVoice",
    [KEY_NETWORK_POLICY]: "networkPolicy",
    [KEY_REPLY_STYLE]: "replyStyle",
    [KEY_FOLLOW_UP_BEHAVIOR]: "followUpBehavior",
    [KEY_GRID_ORDER]: "gridOrder",
    [KEY_GRID_LAYOUT_SHAPE]: "gridLayoutShape",
    [KEY_STANDING_AUTHORITY_ALWAYS_ALLOWED]: "standingAuthorityAlwaysAllowed",
    [KEY_STANDING_AUTHORITY_GRANT_PROJECTS]: "standingAuthorityGrantProjects",
  };
  // Same-process writes still fire onChange immediately; cross-window writes
  // arrive via the Tauri event emitted by writePref().
  const unsubLocal = await store.onChange<unknown>((key, value) => {
    const mapped = map[key];
    if (mapped) cb(mapped, value);
  });
  const unsubEvent = await listen<{ key: string; value: unknown }>(
    PREFS_CHANGED_EVENT,
    (e) => {
      const mapped = map[e.payload.key];
      if (mapped) cb(mapped, e.payload.value);
    },
  );
  return () => {
    unsubLocal();
    unsubEvent();
  };
}

// API key changes are stored in OS keychain (not the prefs store),
// so we broadcast via a Tauri event for cross-window listeners.
const KEYS_CHANGED_EVENT = "Kai://ai-keys-changed";

export async function emitKeysChanged(): Promise<void> {
  await emit(KEYS_CHANGED_EVENT);
}

export function onKeysChanged(cb: () => void): Promise<UnlistenFn> {
  return listen(KEYS_CHANGED_EVENT, () => cb());
}
