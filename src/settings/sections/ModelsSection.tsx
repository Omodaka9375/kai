import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  MODELS,
  PROVIDERS,
  getModel,
  localCompatEndpointModelInfos,
  providerNeedsKey,
  type ModelId,
  type ProviderId,
  type ThinkingMode,
  type VisionOverride,
} from "@/modules/ai/config";
import { clearKey, getAllKeys, setKey } from "@/modules/ai/lib/keyring";
import {
  aggregateUsage,
  clearUsageLedger,
  formatTokens,
  formatUsd,
  readUsageLedger,
  type CostReport,
  type UsageLedgerRow,
} from "@/modules/ai/lib/usageLedger";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  emitKeysChanged,
  MEMOCHAIN_HOT_CEILING_MAX,
  MEMOCHAIN_HOT_CEILING_MIN,
  setCodeModeEnabled,
  setDefaultModel,
  setSwarmDefaultModel,
  setLocalCompatEndpoints,
  setMemoChainEnabled,
  setMemoChainHotCeiling,
  setOpenaiCompatibleBaseURL,
  setOpenaiCompatibleContextSize,
  setOpenaiCompatibleModelId,
  setOpenaiCompatibleThinkingMode,
  setOpenaiCompatibleVision,
} from "@/modules/settings/store";
import { invoke } from "@tauri-apps/api/core";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import CheckmarkCircle02Icon from "@hugeicons/core-free-icons/CheckmarkCircle02Icon";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import TestTubeIcon from "@hugeicons/core-free-icons/TestTubeIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState } from "react";
import { ProviderIcon } from "../components/ProviderIcon";
import { CliProviderStatusCard } from "../components/CliProviderStatusCard";
import { isCliProvider } from "@/modules/ai/config/providers";
import type { LocalCompatEndpoint } from "@/modules/ai/config";
import { ProviderKeyCard } from "../components/ProviderKeyCard";
import { SectionHeader } from "../components/SectionHeader";
import { FitCheckDialog } from "../components/FitCheckDialog";

import { useT } from "@/modules/theme/locales";
type KeysMap = Record<string, string | null>;

export function ModelsSection() {
  const tr = useT();
  const [keys, setKeys] = useState<KeysMap | null>(null);
  const [fitOpen, setFitOpen] = useState(false);
  const defaultModel = usePreferencesStore((s) => s.defaultModelId);
  const swarmDefaultModel = usePreferencesStore((s) => s.swarmDefaultModelId);
  const openaiCompatModelId = usePreferencesStore(
    (s) => s.openaiCompatibleModelId,
  );

  useEffect(() => {
    void getAllKeys().then(setKeys);
  }, []);

  const onSave = async (provider: ProviderId, value: string) => {
    await setKey(provider, value);
    setKeys((prev) => (prev ? { ...prev, [provider]: value } : prev));
    await emitKeysChanged();
  };

  const onClear = async (provider: ProviderId) => {
    await clearKey(provider);
    setKeys((prev) => (prev ? { ...prev, [provider]: null } : prev));
    await emitKeysChanged();
  };

  if (!keys) {
    return <div className="text-[12px] text-muted-foreground">{tr("Loading…")}</div>;
  }

  const cloudProviders = PROVIDERS.filter(
    (p) =>
      providerNeedsKey(p.id) && p.id !== "openai-compatible",
  );
  const cliProviders = PROVIDERS.filter((p) => isCliProvider(p.id));
  const configuredCount = cloudProviders.filter((p) => !!keys[p.id]).length;

  return (
    <div className="flex flex-col gap-7">
      <SectionHeader
        title={tr("Models")}
        description={tr("Bring your own keys. They live in your OS keychain and are used only by Kai.")}
      />

      <DefaultModelBlock
        defaultModel={defaultModel}
        keys={keys}
        openaiCompatModelId={openaiCompatModelId}
        onTest={() => setFitOpen(true)}
      />
      <SwarmModelBlock swarmModel={swarmDefaultModel} keys={keys} />

      <div className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between">
          <Label>{tr("Cloud providers")}</Label>
          <span className="text-[10.5px] text-muted-foreground">
            {configuredCount} {tr("of")}{" "}{cloudProviders.length} {tr("configured")}{" "}</span>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {cloudProviders.map((p) => (
            <ProviderKeyCard
              key={p.id}
              provider={p}
              currentKey={keys[p.id]}
              onSave={(v) => onSave(p.id, v)}
              onClear={() => onClear(p.id)}
            />
          ))}
        </div>
      </div>

      {/* Subscription CLI providers (claude-cli / codex-cli): status card,
          no key — the CLI's own login backs the run. Sits right below the
          Cloud providers (both are "connect an account"), above Local / LAN
          which is the custom-endpoint fallback. */}
      {cliProviders.length > 0 && (
        <div className="flex flex-col gap-2">
          <Label>{tr("Subscription CLIs")}</Label>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {cliProviders.map((p) => (
              <CliProviderStatusCard key={p.id} provider={p} />
            ))}
          </div>
        </div>
      )}

      <OpenAICompatibleBlock
        compatKey={keys["openai-compatible"]}
        onSaveKey={(v) => onSave("openai-compatible", v)}
        onClearKey={() => onClear("openai-compatible")}
      />

      <LocalCompatEndpointsBlock />

      <MemoChainBlock />
      <CodeModeBlock />

      <CostTrackerBlock />

      <FitCheckDialog
        open={fitOpen}
        onOpenChange={setFitOpen}
        modelId={defaultModel}
        keys={keys}
      />
    </div>
  );
}

