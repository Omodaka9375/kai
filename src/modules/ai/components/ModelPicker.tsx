import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { openSettingsWindow } from "@/modules/settings/openSettingsWindow";
import AiBookIcon from "@hugeicons/core-free-icons/AiBookIcon";
import AiBrain01Icon from "@hugeicons/core-free-icons/AiBrain01Icon";
import AiVoiceIcon from "@hugeicons/core-free-icons/AiVoiceIcon";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import BrainIcon from "@hugeicons/core-free-icons/BrainIcon";
import ChatGptIcon from "@hugeicons/core-free-icons/ChatGptIcon";
import ClaudeIcon from "@hugeicons/core-free-icons/ClaudeIcon";
import CodeIcon from "@hugeicons/core-free-icons/CodeIcon";
import Clock01Icon from "@hugeicons/core-free-icons/Clock01Icon";
import CoinsDollarIcon from "@hugeicons/core-free-icons/CoinsDollarIcon";
import CpuIcon from "@hugeicons/core-free-icons/CpuIcon";
import DeepseekIcon from "@hugeicons/core-free-icons/DeepseekIcon";
import FavouriteIcon from "@hugeicons/core-free-icons/FavouriteIcon";
import FlashIcon from "@hugeicons/core-free-icons/FlashIcon";
import GlobeIcon from "@hugeicons/core-free-icons/GlobeIcon";
import GoogleGeminiIcon from "@hugeicons/core-free-icons/GoogleGeminiIcon";
import Grok02Icon from "@hugeicons/core-free-icons/Grok02Icon";
import Hexagon01Icon from "@hugeicons/core-free-icons/Hexagon01Icon";
import KiteIcon from "@hugeicons/core-free-icons/KiteIcon";
import PlugIcon from "@hugeicons/core-free-icons/Plug01Icon";
import Search01Icon from "@hugeicons/core-free-icons/Search01Icon";
import Settings01Icon from "@hugeicons/core-free-icons/Settings01Icon";
import StarIcon from "@hugeicons/core-free-icons/StarIcon";
import Tick01Icon from "@hugeicons/core-free-icons/Tick01Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getModel,
  localCompatEndpointModelInfos,
  modelDisplayLabel,
  providerNeedsKey,
  PROVIDERS,
  type ModelCapabilities,
  type ModelId,
  type ModelInfo,
  type ProviderId,
  type ThinkingMode,
} from "../config";
import { useOpenRouterModelsStore } from "../store/openrouterModelsStore";
import { toggleFavoriteModel } from "../lib/modelPrefs";
import { useChatStore } from "../store/chatStore";
import { getSessionPreferences } from "../store/sessionPreferences";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  clampModelPickerWidth,
  MODEL_PICKER_DESCRIPTION_MIN,
  MODEL_PICKER_WIDTH_DEFAULT,
  setModelPickerWidth,
  setModelThinkingMode,
  setOpenaiCompatibleThinkingMode,
} from "@/modules/settings/store";
import { ensureCliInstallProbed } from "../lib/cliInstall";
import { useT } from "@/modules/theme/locales";
const PROVIDER_ICON = {
  openai: ChatGptIcon,
  anthropic: ClaudeIcon,
  google: GoogleGeminiIcon,
  xai: Grok02Icon,
  cerebras: CpuIcon,
  groq: FlashIcon,
  deepseek: DeepseekIcon,
  mistral: Hexagon01Icon,
  openrouter: GlobeIcon,
  "openai-compatible": PlugIcon,
  zai: CpuIcon,
  // Voice provider - never appears in a model list, but the Record must be
  // exhaustive so a future ProviderId can't compile without an icon.
  assemblyai: AiVoiceIcon,
  // Search provider (web_search engine) - same rule as assemblyai.
  brave: AiBookIcon,
  // Subscription-CLI providers - the CLIs' own logos.
  "claude-cli": ClaudeIcon,
  "codex-cli": ChatGptIcon,
  "antigravity-cli": GoogleGeminiIcon,
  // ACP subscription CLIs (T3 parity 2026-12-28) - mirror ProviderIcon.
  "opencode-cli": CodeIcon,
  "copilot-cli": PlugIcon,
  "kiro-cli": KiteIcon,
  "pi-cli": AiBrain01Icon,
  "muse-cli": AiVoiceIcon,
} as const satisfies Record<ProviderId, typeof ChatGptIcon>;

