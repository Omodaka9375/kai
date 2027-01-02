import {
  setCodeModeDefault,
  setCustomContextLimit,
  setMemoChainDefault,
  setMemoChainHotCeiling,
  registerLocalEndpoints,
  localEndpointModelId,
} from "@/modules/ai/config";
import { create } from "zustand";
import {
  DEFAULT_PREFERENCES,
  loadPreferences,
  onPreferencesChange,
  type Preferences,
} from "./store";

type State = Preferences & {
  hydrated: boolean;
  /** Subscribe & hydrate. Idempotent — safe to call from multiple windows. */
  init: () => Promise<void>;
};

function syncContextOverrides(prefs: Preferences) {
  setCustomContextLimit("openai-compatible-custom", prefs.openaiCompatibleContextSize ?? 0);
}

/** Push the local/LAN endpoint list into the model registry so the picker
 *  and getModel() resolve every "+ endpoint" entry. */
function syncLocalEndpoints(prefs: Preferences) {
  registerLocalEndpoints(prefs.localCompatEndpoints ?? []);
  // Per-endpoint context overrides ride the same customContextOverrides
  // registry as the legacy slot's (agent.ts reads them via
  // hasCustomContextLimit for the MemoChain fold policy).
  for (const ep of prefs.localCompatEndpoints ?? []) {
    if (!ep.id) continue;
    setCustomContextLimit(localEndpointModelId(ep.id), ep.contextSize ?? 0);
  }
}

/** Push the global MemoChain default into the config module so
 *  `isMemoChainEnabledForSession` answers for the CURRENT preference state. */
function syncMemoChainDefault(prefs: Preferences) {
  setMemoChainDefault(prefs.memoChainEnabled === true);
}

/** Push the tunable MemoChain fold ceiling into the config module so
 *  `foldLimitsFor` answers with the CURRENT preference state. */
function syncMemoChainCeiling(prefs: Preferences) {
  setMemoChainHotCeiling(prefs.memoChainHotCeiling);
}

/** Push the global Code-mode default into the config module so
 *  `isCodeModeActiveForSession` answers for the CURRENT preference state. */
function syncCodeModeDefault(prefs: Preferences) {
  setCodeModeDefault(prefs.codeModeEnabled === true);
}

/** Push the user's group-name pool into the group store (empty = defaults).
 *  LAZY import: groupChatStore transitively pulls mcpManager/mcpOAuth whose
 *  module top-levels call createProxyFetch — a static import here creates
 *  an import cycle that leaves proxyFetch half-initialized (broke
 *  domain/web/assemblyai suites). Import at call time instead. */
function syncGroupNamePool(raw: string) {
  void import("@/modules/ai/store/groupChatStore").then((m) => {
    m.setGroupNamePool(
      raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    );
  });
}

let initialized = false;

export const usePreferencesStore = create<State>((set) => ({
  ...DEFAULT_PREFERENCES,
  hydrated: false,
  init: async () => {
    if (initialized) return;
    initialized = true;
    const prefs = await loadPreferences();
    set({ ...prefs, hydrated: true });
    // Push custom context sizes into the config module.
    syncContextOverrides(prefs);
    // Push the local/LAN endpoint list into the model registry.
    syncLocalEndpoints(prefs);
    // Push the global MemoChain default into the config module.
    syncMemoChainDefault(prefs);
    // Push the tunable MemoChain fold ceiling into the config module.
    syncMemoChainCeiling(prefs);
    // Push the global Code-mode default into the config module.
    syncCodeModeDefault(prefs);
    if (prefs.groupNamePool) syncGroupNamePool(prefs.groupNamePool);
    void onPreferencesChange((key, value) => {
      set({ [key]: value } as Partial<State>);
      if (key === "openaiCompatibleContextSize") {
        syncContextOverrides({
          ...usePreferencesStore.getState(),
          [key]: value as number,
        });
      }
      if (key === "localCompatEndpoints") {
        syncLocalEndpoints(usePreferencesStore.getState());
      }
      if (key === "memoChainEnabled") {
        syncMemoChainDefault({
          ...usePreferencesStore.getState(),
          memoChainEnabled: value === true,
        });
      }
      if (key === "memoChainHotCeiling") {
        syncMemoChainCeiling({
          ...usePreferencesStore.getState(),
          memoChainHotCeiling: value as number,
        });
      }
      if (key === "codeModeEnabled") {
        syncCodeModeDefault({
          ...usePreferencesStore.getState(),
          codeModeEnabled: value === true,
        });
      }
      if (key === "groupNamePool") syncGroupNamePool(String(value ?? ""));
    });
  },
}));