function DefaultModelBlock({
  defaultModel,
  keys,
  openaiCompatModelId,
  onTest,
}: {
  defaultModel: ModelId;
  keys: KeysMap;
  openaiCompatModelId: string;
  onTest: () => void;
}) {
  const tr = useT();
  const m = getModel(defaultModel);
  const [open, setOpen] = useState(false);
  // Fit check builds a LanguageModel and runs KAI tool missions - CLI models
  // have no LanguageModel (the CLI runs its own tool loop), so the test does
  // not apply. Hide the button instead of letting it throw the "runs through
  // its CLI" refusal.
  const cliModel = isCliProvider(m.provider);

  const isAvailable = (modelId: string, providerId: ProviderId): boolean => {
    if (modelId === "openai-compatible-custom")
      return !!openaiCompatModelId.trim();
    if (modelId.startsWith("local-")) return true; // own endpoint config
    return providerNeedsKey(providerId) ? !!keys[providerId] : true;
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <Label>{tr("Default model")}</Label>
        {cliModel ? (
          <span
            className="text-[10.5px] text-muted-foreground"
            title={tr("Subscription-CLI models run the CLI's own tools and loop - there is no KAI fit check for them.")}
          >
            {tr("runs via the CLI")}{" "}</span>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 px-2 text-[11px]"
            onClick={onTest}
          >
            <HugeiconsIcon icon={TestTubeIcon} size={13} strokeWidth={1.75} />
            {tr("Test model")}{" "}</Button>
        )}
      </div>
      {/* SEARCHABLE (2026-11-16 report): this was the one model picker with
          NO search — a plain grouped dropdown where the OpenAI Compatible
          group sits near the bottom, so picking a local/custom endpoint
          meant scrolling. Same Popover + cmdk pattern as
          SearchableModelPicker; typing "local", "custom", "ollama" etc.
          matches against labels, descriptions, provider names, and hint
          keywords. */}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            className="h-9 justify-between gap-2 px-2.5 text-[12px] font-normal"
          >
            <span className="flex min-w-0 items-center gap-2">
              <ProviderIcon provider={m.provider} size={14} />
              <span className="truncate">{m.label}</span>
              <span className="shrink-0 text-muted-foreground">· {m.hint}</span>
            </span>
            <HugeiconsIcon
              icon={ArrowDown01Icon}
              size={12}
              strokeWidth={2}
              className="opacity-70"
            />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={6} className="w-96 p-0">
          <Command>
            <CommandInput placeholder={tr("Search models… (try: local, custom, ollama)")} />
            <CommandList>
              <CommandEmpty>{tr("No models found.")}</CommandEmpty>
              {PROVIDERS.map((p) => {
                // Merge the user's "+ endpoint" entries into the
                // OpenAI-compatible group so local/LAN models are pickable
                // here too (same merged pool as the status-bar picker).
                const models =
                  p.id === "openai-compatible"
                    ? [
                        ...MODELS.filter((x) => x.provider === p.id),
                        ...localCompatEndpointModelInfos(),
                      ]
                    : MODELS.filter((x) => x.provider === p.id);
                if (models.length === 0) return null;
                const hasKey = providerNeedsKey(p.id) ? !!keys[p.id] : true;
                return (
                  <CommandGroup key={p.id} heading={p.label}>
                    {models.map((mod) => {
                      const available = isAvailable(mod.id, p.id);
                      return (
                        <CommandItem
                          key={mod.id}
                          value={mod.id}
                          keywords={[
                            mod.label,
                            mod.description,
                            mod.hint,
                            p.label,
                            ...(("tags" in mod ? mod.tags : undefined) ?? []),
                          ]}
                          disabled={!available}
                          data-checked={mod.id === defaultModel ? true : undefined}
                          onSelect={() => {
                            if (!available) return;
                            void setDefaultModel(mod.id as ModelId);
                            setOpen(false);
                          }}
                          className={cn(
                            "flex items-start gap-2 text-[12px]",
                            mod.id === defaultModel && "bg-accent/50",
                          )}
                        >
                          <span className="flex flex-1 flex-col">
                            <span>{mod.label}</span>
                            <span className="text-[10px] text-muted-foreground">
                              {mod.description}
                            </span>
                          </span>
                          {!available ? (
                            <span className="shrink-0 pt-0.5 text-[9.5px] text-muted-foreground/70">
                              {tr("no key")}{" "}</span>
                          ) : null}
                        </CommandItem>
                      );
                    })}
                    {!hasKey ? (
                      <div className="px-2 pb-1 text-[9.5px] text-muted-foreground/60">
                        {tr("no key")}{" "}</div>
                    ) : null}
                  </CommandGroup>
                );
              })}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** Default model for swarm/group persona members without their own pin.
 *  null = "Follow selected model" — the persona runs on whatever model the
 *  app currently has selected (pre-existing behavior). */
function SwarmModelBlock({
  swarmModel,
  keys,
}: {
  swarmModel: ModelId | null;
  keys: KeysMap;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const sel = swarmModel ? getModel(swarmModel) : null;
  const selProvider = sel?.provider ?? "openai-compatible";
  const isAvailable = (modelId: string, providerId: ProviderId): boolean => {
    if (modelId === "openai-compatible-custom")
      return true; // model name comes from the endpoint config
    if (modelId.startsWith("local-")) return true; // own endpoint config
    return providerNeedsKey(providerId) ? !!keys[providerId] : true;
  };

  return (
    <div className="flex flex-col gap-2">
      <Label>{tr("Swarm default model")}</Label>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            className="h-9 justify-between gap-2 px-2.5 text-[12px] font-normal"
          >
            <span className="flex min-w-0 items-center gap-2">
              {sel ? (
                <>
                  <ProviderIcon provider={selProvider} size={14} />
                  <span className="truncate">{sel.label}</span>
                  <span className="shrink-0 text-muted-foreground">
                    · {sel.hint}
                  </span>
                </>
              ) : (
                <span className="truncate text-muted-foreground">
                  {tr("Follow selected model")}
                </span>
              )}
            </span>
            <HugeiconsIcon
              icon={ArrowDown01Icon}
              size={12}
              strokeWidth={2}
              className="opacity-70"
            />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={6} className="w-96 p-0">
          <Command>
            <CommandInput placeholder={tr("Search models…")} />
            <CommandList>
              <CommandEmpty>{tr("No models found.")}</CommandEmpty>
              <CommandGroup heading={tr("Default")}>
                <CommandItem
                  value="follow-selected"
                  keywords={["follow", "selected", "none"]}
                  data-checked={swarmModel == null ? true : undefined}
                  onSelect={() => {
                    void setSwarmDefaultModel(null);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex items-center gap-2 text-[12px]",
                    swarmModel == null && "bg-accent/50",
                  )}
                >
                  <span className="flex-1">
                    {tr("Follow selected model")}
                    <span className="block text-[10px] text-muted-foreground">
                      {tr("Swarm members without a pinned model follow the app's selected model.")}
                    </span>
                  </span>
                </CommandItem>
              </CommandGroup>
              {PROVIDERS.map((p) => {
                // Merge the user's "+ endpoint" entries (same merged pool
                // as the Default model picker above).
                const models =
                  p.id === "openai-compatible"
                    ? [
                        ...MODELS.filter((x) => x.provider === p.id),
                        ...localCompatEndpointModelInfos(),
                      ]
                    : MODELS.filter((x) => x.provider === p.id);
                if (models.length === 0) return null;
                return (
                  <CommandGroup key={p.id} heading={p.label}>
                    {models.map((mod) => {
                      const available = isAvailable(mod.id, p.id);
                      return (
                        <CommandItem
                          key={mod.id}
                          value={mod.id}
                          keywords={[
                            mod.label,
                            mod.description,
                            mod.hint,
                            p.label,
                            ...(("tags" in mod ? mod.tags : undefined) ?? []),
                          ]}
                          disabled={!available}
                          data-checked={mod.id === swarmModel ? true : undefined}
                          onSelect={() => {
                            if (!available) return;
                            void setSwarmDefaultModel(mod.id as ModelId);
                            setOpen(false);
                          }}
                          className={cn(
                            "flex items-start gap-2 text-[12px]",
                            mod.id === swarmModel && "bg-accent/50",
                          )}
                        >
                          <span className="flex flex-1 flex-col">
                            <span>{mod.label}</span>
                            <span className="text-[10px] text-muted-foreground">
                              {mod.description}
                            </span>
                          </span>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                );
              })}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** Model ID input with a "Fetch" button that queries /v1/models. */
function ModelIdWithFetch({
  value,
  onChange,
  onBlur,
  baseUrl,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  onBlur: (v: string) => void;
  baseUrl: string;
  placeholder: string;
}) {
  const tr = useT();
  const [models, setModels] = useState<string[]>([]);
  const [fetching, setFetching] = useState(false);
  const [open, setOpen] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const fetchModels = async () => {
    if (!baseUrl.trim()) return;
    setFetching(true);
    setFetchError(null);
    try {
      const list = await invoke<string[]>("lm_list_models", {
        baseUrl: baseUrl.trim(),
      });
      setModels(list);
      if (list.length > 0) {
        setOpen(true);
      } else {
        setFetchError("Server returned no models.");
      }
    } catch (e) {
      setModels([]);
      setFetchError(String(e));
    }
    setFetching(false);
  };

  return (
    <div className="flex flex-1 gap-1.5">
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <div className="flex flex-1 gap-1.5">
          <Input
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onBlur={() => onBlur(value.trim())}
            placeholder={placeholder}
            spellCheck={false}
            className="h-8 flex-1 font-mono text-[11.5px]"
          />
          <DropdownMenuTrigger asChild onPointerDown={(e) => e.preventDefault()}>
            <Button
              size="sm"
              variant="outline"
              onClick={(e) => {
                e.preventDefault();
                void fetchModels();
              }}
              disabled={!baseUrl.trim() || fetching}
              className="h-8 px-2.5 text-[11px]"
            >
              {fetching ? "…" : "Fetch"}
            </Button>
          </DropdownMenuTrigger>
        </div>
        <DropdownMenuContent
          align="end"
          side="bottom"
          sideOffset={4}
          className="max-h-[200px] min-w-[240px] overflow-y-auto p-1"
        >
          {models.length === 0 ? (
            <div className="px-2 py-1.5 text-[11px] text-muted-foreground">
              {tr("No models found")}{" "}</div>
          ) : (
            models.map((m) => (
              <DropdownMenuItem
                key={m}
                onClick={() => {
                  onChange(m);
                  onBlur(m);
                  setOpen(false);
                }}
                className="font-mono text-[11px]"
              >
                {m}
              </DropdownMenuItem>
            ))
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {fetchError && (
        <p className="mt-1 text-[10.5px] text-red-500 dark:text-red-400">
          {fetchError}
        </p>
      )}
    </div>
  );
}

/** One-click base URLs for common local/LAN OpenAI-compatible servers.
 *  Presets are just quick-fill — the field itself accepts any URL, LAN or
 *  remote, http or https. 127.0.0.1 forms (not localhost) so the Rust ping
 *  path sees a plain loopback IP, and users editing the host octets keep a
 *  valid LAN shape (http://192.168.1.50:11434/v1). */
const LOCAL_SERVER_PRESETS = [
  { label: "Ollama", url: "http://127.0.0.1:11434/v1" },
  { label: "llama.cpp", url: "http://127.0.0.1:8080/v1" },
  { label: "vLLM", url: "http://127.0.0.1:8000/v1" },
  { label: "LM Studio", url: "http://127.0.0.1:1234/v1" },
] as const;

/** Additional OpenAI-compatible endpoints (the "+" list). Each row is a
 *  separate picker entry, so several local/LAN servers can run side by side.
 *  Full card like the main Local/LAN block above: Test button, model-id
 *  fetch, per-endpoint context / reasoning / vision overrides (absent =
 *  fall back to the shared compat preferences). */
function LocalCompatEndpointsBlock() {
  const tr = useT();
  const endpoints = usePreferencesStore((s) => s.localCompatEndpoints);
  const [draft, setDraft] = useState<LocalCompatEndpoint | null>(null);

  const nextId = () => {
    let i = endpoints.length + 1;
    while (endpoints.some((ep) => ep.id === `ep${i}`)) i += 1;
    return `ep${i}`;
  };

  const startAdd = () => {
    setDraft({ id: nextId(), name: "", baseURL: "", modelId: "" });
  };

  const saveDraft = async () => {
    if (!draft) return;
    const name = draft.name.trim() || `Endpoint ${draft.id}`;
    const next = [...endpoints, { ...draft, name }];
    setDraft(null);
    await setLocalCompatEndpoints(next);
  };

  const saveRow = async (
    id: string,
    patch: Partial<LocalCompatEndpoint>,
  ) => {
    await setLocalCompatEndpoints(
      endpoints.map((ep) => (ep.id === id ? { ...ep, ...patch } : ep)),
    );
  };

  const removeRow = async (id: string) => {
    await setLocalCompatEndpoints(endpoints.filter((ep) => ep.id !== id));
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <Label>{tr("More endpoints")}</Label>
        <Button type="button" variant="outline" size="sm" onClick={startAdd}>
          {tr("+ Endpoint")}{" "}
        </Button>
      </div>

      {endpoints.length === 0 && !draft && (
        <p className="text-xs text-muted-foreground">
          {tr("Run more than one local or LAN server? Add each as its own endpoint; every entry shows up as its own model in the picker.")}{" "}
        </p>
      )}

      {endpoints.map((ep) => (
        <EndpointCard key={ep.id} ep={ep} onPatch={saveRow} onRemove={removeRow} />
      ))}

      {draft && (
        <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
          <FieldRow label={tr("Name")}>
            <Input
              aria-label={tr("Name")}
              value={draft.name}
              placeholder={tr("Name (e.g. LM Studio)")}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              className="h-8 flex-1 font-mono text-[11.5px]"
            />
          </FieldRow>
          <FieldRow label={tr("Base URL")}>
            <div className="flex flex-1 gap-1.5">
              <Input
                aria-label={tr("Base URL")}
                value={draft.baseURL}
                placeholder="http://host:port/v1"
                onChange={(e) => setDraft({ ...draft, baseURL: e.target.value })}
                spellCheck={false}
                className="h-8 flex-1 font-mono text-[11.5px]"
              />
              <Button type="button" size="sm" onClick={() => void saveDraft()} className="h-8 px-3 text-[11px]">
                {tr("Add")}{" "}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setDraft(null)}
                className="h-8 px-3 text-[11px]"
              >
                {tr("Cancel")}{" "}
              </Button>
            </div>
          </FieldRow>
          <FieldRow label={tr("Model ID")}>
            <Input
              aria-label={tr("Model ID")}
              value={draft.modelId}
              placeholder={tr("model id")}
              onChange={(e) => setDraft({ ...draft, modelId: e.target.value })}
              spellCheck={false}
              className="h-8 flex-1 font-mono text-[11.5px]"
            />
          </FieldRow>
        </div>
      )}
    </div>
  );
}

/** One saved endpoint rendered as the full card (same fields as the main
 *  Local/LAN block). Patches persist immediately per field. */
function EndpointCard({
  ep,
  onPatch,
  onRemove,
}: {
  ep: LocalCompatEndpoint;
  onPatch: (id: string, patch: Partial<LocalCompatEndpoint>) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
}) {
  const tr = useT();
  const [testStatus, setTestStatus] = useState<"idle" | "testing" | "ok" | "fail">("idle");

  const test = async () => {
    setTestStatus("testing");
    try {
      const status = await invoke<number>("lm_ping", { baseUrl: ep.baseURL });
      setTestStatus(status > 0 ? "ok" : "fail");
    } catch {
      setTestStatus("fail");
    }
  };

  const patch = (p: Partial<LocalCompatEndpoint>) => void onPatch(ep.id, p);

  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <Input
          aria-label={tr("Name")}
          value={ep.name}
          placeholder={tr("Name")}
          onChange={(e) => patch({ name: e.target.value })}
          className="h-8 w-56 max-w-full font-mono text-[11.5px]"
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void onRemove(ep.id)}
          className="h-8 px-3 text-[11px] text-muted-foreground hover:text-destructive"
        >
          {tr("Remove")}{" "}
        </Button>
      </div>

      <FieldRow label={tr("Base URL")}>
        <div className="flex flex-1 gap-1.5">
          <Input
            aria-label={tr("Base URL")}
            value={ep.baseURL}
            placeholder="http://host:port/v1"
            onChange={(e) => patch({ baseURL: e.target.value })}
            spellCheck={false}
            className="h-8 flex-1 font-mono text-[11.5px]"
          />
          <Button
            size="sm"
            variant="outline"
            onClick={() => void test()}
            disabled={!ep.baseURL.trim()}
            className="h-8 px-3 text-[11px]"
          >
            {tr("Test")}{" "}
          </Button>
        </div>
      </FieldRow>

      <FieldRow label={tr("Model ID")}>
        <ModelIdWithFetch
          value={ep.modelId}
          onChange={(v) => patch({ modelId: v })}
          onBlur={(v) => {
            if (v !== ep.modelId) void onPatch(ep.id, { modelId: v });
          }}
          baseUrl={ep.baseURL}
          placeholder={tr("model id")}
        />
      </FieldRow>

      <FieldRow label={tr("Context (tokens)")}>
        <ContextSizeRow
          value={ep.contextSize ?? 0}
          onCommit={(v) => patch({ contextSize: v })}
        />
      </FieldRow>

      <FieldRow label={tr("Reasoning")}>
        <div className="flex items-center gap-0.5">
          {(["off", "low", "medium", "high", "xhigh"] as ThinkingMode[]).map(
            (mode) => (
              <Button
                key={mode}
                size="sm"
                variant={ep.thinkingMode === mode ? "default" : "outline"}
                onClick={() =>
                  patch({ thinkingMode: mode === "off" ? undefined : mode })
                }
                className="h-7 px-2 text-[11px]"
              >
                {mode}
              </Button>
            ),
          )}
        </div>
        <span className="text-[10px] text-muted-foreground">
          {tr("Sends reasoning_effort - vLLM, Ollama, Z.AI, Fireworks, etc.")}{" "}
        </span>
      </FieldRow>

      <FieldRow label={tr("Vision")}>
        <div className="flex items-center gap-0.5">
          {(["auto", "on", "off"] as VisionOverride[]).map((mode) => (
            <Button
              key={mode}
              size="sm"
              variant={
                (ep.vision ?? "auto") === mode ? "default" : "outline"
              }
              onClick={() =>
                patch({ vision: mode === "auto" ? undefined : mode })
              }
              className="h-7 px-2 text-[11px]"
            >
              {mode}
            </Button>
          ))}
        </div>
      </FieldRow>

      <StatusLine status={testStatus} />
    </div>
  );
}

function OpenAICompatibleBlock({
  compatKey,
  onSaveKey,
  onClearKey,
}: {
  compatKey: string | null;
  onSaveKey: (v: string) => Promise<void>;
  onClearKey: () => Promise<void>;
}) {
  const tr = useT();
  const baseURL = usePreferencesStore((s) => s.openaiCompatibleBaseURL);
  const modelId = usePreferencesStore((s) => s.openaiCompatibleModelId);
  const thinkingMode = usePreferencesStore((s) => s.openaiCompatibleThinkingMode);
  const ctxSize = usePreferencesStore((s) => s.openaiCompatibleContextSize);
  const [urlDraft, setUrlDraft] = useState(baseURL);
  const [modelDraft, setModelDraft] = useState(modelId);
  const [keyDraft, setKeyDraft] = useState("");
  const [testStatus, setTestStatus] = useState<
    "idle" | "testing" | "ok" | "fail"
  >("idle");

  useEffect(() => setUrlDraft(baseURL), [baseURL]);
  useEffect(() => setModelDraft(modelId), [modelId]);

  const dirty =
    urlDraft.trim() !== baseURL || modelDraft.trim() !== modelId;

  const save = async () => {
    const u = urlDraft.trim();
    const m = modelDraft.trim();
    if (u !== baseURL) await setOpenaiCompatibleBaseURL(u);
    if (m !== modelId) await setOpenaiCompatibleModelId(m);
  };

  const test = async () => {
    setTestStatus("testing");
    try {
      const status = await invoke<number>("lm_ping", {
        baseUrl: urlDraft,
      });
      setTestStatus(status > 0 ? "ok" : "fail");
    } catch {
      setTestStatus("fail");
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <Label>{tr("Local / LAN — OpenAI-compatible endpoint")}</Label>
      </div>

      <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
        <FieldRow label={tr("Base URL")}>
          <div className="flex flex-1 gap-1.5">
            <Input
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
              onBlur={() => {
                const v = urlDraft.trim();
                if (v !== baseURL) void setOpenaiCompatibleBaseURL(v);
              }}
              placeholder="http://192.168.1.50:11434/v1"
              spellCheck={false}
              className="h-8 flex-1 font-mono text-[11.5px]"
            />
            <Button
              size="sm"
              variant="outline"
              onClick={() => void test()}
              disabled={!urlDraft.trim()}
              className="h-8 px-3 text-[11px]"
            >
              {tr("Test")}{" "}</Button>
            <Button
              size="sm"
              onClick={() => void save()}
              disabled={!dirty}
              className="h-8 px-3 text-[11px]"
            >
              {tr("Save")}{" "}</Button>
          </div>
          <div className="flex flex-wrap gap-1 pt-1">
            {LOCAL_SERVER_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                title={preset.url}
                onClick={() => {
                  setUrlDraft(preset.url);
                  if (preset.url !== baseURL) void setOpenaiCompatibleBaseURL(preset.url);
                }}
                className={cn(
                  "rounded-md border border-border/60 bg-card/60 px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-border hover:text-foreground",
                  urlDraft === preset.url && "border-primary/40 text-foreground",
                )}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </FieldRow>

        <FieldRow label={tr("Model ID")}>
          <ModelIdWithFetch
            value={modelDraft}
            onChange={setModelDraft}
            onBlur={(v) => { if (v !== modelId) void setOpenaiCompatibleModelId(v); }}
            baseUrl={urlDraft}
            placeholder={tr("llama3.1:8b, qwen2.5-coder-7b-instruct, gpt-5.5, …")}
          />
        </FieldRow>

        <FieldRow label={tr("API key")}>
          {compatKey ? (
            <div className="flex flex-1 items-center gap-1.5">
              <code className="flex-1 truncate rounded bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                {`${compatKey.slice(0, 4)}${"•".repeat(8)}${compatKey.slice(-4)}`}
              </code>
              <Button
                size="icon"
                variant="ghost"
                onClick={() => void onClearKey()}
                title={tr("Remove")}
                className="size-7 text-muted-foreground hover:text-destructive"
              >
                <HugeiconsIcon
                  icon={Cancel01Icon}
                  size={12}
                  strokeWidth={1.75}
                />
              </Button>
            </div>
          ) : (
            <div className="flex flex-1 gap-1.5">
              <Input
                type="password"
                value={keyDraft}
                onChange={(e) => setKeyDraft(e.target.value)}
                placeholder={tr("Optional — leave empty for unauthenticated endpoints")}
                spellCheck={false}
                className="h-8 flex-1 font-mono text-[11.5px]"
              />
              <Button
                size="sm"
                onClick={async () => {
                  const v = keyDraft.trim();
                  if (!v) return;
                  await onSaveKey(v);
                  setKeyDraft("");
                }}
                disabled={!keyDraft.trim()}
                className="h-8 px-3 text-[11px]"
              >
                {tr("Save")}{" "}</Button>
            </div>
          )}
        </FieldRow>

        <FieldRow label={tr("Context (tokens)")}>
          <ContextSizeRow
            value={ctxSize}
            onCommit={(v) => void setOpenaiCompatibleContextSize(v)}
          />
        </FieldRow>

        <FieldRow label={tr("Reasoning")}>
          <div className="flex items-center gap-0.5">
            {(["off", "low", "medium", "high", "xhigh"] as ThinkingMode[]).map((mode) => (
              <Button
                key={mode}
                size="sm"
                variant={thinkingMode === mode ? "default" : "outline"}
                onClick={() => void setOpenaiCompatibleThinkingMode(mode)}
                className="h-7 px-2 text-[11px]"
              >
                {mode}
              </Button>
            ))}
          </div>
          <span className="text-[10px] text-muted-foreground">
            {tr("Sends reasoning_effort — vLLM, Ollama, Z.AI, Fireworks, etc.")}{" "}</span>
        </FieldRow>

        <VisionRow
          value={usePreferencesStore((s) => s.openaiCompatibleVision)}
          onChange={(v) => void setOpenaiCompatibleVision(v)}
        />

        <StatusLine status={testStatus} />
      </div>
    </div>
  );
}

function FieldRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-3">
      <span className="w-16 shrink-0 text-[11px] tracking-tight text-muted-foreground">
        {label}
      </span>
      <div className="flex flex-1 items-center">{children}</div>
    </div>
  );
}

/** Context-size quick pills (16K / 32K / … / 1M) beside a numeric input.
 *  Pills commit instantly; the input commits on blur/Enter. Values are exact
 *  token counts — the pill labels are just short forms of the same numbers
 *  the provider actually receives. Empty pill match (odd size like 200000)
 *  highlights nothing; the input remains the source of truth. */
const CONTEXT_PRESETS = [
  { label: "16K", value: 16_384 },
  { label: "32K", value: 32_768 },
  { label: "64K", value: 65_536 },
  { label: "128K", value: 131_072 },
  { label: "200K", value: 200_000 },
  { label: "256K", value: 262_144 },
  { label: "1M", value: 1_048_576 },
] as const;

function ContextSizeRow({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (v: number) => void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState(value ? String(value) : "");
  useEffect(() => setDraft(value ? String(value) : ""), [value]);
  const commit = (raw: string) => {
    const v = parseInt(raw.trim(), 10);
    onCommit(Number.isFinite(v) && v > 0 ? v : 0);
  };
  return (
    <div className="flex flex-1 items-center gap-2">
      <Input
        type="number"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit(e.currentTarget.value);
            e.currentTarget.blur();
          }
        }}
        placeholder={tr("auto")}
        className="h-8 w-24 font-mono text-[11.5px]"
      />
      <div className="flex flex-wrap items-center gap-1">
        {CONTEXT_PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            title={`${p.value.toLocaleString()} tokens`}
            onClick={() => onCommit(p.value)}
            className={cn(
              "rounded-full border px-1.5 py-0.5 text-[10px] transition-colors",
              value === p.value
                ? "border-primary/50 bg-primary/10 text-foreground"
                : "border-border/60 text-muted-foreground hover:border-border hover:text-foreground",
            )}
          >
            {p.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Vision capability selector for user-configured endpoints. "auto" detects
 *  from the model name (vl / vision / llava / …); "on"/"off" override the
 *  detection — for models whose name gives no hint either way. */
function VisionRow({
  value,
  onChange,
}: {
  value: VisionOverride;
  onChange: (v: VisionOverride) => void;
}) {
  const tr = useT();
  return (
    <FieldRow label={tr("Vision")}>
      <div className="flex items-center gap-0.5">
        {(["auto", "on", "off"] as VisionOverride[]).map((mode) => (
          <Button
            key={mode}
            size="sm"
            variant={value === mode ? "default" : "outline"}
            onClick={() => onChange(mode)}
            className="h-7 px-2 text-[11px]"
          >
            {mode}
          </Button>
        ))}
      </div>
      <span className="text-[10px] text-muted-foreground">
        {tr("Auto detects from the name — set On/Off to force.")}{" "}</span>
    </FieldRow>
  );
}

function StatusLine({
  status,
}: {
  status: "idle" | "testing" | "ok" | "fail";
}) {
  const tr = useT();
  if (status === "idle") return null;
  if (status === "testing") {
    return (
      <span className="text-[10.5px] text-muted-foreground">{tr("Testing…")}</span>
    );
  }
  if (status === "ok") {
    return (
      <span className="flex items-center gap-1 text-[10.5px] text-emerald-600 dark:text-emerald-400">
        <HugeiconsIcon icon={CheckmarkCircle02Icon} size={11} strokeWidth={2} />
        {tr("Reachable — server responded.")}{" "}</span>
    );
  }
  return (
    <span className="text-[10.5px] text-destructive">
      {tr("Could not reach the server.")}{" "}</span>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-[11.5px] font-medium text-foreground">
      {children}
    </span>
  );
}

/** MemoChain embedded memory handler (2026-12-01): a global default switch
 *  plus per-session override (context-ring dropdown or `/memo`). Capsules are
 *  per-session and model-agnostic, so switching models mid-chat preserves
 *  capsule continuity without per-model configuration. */
const MEMOCHAIN_CEILING_PRESETS = [
  { label: "80K", value: 80_000 },
  { label: "125K", value: 125_000 },
  { label: "200K", value: 200_000 },
  { label: "320K", value: 320_000 },
] as const;

function MemoChainBlock() {
  const tr = useT();
  const enabled = usePreferencesStore((s) => s.memoChainEnabled);
  const ceiling = usePreferencesStore((s) => s.memoChainHotCeiling);
  const [ceilingDraft, setCeilingDraft] = useState(String(ceiling));
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => setCeilingDraft(String(ceiling)), [ceiling]);
  const commitCeiling = (raw: string) => {
    const v = parseInt(raw.trim(), 10);
    if (Number.isFinite(v)) {
      const clamped = Math.min(
        MEMOCHAIN_HOT_CEILING_MAX,
        Math.max(MEMOCHAIN_HOT_CEILING_MIN, v),
      );
      setCeilingDraft(String(clamped));
      void setMemoChainHotCeiling(clamped);
    } else {
      setCeilingDraft(String(ceiling));
    }
  };

  useEffect(() => {
    void invoke<{ available: boolean; error: string | null; weightsDigest: string | null; sessionCount: number }>("memochain_status").then((s) => {
      setStatus(
        s.available
          ? `weights ok — ${s.sessionCount} session(s) on disk`
          : `unavailable: ${s.error ?? "weights missing"}`,
      );
    }).catch((e) => setStatus(`unavailable: ${String(e)}`));
  }, []);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <Label>{tr("Durable memory (MemoChain)")}</Label>
        <span className="text-[10.5px] text-muted-foreground">
          {tr("Fold overflowing chat history into a verifiable in-app memory capsule (hot window + locally-derived fact sheet + recalled verbatim turns) instead of local summarization. Model-agnostic — toggle per session from the context ring or with /memo. Works offline.")}{" "}</span>
      </div>
      <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
        <FieldRow label={tr("Engine")}>
          <span className="flex-1 text-[11px] text-muted-foreground">
            {status ?? "…"}
          </span>
        </FieldRow>
        <FieldRow label={tr("Default")}>
          <div className="flex flex-1 items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {tr("Enable MemoChain for sessions by default")}{" "}</span>
            <Switch
              aria-label={tr("Enable MemoChain by default")}
              checked={enabled}
              onCheckedChange={(checked) => {
                void setMemoChainEnabled(checked);
              }}
            />
          </div>
        </FieldRow>
        <FieldRow label={tr("Hot ceiling")}>
          <div className="flex flex-1 flex-col gap-1">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={MEMOCHAIN_HOT_CEILING_MIN}
                max={MEMOCHAIN_HOT_CEILING_MAX}
                step={5000}
                value={ceilingDraft}
                onChange={(e) => setCeilingDraft(e.target.value)}
                onBlur={(e) => commitCeiling(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitCeiling(e.currentTarget.value);
                    e.currentTarget.blur();
                  }
                }}
                className="h-8 w-28 font-mono text-[11.5px]"
              />
              <div className="flex flex-wrap items-center gap-1">
                {MEMOCHAIN_CEILING_PRESETS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    title={`${p.value.toLocaleString()} tokens`}
                    onClick={() => {
                      setCeilingDraft(String(p.value));
                      void setMemoChainHotCeiling(p.value);
                    }}
                    className={cn(
                      "rounded-full border px-1.5 py-0.5 text-[10px] transition-colors",
                      ceiling === p.value
                        ? "border-primary/50 bg-primary/10 text-foreground"
                        : "border-border/60 text-muted-foreground hover:border-border hover:text-foreground",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <span className="text-[10px] text-muted-foreground">
              {tr("Absolute hot-window ceiling for the capped fold rules (local models with a custom Context size, and cloud models whose prompt cache has no discount). Fold fires at min(ceiling, 60% of the model context). Default 125k — higher keeps more verbatim context before folding (less forgetting), lower folds sooner.")}{" "}</span>
          </div>
        </FieldRow>
      </div>
    </div>
  );
}

/** Code mode global default (2026-12-03): token diet on by default — new
 *  and non-overridden sessions ship the ~20-tool coding core + slim prompt.
 *  Sessions override with /code or /code off. */
function CodeModeBlock() {
  const tr = useT();
  const enabled = usePreferencesStore((s) => s.codeModeEnabled);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <Label>{tr("Code mode (token diet)")}</Label>
        <span className="text-[10.5px] text-muted-foreground">
          {tr("Run sessions on the reduced coding toolset by default (~20 tools instead of ~75, slim system prompt) — a large cut of input-token spend on every step of every turn. Sessions can override with /code and /code off. MCP tools stay deferred behind mcp_use_server either way.")}{" "}</span>
      </div>
      <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
        <FieldRow label={tr("Default")}>
          <div className="flex flex-1 items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {tr("Enable Code mode for sessions by default")}{" "}</span>
            <Switch
              aria-label={tr("Enable Code mode by default")}
              checked={enabled}
              onCheckedChange={(checked) => {
                void setCodeModeEnabled(checked);
              }}
            />
          </div>
        </FieldRow>
      </div>
    </div>
  );
}

// Native media generation uses the same provider keys configured above:
// image generation/editing on Google, OpenAI, and xAI; video on Google
// Gemini Omni Flash and xAI Grok Imagine. Other engines are available via
// their official MCP servers in Settings → MCP.

// Cost tracker chart constants (module scope: no per-render churn).
type ChartDay = CostReport["perDay"][number];
const RANGE_LABELS: Record<string, string> = { "7": "7d", "30": "30d", "180": "6mo", "365": "1y" };
/** Fixed palette: top-6 models by spend get a color, the rest fold into "other". */
const SEGMENT_COLORS = [
  "bg-primary",
  "bg-emerald-500",
  "bg-sky-500",
  "bg-amber-500",
  "bg-violet-500",
  "bg-rose-500",
] as const;

/** UI read window: the tracker aggregates the newest N ledger rows. Sized
 *  well above ~30 days of heavy use (~750 rows/day) so the 30d range has real
 *  data behind it; 6mo/1y remain best-effort within disk retention. The Rust
 *  read cap (READ_LIMIT) sits above this, and the ledger keeps 16 rotated
 *  generations plus the live file (17 files, ~80k rows) so this window is
 *  never disk-starved. */
const LEDGER_READ_CAP = 60_000;

function CostTrackerBlock() {
  const tr = useT();
  const [report, setReport] = useState<CostReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Chart state - MUST sit ABOVE the early returns below: hooks after a
  // conditional return change the hook count when the async load lands
  // ("Rendered more hooks than during the previous render").
  const [rangeDays, setRangeDays] = useState<7 | 30 | 180 | 365>(30);
  const [metric, setMetric] = useState<"usd" | "tokens">("usd");
  const [rowCap, setRowCap] = useState(false);
  const coveredSince = report?.perDay[0]?.day ?? null;
  const truncationNotice = rowCap
    ? `Showing the newest ${LEDGER_READ_CAP.toLocaleString()} ledger rows${coveredSince ? ` (back to ${coveredSince})` : ""} - older history exists beyond the read cap.`
    : "";

  const load = () => {
    // Cap the read above the UI aggregation window. Truncation detection:
    // ask for ONE row more than the cap - if that extra row comes back,
    // older rows exist beyond the cap and the notice fires. (A bare
    // `rows.length === cap` is ambiguous: exactly-at-cap could also be a
    // ledger that just happens to hold precisely that many rows, in which
    // case the notice would be a false alarm.)
    readUsageLedger(LEDGER_READ_CAP + 1)
      .then((rows) => {
        setRowCap(rows.length > LEDGER_READ_CAP);
        setReport(aggregateUsage(rows.slice(0, LEDGER_READ_CAP) as UsageLedgerRow[]));
      })
      .catch((e) => setError(String(e)));
  };

  // Lazy + manual: the ledger can hold months of rows; re-reading on every
  // Settings render would be waste. Reload when the section (re)mounts or
  // after an explicit action (clear).
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (error) {
    return (
      <div className="flex flex-col gap-0.5">
        <Label>{tr("Cost tracker")}</Label>
        <span className="text-[10.5px] text-muted-foreground">
          {tr("Ledger unavailable:")}{" "}{error}
        </span>
      </div>
    );
  }

  if (report === null) {
    return (
      <div className="flex flex-col gap-0.5">
        <Label>{tr("Cost tracker")}</Label>
        <span className="text-[11px] text-muted-foreground">{tr("Reading ledger…")}</span>
      </div>
    );
  }

  const { perModel, perDay } = report;
  const hasData = report.totals.requests > 0;

  // RANGE-SCOPED KPIs: the header cards and By-model list follow the SAME
  // range selector as the chart. Previously they showed all-time totals
  // while the chart obeyed the selector.
  const rangeStart = Date.now() - rangeDays * 86_400_000;
  const scopedRowsDays = perDay.filter((d) => {
    const t = new Date(d.day + "T00:00:00").getTime();
    return t >= rangeStart;
  });
  const scopedTotals = {
    spentUsd: scopedRowsDays.reduce((a, d) => a + d.spentUsd, 0),
    savedUsd: scopedRowsDays.reduce((a, d) => a + d.savedUsd, 0),
    requests: scopedRowsDays.reduce((a, d) => a + d.tokens.input + d.tokens.output, 0),
  };
  // Without MemoChain = spent + savings over the SAME range-scoped rows the
  // other two cards use (2026-12-17 scope fix: Saved/Without were all-time
  // while Spent obeyed the range selector).
  const scopedWithoutMemoChainUsd = scopedTotals.spentUsd + scopedTotals.savedUsd;

  // CALENDAR-DAY WINDOW: take the last N CALENDAR days (not last N active
  // days), filling inactive days with empty buckets so gaps show as gaps.
  const chartDays: ChartDay[] = [];
  if (perDay.length > 0) {
    const byDay = new Map(perDay.map((d) => [d.day, d]));
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    for (let i = rangeDays - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const key = d.toLocaleDateString("sv-SE"); // YYYY-MM-DD
      chartDays.push(
        byDay.get(key) ?? {
          day: key,
          spentUsd: 0,
          savedUsd: 0,
          tokens: { input: 0, output: 0 },
          byModel: {},
          tokensByModel: {},
          savedByModel: {},
        },
      );
    }
  }

  // RANGE-SCOPED BY-MODEL: aggregate the chart days (which are the scoped
  // calendar window) so the list matches the selector instead of showing
  // all-time totals under a "selected range" label. Per-day buckets carry
  // per-model USD (byModel), per-model combined tokens (tokensByModel) and
  // per-model MemoChain savings (savedByModel), so the scoped list shows
  // USD + total tokens + WHICH model the fold savings came from (in/out
  // split stays all-time when the range does not cover the whole ledger).
  const scopedByModel = new Map<
    string,
    {
      provider: string;
      spentUsd: number;
      savedUsd: number;
      tokens: { input: number; output: number };
    }
  >();
  for (const d of chartDays) {
    for (const [modelId, usd] of Object.entries(d.byModel)) {
      const m =
        scopedByModel.get(modelId) ??
        { provider: modelId, spentUsd: 0, savedUsd: 0, tokens: { input: 0, output: 0 } };
      m.spentUsd += usd;
      m.savedUsd += d.savedByModel[modelId] ?? 0;
      m.tokens.input += d.tokensByModel[modelId] ?? 0;
      scopedByModel.set(modelId, m);
    }
  }
  const scopedModels = [...scopedByModel.entries()]
    .map(([modelId, m]) => ({
      modelId,
      provider: m.provider,
      spentUsd: m.spentUsd,
      savedUsd: m.savedUsd,
      tokens: m.tokens,
    }))
    .sort((a, b) => b.spentUsd - a.spentUsd);
  const listModels = scopedModels.length > 0 ? scopedModels : perModel;
  // Top fold-saver in the selected range (2026-12-17: the Saved card used to
  // show one lump sum; name the model the savings actually came from).
  const topSaved = [...listModels]
    .filter((m) => m.savedUsd > 0)
    .sort((a, b) => b.savedUsd - a.savedUsd)[0];
  const topSavedShare =
    topSaved && scopedTotals.savedUsd > 0
      ? Math.round((topSaved.savedUsd / scopedTotals.savedUsd) * 100)
      : 0;

  const topModels = listModels.slice(0, 6).map((m) => m.modelId);
  const modelColor = (modelId: string) =>
    modelId === "other"
      ? "bg-muted-foreground/40"
      : SEGMENT_COLORS[topModels.indexOf(modelId) === -1 ? 5 : topModels.indexOf(modelId)];

  // TOKENS-MODE FIX: segments must come from tokensByModel when the metric
  // is tokens - byModel carries USD and produced 1px slivers at token scale.
  const barValue = (b: ChartDay) =>
    metric === "usd" ? b.spentUsd : b.tokens.input + b.tokens.output;
  const maxBar = Math.max(...chartDays.map(barValue), 0.0001);
  const fmtBar = (v: number) =>
    metric === "usd" ? formatUsd(v) : formatTokens(v);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <Label>{tr("Cost tracker")}</Label>
        <span className="text-[10.5px] text-muted-foreground">
          {tr("Every finished agent request appends a content-free ledger row with the price snapshot taken at request time. Totals never change when prices change — each request is priced at request time, not today&apos;s.")}{" "}</span>
      </div>
      <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
        {!hasData ? (
          <span className="text-[11px] italic text-muted-foreground">
            {tr("No usage recorded yet — send a chat message and the first request will appear here.")}{" "}</span>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2">
              <div className="flex flex-col gap-0.5">
                <span className="text-[10.5px] text-muted-foreground">
                  {tr("Spent")}{" "}</span>
                <span className="text-lg font-semibold tabular-nums">
                  {formatUsd(scopedTotals.spentUsd)}
                </span>
                <span className="text-[10px] text-muted-foreground">
                  {tr("in the selected range")}{" "}</span>
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-[10.5px] text-muted-foreground">
                  {tr("Saved (MemoChain)")}{" "}</span>
                <span className="text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  {formatUsd(scopedTotals.savedUsd)}
                </span>
                <span className="text-[10px] text-muted-foreground">
                  {tr("est. fold savings, selected range")}{" "}</span>
                {topSaved && (
                  <span className="text-[10px] truncate text-muted-foreground" title={`${topSaved.modelId} saved ${formatUsd(topSaved.savedUsd)} in the selected range`}>
                    {topSavedShare >= 50
                      ? `mostly ${topSaved.modelId} (${topSavedShare}%)`
                      : `top: ${topSaved.modelId}`}
                  </span>
                )}
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-[10.5px] text-muted-foreground">
                  {tr("Without MemoChain")}{" "}</span>
                <span className="text-lg font-semibold tabular-nums">
                  {formatUsd(scopedWithoutMemoChainUsd)}
                </span>
                <span className="text-[10px] text-muted-foreground">
                  {tr("spent plus savings")}{" "}</span>
              </div>
            </div>

            {perModel.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-[11px] text-muted-foreground">
                  {tr("By model (selected range)")}{" "}</span>
                <div className="flex flex-col gap-0.5">
                  {listModels.slice(0, 8).map((m) => (
                    <div
                      key={m.modelId}
                      className="flex items-baseline justify-between gap-2 text-[11px]"
                    >
                      <span
                        className={cn("size-1.5 shrink-0 rounded-full", modelColor(m.modelId))}
                        aria-hidden="true"
                      />
                      <span
                        className="min-w-0 flex-1 truncate text-[11.5px] font-medium"
                        title={`${m.modelId} · ${m.provider}`}
                      >
                        {m.modelId}
                      </span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {formatTokens(m.tokens.input)} {tr("tokens")}{" "}</span>
                      {m.savedUsd > 0 && (
                        <span
                          className="shrink-0 text-right tabular-nums text-emerald-600 dark:text-emerald-400"
                          title={`MemoChain saved ${formatUsd(m.savedUsd)} on ${m.modelId} in the selected range`}
                        >
                          {tr("saved")}{" "}{formatUsd(m.savedUsd)}
                        </span>
                      )}
                      <span
                        className="w-16 shrink-0 text-right tabular-nums"
                        title={
                          isCliProvider(m.provider as ProviderId)
                            ? `${m.modelId} runs on a subscription plan - usage is included, not billed per token`
                            : undefined
                        }
                      >
                        {isCliProvider(m.provider as ProviderId)
                          ? "plan"
                          : formatUsd(m.spentUsd)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {chartDays.length > 0 && (
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-muted-foreground">
                    {metric === "usd" ? "Spend per day" : "Tokens per day"} {tr("· stacked by model")}{" "}</span>
                  <div className="flex items-center gap-1">
                    {(["usd", "tokens"] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        aria-pressed={metric === m}
                        onClick={() => setMetric(m)}
                        className={cn(
                          "rounded-sm px-1.5 py-0.5 text-[10px] transition-colors",
                          metric === m
                            ? "bg-accent font-medium text-foreground"
                            : "text-muted-foreground hover:bg-accent/50",
                        )}
                      >
                        {m === "usd" ? "USD" : "Tokens"}
                      </button>
                    ))}
                    <span className="mx-0.5 w-px bg-border" />
                    {([7, 30, 180, 365] as const).map((r) => (
                      <button
                        key={r}
                        type="button"
                        aria-pressed={rangeDays === r}
                        onClick={() => setRangeDays(r)}
                        className={cn(
                          "rounded-sm px-1.5 py-0.5 text-[10px] transition-colors",
                          rangeDays === r
                            ? "bg-accent font-medium text-foreground"
                            : "text-muted-foreground hover:bg-accent/50",
                        )}
                      >
                        {RANGE_LABELS[String(r)]}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex items-end gap-px" style={{ height: "44px" }}>
                  {chartDays.map((d) => {
                    const v = barValue(d);
                    // PER-METRIC SEGMENTS: in tokens mode the segment values
                    // come from tokensByModel, in USD mode from byModel.
                    const source: Record<string, number> =
                      metric === "usd" ? d.byModel : d.tokensByModel;
                    const models = Object.entries(source)
                      .map(([modelId, val]) => ({
                        modelId: topModels.includes(modelId) ? modelId : "other",
                        val,
                      }))
                      .reduce<Record<string, number>>((acc, s) => {
                        acc[s.modelId] = (acc[s.modelId] ?? 0) + s.val;
                        return acc;
                      }, {});
                    // Ascending so the biggest segment renders at the
                    // BASE of the stack (last child renders last = bottom-up).
                    const segs = Object.entries(models).sort((a, b) => a[1] - b[1]);
                    const fmtSeg = metric === "usd" ? formatUsd : formatTokens;
                    const tip = `${d.day}: ${fmtBar(v)}${
                      segs.length > 1
                        ? "\n" + segs.map(([id, val]) => `${id}: ${fmtSeg(val)}`).join("\n")
                        : ""
                    }`;
                    const hasValue = v > 0;
                    return (
                      <div
                        key={d.day}
                        className="flex flex-1 flex-col justify-end"
                        title={tip}
                      >
                        {hasValue ? (
                          <div className="flex flex-col">
                            {segs.map(([id, val]) => (
                              <div
                                key={id}
                                className={cn("w-full", modelColor(id))}
                                style={{
                                  height: `${Math.max(
                                    1,
                                    Math.round((val / maxBar) * 40),
                                  )}px`,
                                }}
                              />
                            ))}
                          </div>
                        ) : (
                          <div
                            className="w-full rounded-sm bg-muted-foreground/20"
                            style={{ height: "2px" }}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="flex items-center gap-px">
                  {chartDays.map((d, i) => (
                    <div
                      key={d.day}
                      className="flex-1 truncate text-center text-[8px] text-muted-foreground/70"
                    >
                      {i === 0 || i === chartDays.length - 1 ? d.day.slice(5) : ""}
                    </div>
                  ))}
                </div>
              </div>
            )}
            {(rowCap || truncationNotice) && (
              <span className="text-[9.5px] text-amber-500">
                {truncationNotice}
              </span>
            )}
            <div className="flex items-center justify-between">
              <span className="text-[9.5px] text-muted-foreground/70">
                {tr("~/.kai/usage-ledger.jsonl · append-only")}{" "}</span>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-5 px-1.5 text-[10px] text-muted-foreground"
                  onClick={load}
                >
                  {tr("Refresh")}{" "}</Button>
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-5 px-1.5 text-[10px] text-muted-foreground hover:text-destructive"
                  onClick={() => {
                    if (
                      window.confirm(
                        "Delete the entire usage history? This cannot be undone.",
                      )
                    ) {
                      clearUsageLedger();
                      setRowCap(false);
                      setReport({
                        totals: {
                          spentUsd: 0,
                          savedUsd: 0,
                          withoutMemoChainUsd: 0,
                          netUsd: 0,
                          requests: 0,
                          unpricedRequests: 0,
                        },
                        perModel: [],
                        perDay: [],
                      });
                    }
                  }}
                >
                  {tr("Clear history")}{" "}</Button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}