/** Non-chat providers (voice/search keys only) have no models and should not
 *  appear in the chat model picker's provider filter bar. */
const NON_CHAT_PROVIDERS: ReadonlySet<ProviderId> = new Set([
  "assemblyai",
  "brave",
]);

/** Compact chip labels for the horizontal provider filter bar. */
const PROVIDER_SHORT_LABEL: Partial<Record<ProviderId, string>> = {
  "openai-compatible": "Local",
  zai: "Z.ai",
  // Subscription-CLI providers (2026-12-18): the full labels ("Claude Code
  // (subscription)" / "Codex (subscription)") overflow a chip.
  "claude-cli": "Claude CLI",
  "codex-cli": "Codex CLI",
  "antigravity-cli": "Antigravity CLI",
  // ACP subscription CLIs (T3 parity 2026-12-28) - keep the chips short.
  "opencode-cli": "OpenCode CLI",
  "copilot-cli": "Copilot CLI",
  "kiro-cli": "Kiro CLI",
  "pi-cli": "Pi CLI",
  "muse-cli": "Muse CLI",
};

type Tab = "all" | "favorites" | "recent";

const THINKING_CYCLE: ThinkingMode[] = ["off", "low", "medium", "high", "xhigh"];
const THINKING_ICON_LABEL: Record<ThinkingMode, string> = {
  off: "off",
  low: "low",
  medium: "med",
  high: "high",
  xhigh: "xhigh",
};

function cycleThinkingMode(current: ThinkingMode): ThinkingMode {
  const idx = THINKING_CYCLE.indexOf(current);
  return THINKING_CYCLE[(idx + 1) % THINKING_CYCLE.length];
}

function ThinkingToggle({
  active,
  onClick,
}: {
  active: ThinkingMode;
  onClick: (e: React.MouseEvent) => void;
}) {
  const label = THINKING_ICON_LABEL[active];
  const on = active !== "off";
  return (
    <button
      type="button"
      onClick={onClick}
      title={`Thinking: ${active}. Click to cycle.`}
      className={cn(
        "ml-auto flex items-center gap-0.5 rounded-full px-1 py-0.5 text-[9px] font-medium tabular-nums transition-colors",
        on
          ? "text-muted-foreground hover:bg-accent hover:text-foreground"
          : "text-muted-foreground/50 hover:bg-accent hover:text-muted-foreground",
      )}
    >
      <HugeiconsIcon icon={BrainIcon} size={10} strokeWidth={1.75} />
      <span>{label}</span>
    </button>
  );
}

function ModelDropdown() {
  const tr = useT();
  const sessionId = useChatStore((s) => s.activeSessionId);
  const projectSelected = useChatStore((s) => s.selectedModelId);
  const selected = (sessionId ? getSessionPreferences(sessionId).modelId : undefined) ?? projectSelected;
  const apiKeys = useChatStore((s) => s.apiKeys);
  const setSelected = useChatStore((s) => s.setSelectedModelId);
  const favoriteIds = usePreferencesStore((s) => s.favoriteModelIds);
  const recentIds = usePreferencesStore((s) => s.recentModelIds);
  const thinkingMode = usePreferencesStore((s) => s.thinkingMode);
  const modelThinkingModes = usePreferencesStore((s) => s.modelThinkingModes);
  const compatThinkingMode = usePreferencesStore(
    (s) => s.openaiCompatibleThinkingMode,
  );
  const storedPickerWidth = usePreferencesStore((s) => s.modelPickerWidth);
  const [pickerWidth, setPickerWidth] = useState(storedPickerWidth);
  useEffect(() => {
    if (!resizeRef.current) setPickerWidth(storedPickerWidth);
  }, [storedPickerWidth]);
  const resizeRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    target: HTMLElement;
  } | null>(null);
  const stopResize = useCallback(() => {
    const active = resizeRef.current;
    if (!active) return;
    if (active.target.hasPointerCapture(active.pointerId)) {
      active.target.releasePointerCapture(active.pointerId);
    }
    resizeRef.current = null;
    setPickerWidth((width) => {
      void setModelPickerWidth(width);
      return width;
    });
  }, []);
  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      resizeRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: pickerWidth,
        target: event.currentTarget,
      };
    },
    [pickerWidth],
  );
  const moveResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const active = resizeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    // align="end" anchors the right edge; drag left to widen.
    setPickerWidth(
      clampModelPickerWidth(active.startWidth - (event.clientX - active.startX)),
    );
  }, []);
  const current = getModel(selected);
  // For the custom endpoint, show the actual model ID instead of generic label.
  const compatModelId = usePreferencesStore((s) => s.openaiCompatibleModelId);

  // Auto-sync OpenRouter models so the dropdown stays current.
  const orModels = useOpenRouterModelsStore((s) => s.models);
  const orFetch = useOpenRouterModelsStore((s) => s.fetch);
  const hasOpenRouterKey = !!apiKeys.openrouter;
  useEffect(() => {
    if (hasOpenRouterKey) void orFetch();
  }, [hasOpenRouterKey, orFetch]);
  // Local/LAN endpoints (Settings → Models → "+ endpoint"): each entry is
  // its own model row, so several servers can run side by side.
  const localEndpoints = usePreferencesStore((s) => s.localCompatEndpoints);
  const localModelInfos = useMemo(
    () => localCompatEndpointModelInfos(),
    [localEndpoints],
  );
  const displayLabel =
    current.id === "openai-compatible-custom" && compatModelId.trim()
      ? compatModelId.trim()
      : current.label;
  const [search, setSearch] = useState("");
  const [activeProvider, setActiveProvider] = useState<ProviderId | null>(null);
  const [showUnconfigured, setShowUnconfigured] = useState(false);
  const [tab, setTab] = useState<Tab>("all");
  // Subscription-CLI install state: probed WHEN THE DROPDOWN OPENS (cached),
  // so CLI models only appear as selectable when their CLI binary answers
  // `<program> --version`. Probing on MOUNT ran the 8 CLI shells once per
  // mounted workspace at boot (96 PowerShell spawns on a 6-project launch,
  // saturating the async IPC runtime and stalling session hydration); a
  // collapsed picker needs no install state. Until the probe resolves, state
  // is "unknown" and CLI models stay gated (conservative: a missing CLI would
  // fail mid-turn; a briefly-hidden model is only a momentary annoyance).
  const [menuOpen, setMenuOpen] = useState(false);
  const [cliInstall, setCliInstall] = useState<Partial<Record<ProviderId, boolean>>>(
    {},
  );
  useEffect(() => {
    if (!menuOpen) return;
    let cancelled = false;
    void ensureCliInstallProbed().then((map) => {
      if (cancelled) return;
      setCliInstall(Object.fromEntries(map) as Partial<Record<ProviderId, boolean>>);
    });
    return () => {
      cancelled = true;
    };
  }, [menuOpen]);
  const inputRef = useRef<HTMLInputElement>(null);
  const currentProviderHasKey = providerNeedsKey(current.provider)
    ? !!apiKeys[current.provider]
    : true;

  // CLI providers are "configured" only when their CLI binary is installed
  // and answering. A missing CLI belongs with the unconfigured providers
  // (hidden behind the `+N` affordance unless expanded) - never shown as
  // selectable. "unknown" (probe in flight) is also not configured.
  const hasKeyForWithCli = (id: ProviderId) => {
    if (providerNeedsKey(id)) return !!apiKeys[id];
    const provider = PROVIDERS.find((p) => p.id === id);
    if (!provider?.cli) return true;
    return cliInstall[id] === true;
  };

  const sortedProviders = useMemo(() => {
    const configured: (typeof PROVIDERS)[number][] = [];
    const unconfigured: (typeof PROVIDERS)[number][] = [];
    for (const p of PROVIDERS) {
      if (NON_CHAT_PROVIDERS.has(p.id)) continue;
      (hasKeyForWithCli(p.id) ? configured : unconfigured).push(p);
    }
    return { configured, unconfigured };
  }, [apiKeys, cliInstall]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    let pool: readonly ModelInfo[] = localEndpoints.length
      ? [...orModels, ...localModelInfos]
      : orModels;
    if (tab === "favorites") {
      pool = pool.filter((m) => favoriteIds.includes(m.id));
    } else if (tab === "recent") {
      const order = new Map(recentIds.map((id, i) => [id, i]));
      pool = pool
        .filter((m) => order.has(m.id))
        .slice()
        .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    }
    if (activeProvider !== null) {
      pool = pool.filter((m) => m.provider === activeProvider);
    }
    if (q) {
      pool = pool.filter(
        (m) =>
          m.label.toLowerCase().includes(q) ||
          m.hint.toLowerCase().includes(q) ||
          m.description.toLowerCase().includes(q) ||
          m.provider.includes(q) ||
          (m.tags?.some((t) => t.includes(q)) ?? false),
      );
    }
    return pool;
  }, [
    activeProvider,
    favoriteIds,
    localEndpoints.length,
    localModelInfos,
    orModels,
    recentIds,
    search,
    tab,
  ]);

  const visibleProviders = showUnconfigured
    ? [...sortedProviders.configured, ...sortedProviders.unconfigured]
    : sortedProviders.configured;

  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            "h-5.5 gap-1 rounded-md px-1.5 my-1 text-xs hover:bg-accent hover:text-foreground",
            currentProviderHasKey
              ? "text-muted-foreground"
              : "text-amber-600 dark:text-amber-400",
          )}
          title={
            currentProviderHasKey
              ? `Model: ${displayLabel}`
              : `${displayLabel} — no key configured`
          }
        >
          {displayLabel}
          <HugeiconsIcon
            icon={ArrowDown01Icon}
            size={11}
            strokeWidth={2}
            className="opacity-70"
          />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="end"
        style={{ width: pickerWidth }}
        className="relative p-0 overflow-hidden rounded-xl border border-border/70 shadow-xl"
        onFocusCapture={(e) => {
          if (e.target !== inputRef.current) inputRef.current?.focus();
        }}
      >
        <div
          role="separator"
          aria-label={tr("Resize model picker")}
          aria-orientation="vertical"
          title={tr("Drag to resize · double-click to reset")}
          className="absolute inset-y-0 left-0 z-20 w-2 cursor-ew-resize touch-none hover:bg-accent/60"
          onPointerDown={startResize}
          onPointerMove={moveResize}
          onPointerUp={stopResize}
          onPointerCancel={stopResize}
          onDoubleClick={(event) => {
            event.preventDefault();
            setPickerWidth(MODEL_PICKER_WIDTH_DEFAULT);
            void setModelPickerWidth(MODEL_PICKER_WIDTH_DEFAULT);
          }}
        />

        {/* Search + inline view tabs (single compact header row) */}
        <div className="flex items-center gap-2 border-b border-border/70 px-2.5 py-2">
          <HugeiconsIcon
            icon={Search01Icon}
            size={14}
            strokeWidth={1.75}
            className="shrink-0 text-muted-foreground/70"
          />
          <input
            ref={inputRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            placeholder={tr("Search models…")}
            className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground/60"
          />
          <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted/40 p-0.5">
            <TabButton
              label={tr("All")}
              icon={AiBookIcon}
              active={tab === "all"}
              onClick={() => setTab("all")}
            />
            <TabButton
              label={tr("Fav")}
              icon={FavouriteIcon}
              active={tab === "favorites"}
              onClick={() => setTab("favorites")}
              count={favoriteIds.length || undefined}
            />
            <TabButton
              label={tr("Recent")}
              icon={Clock01Icon}
              active={tab === "recent"}
              onClick={() => setTab("recent")}
            />
          </div>
        </div>

        {/* Compact horizontal provider chips — no vertical rail forcing height */}
        <div className="flex flex-wrap items-center gap-1 border-b border-border/60 bg-muted/15 px-2.5 py-1.5">
          <ProviderChip
            label={tr("All")}
            active={activeProvider === null}
            onClick={() => setActiveProvider(null)}
          />
          {visibleProviders.map((p) => (
            <ProviderChip
              key={p.id}
              icon={PROVIDER_ICON[p.id]}
              label={PROVIDER_SHORT_LABEL[p.id] ?? p.label}
              title={
                hasKeyForWithCli(p.id)
                  ? p.label
                  : p.cli
                    ? `${p.label} — CLI not installed`
                    : `${p.label} — not configured`
              }
              active={activeProvider === p.id}
              muted={!hasKeyForWithCli(p.id)}
              onClick={() =>
                setActiveProvider((cur) => (cur === p.id ? null : p.id))
              }
            />
          ))}
          {sortedProviders.unconfigured.length > 0 ? (
            <button
              type="button"
              onClick={() => setShowUnconfigured((v) => !v)}
              className="rounded-md px-1.5 py-0.5 text-[10.5px] text-muted-foreground/70 transition-colors hover:bg-accent/40 hover:text-foreground"
              title={
                showUnconfigured
                  ? "Hide unconfigured providers"
                  : "Show unconfigured providers"
              }
            >
              {showUnconfigured
                ? "Less"
                : `+${sortedProviders.unconfigured.length}`}
            </button>
          ) : null}
        </div>

        {/* Models list — shrinks cleanly to short lists, caps at 20rem */}
        <div className="min-w-0 overflow-y-auto py-1 max-h-[20rem]">
          {activeProvider !== null && !hasKeyForWithCli(activeProvider) ? (
            <ProviderConfigureCTA providerId={activeProvider} />
          ) : null}
          {filtered.length === 0 ? (
            <div className="flex items-center justify-center px-4 py-7 text-xs text-muted-foreground/70">
              {tab === "favorites"
                ? "No favorites yet — star a model to pin it here."
                : tab === "recent"
                  ? "No recently-used models."
                  : "No models match."}
            </div>
          ) : (
            // PERF (2026-12-25): cap rendered rows. The full OpenRouter
            // catalog is 300+ entries; every DropdownMenuItem registers with
            // Radix's collection context, so rendering them all made the
            // open/click path visibly lag. 100 rows fills the 20rem list
            // several times over; searches and provider filters narrow long
            // before this cap bites.
            filtered.slice(0, 100).map((m) => (
              <ModelRow
                key={m.id}
                model={m}
                selected={m.id === selected}
                hasKey={hasKeyForWithCli(m.provider)}
                favorite={favoriteIds.includes(m.id)}
                showProviderIcon={activeProvider === null}
                showDescription={pickerWidth >= MODEL_PICKER_DESCRIPTION_MIN}
                thinkingMode={thinkingMode}
                modelThinkingModes={modelThinkingModes}
                compatThinkingMode={compatThinkingMode}
                onPick={() => {
                  if (!hasKeyForWithCli(m.provider)) {
                    void openSettingsWindow("models");
                    return;
                  }
                  setSelected(m.id as ModelId);
                }}
                onToggleFavorite={() => void toggleFavoriteModel(m.id)}
                onToggleThinking={(modelId) => {
                  const next = cycleThinkingMode(
                    modelId === "openai-compatible-custom"
                      ? compatThinkingMode
                      : (modelThinkingModes[modelId] ?? thinkingMode),
                  );
                  if (modelId === "openai-compatible-custom") {
                    void setOpenaiCompatibleThinkingMode(next);
                  } else {
                    void setModelThinkingMode(modelId, next);
                  }
                }}
              />
            ))
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TabButton({
  label,
  icon,
  active,
  count,
  onClick,
}: {
  label: string;
  icon: typeof AiBookIcon;
  active: boolean;
  count?: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] transition-colors",
        active
          ? "bg-background text-foreground shadow-2xs"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      <HugeiconsIcon icon={icon} size={11} strokeWidth={1.75} />
      <span>{label}</span>
      {count != null ? (
        <span className="text-[9.5px] tabular-nums text-muted-foreground/80">
          {count}
        </span>
      ) : null}
    </button>
  );
}

function ProviderChip({
  icon,
  label,
  title,
  active,
  muted,
  onClick,
}: {
  icon?: typeof AiBookIcon;
  label: string;
  title?: string;
  active: boolean;
  muted?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title ?? label}
      onClick={onClick}
      className={cn(
        "flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] transition-colors",
        active
          ? "bg-accent font-medium text-foreground"
          : muted
            ? "text-muted-foreground/50 hover:bg-accent/40 hover:text-foreground"
            : "text-muted-foreground hover:bg-accent/40 hover:text-foreground",
      )}
    >
      {icon ? <HugeiconsIcon icon={icon} size={11} strokeWidth={1.6} /> : null}
      <span>{label}</span>
    </button>
  );
}

function ProviderConfigureCTA({ providerId }: { providerId: ProviderId }) {
  const tr = useT();
  const p = PROVIDERS.find((x) => x.id === providerId);
  if (!p) return null;
  return (
    <button
      type="button"
      onClick={() => void openSettingsWindow("models")}
      className="group mx-2 mb-1 flex w-[calc(100%-1rem)] items-center gap-2 rounded-md border border-dashed border-border/70 bg-muted/20 px-3 py-2 text-left text-[11px] text-muted-foreground transition-colors hover:border-border hover:bg-accent/40 hover:text-foreground"
    >
      <HugeiconsIcon icon={Settings01Icon} size={13} strokeWidth={1.75} />
      <span className="flex-1 truncate">
        {p.cli
          ? `Install the ${p.cli.program} CLI to use these models.`
          : `Configure ${p.label} to use these models.`}
      </span>
      <span className="shrink-0 text-[10px] underline-offset-2 group-hover:underline">
        {tr("Open")}{" "}</span>
    </button>
  );
}

function ModelRow({
  model,
  selected,
  hasKey,
  favorite,
  showProviderIcon,
  showDescription,
  thinkingMode,
  modelThinkingModes,
  compatThinkingMode,
  onPick,
  onToggleFavorite,
  onToggleThinking,
}: {
  model: ModelInfo;
  selected: boolean;
  hasKey: boolean;
  favorite: boolean;
  showProviderIcon: boolean;
  showDescription: boolean;
  thinkingMode: ThinkingMode;
  modelThinkingModes: Record<string, ThinkingMode>;
  compatThinkingMode: ThinkingMode;
  onPick: () => void;
  onToggleFavorite: () => void;
  onToggleThinking: (modelId: string) => void;
}) {
  const tr = useT();
  // Runtime enables thinking for reasoning-tagged models AND custom
  // endpoints. OpenAI-compatible has a dedicated preference, not the
  // per-model override map (mirrors chatRuntime.ts).
  const compatModelId = usePreferencesStore((s) => s.openaiCompatibleModelId);
  const rowLabel = modelDisplayLabel(model, compatModelId);
  const isReasoning =
    model.tags?.includes("reasoning") ||
    model.id === "openai-compatible-custom";
  const hasOverride = isReasoning && model.id in modelThinkingModes;
  const effective =
    model.id === "openai-compatible-custom"
      ? compatThinkingMode
      : hasOverride
        ? modelThinkingModes[model.id]
        : thinkingMode;

  return (
    <DropdownMenuItem
      onSelect={(e) => {
        e.preventDefault();
        onPick();
      }}
      className={cn(
        "group mx-1 my-0.5 flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5",
        selected ? "bg-accent/60 text-foreground" : "text-foreground/85",
        !hasKey && "opacity-60",
      )}
    >
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onToggleFavorite();
        }}
        title={favorite ? "Unfavorite" : "Favorite"}
        className={cn(
          "shrink-0 rounded p-0.5 transition-colors",
          favorite
            ? "text-amber-500"
            : "text-muted-foreground/40 hover:text-amber-500",
        )}
      >
        <HugeiconsIcon
          icon={StarIcon}
          size={12}
          strokeWidth={favorite ? 2 : 1.75}
          className={favorite ? "fill-amber-500" : ""}
        />
      </button>

      {showProviderIcon ? (
        <HugeiconsIcon
          icon={PROVIDER_ICON[model.provider]}
          size={13}
          strokeWidth={1.5}
          className="shrink-0 text-muted-foreground/70"
        />
      ) : null}

      <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="shrink-0 text-[12px] font-medium leading-none">
          {rowLabel}
        </span>
        {/* Provider disambiguator (2026-12-08): three registry entries can
            share a label ("GLM 5.3 Flash" exists as OpenRouter, Z.ai cloud,
            AND a local custom endpoint). The hint makes the wire the request
            will ride visible at pick time - silent same-label picks are how
            cloud calls got billed while the user believed they ran local. */}
        <span className="shrink-0 rounded-sm border border-border/60 bg-muted/40 px-1 text-[9px] font-semibold uppercase leading-none text-muted-foreground">
          {model.provider === "openai-compatible" ? "local" : PROVIDER_SHORT_LABEL[model.provider] ?? model.hint}
        </span>
        {model.tags?.includes("free") ? (
          <span className="shrink-0 rounded-sm border border-emerald-500/30 bg-emerald-500/10 px-1 text-[9px] font-semibold uppercase leading-none text-emerald-600 dark:text-emerald-400">
            {tr("Free")}{" "}</span>
        ) : null}
        {showDescription ? (
          <span className="truncate text-[10.5px] leading-none text-muted-foreground">
            {model.description}
          </span>
        ) : null}
      </div>

      <CapabilityBars caps={model.capabilities} />

      {isReasoning ? (
        <ThinkingToggle
          active={effective}
          onClick={(e: React.MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            onToggleThinking(model.id);
          }}
        />
      ) : null}

      {selected ? (
        <HugeiconsIcon
          icon={Tick01Icon}
          size={13}
          strokeWidth={2}
          className="shrink-0 text-foreground"
        />
      ) : null}
    </DropdownMenuItem>
  );
}

function CapabilityBars({ caps }: { caps: ModelCapabilities }) {
  const tr = useT();
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1.5">
      <CapBar icon={BrainIcon} value={caps.intelligence} label={tr("Intelligence")} />
      <CapBar icon={FlashIcon} value={caps.speed} label={tr("Speed")} />
      <CapBar
        icon={CoinsDollarIcon}
        value={caps.cost}
        label={tr("Affordability")}
      />
    </div>
  );
}

function CapBar({
  icon,
  value,
  label,
}: {
  icon: typeof AiBookIcon;
  value: number;
  label: string;
}) {
  return (
    <span
      className="flex items-center gap-0.5"
      title={`${label}: ${value}/5`}
    >
      <HugeiconsIcon
        icon={icon}
        size={10}
        strokeWidth={1.75}
        className="text-muted-foreground/60"
      />
      <span className="flex items-center gap-px">
        {[1, 2, 3, 4, 5].map((i) => (
          <span
            key={i}
            className={cn(
              "h-2 w-[2px] rounded-full",
              i <= value ? "bg-foreground/70" : "bg-foreground/15",
            )}
          />
        ))}
      </span>
    </span>
  );
}

export { ModelDropdown };
