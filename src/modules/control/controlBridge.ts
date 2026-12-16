/**
 * KAI Control Plane webview bridge - the dispatch half of the round-trip.
 *
 * Rust (control.rs) emits "kai-control-request"; THIS module resolves the
 * action against the live stores and answers via invoke("control_respond").
 * Mounted unconditionally at the App root (same rule as AiComposerProvider:
 * a conditional wrapper would remount the tree when keys resolve).
 *
 * Contract:
 *  - Exactly one response per request id (the Rust side one-shots the
 *    pending entry; a second respond is a no-op, never an error).
 *  - Read handlers hydrate lazily but never mutate; the P1 mutating
 *    handlers go through the SAME store functions the UI's own buttons
 *    call (newSession, deleteSession, switchSession, renameSession,
 *    setPreferences) so approval semantics and persistence are identical.
 *  - A handler that throws answers ok:false with the message - the awaiting
 *    agent gets the failure instead of a timeout.
 *  - The bridge NEVER answers requests after app teardown (unlisten runs
 *    on unmount) - expired ids are ignored by the Rust sweeper.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  type ControlRequestPayload,
  type ControlResponsePayload,
} from "./catalog";

type Handler = (
  args: Record<string, unknown>,
) => Promise<unknown> | unknown;

/** Lazily-imported store surfaces. Static imports of chatStore here would
 *  drag the whole AI subsystem into every window that mounts the bridge
 *  (settings window) - the bridge must stay cheap. */
async function chatStore() {
  return (await import("@/modules/ai/store/chatStore")).useChatStore.getState();
}

/** Hydrated chat access for transcript reads (module fn, not store state). */
async function ensureHydrated(sessionId: string) {
  const { ensureChatHydrated } = await import("@/modules/ai/store/chatStore");
  return ensureChatHydrated(sessionId);
}

/** Settings setters + validation constants, loaded lazily with the enums
 *  they validate against (same module the settings UI + settings_update
 *  tool use - one validation path for every surface). */
type SettingsSetters = {
  setTheme: (v: "light" | "dark" | "system") => void;
  setUiThemeId: (v: string) => void;
  setEditorTheme: (v: never) => void;
  setVimMode: (v: boolean) => void;
  setEditorWordWrap: (v: boolean) => void;
  setShowHidden: (v: boolean) => void;
  setTerminalFontSize: (v: number) => void;
  setTerminalScrollback: (v: number) => void;
  setZoomLevel: (v: number) => void;
};

async function useSettingsSetters(): Promise<{
  setters: SettingsSetters;
  uiThemeIds: string[];
  editorThemeIds: string[];
  fontMin: number;
  fontMax: number;
  scrollMin: number;
  scrollMax: number;
}> {
  const store = await import("@/modules/settings/store");
  const themes = await import("@/modules/theme/palettes");
  return {
    setters: {
      setTheme: store.setTheme,
      setUiThemeId: store.setUiThemeId,
      setEditorTheme: store.setEditorTheme as never,
      setVimMode: store.setVimMode,
      setEditorWordWrap: store.setEditorWordWrap,
      setShowHidden: store.setShowHidden,
      setTerminalFontSize: store.setTerminalFontSize,
      setTerminalScrollback: store.setTerminalScrollback,
      setZoomLevel: store.setZoomLevel,
    },
    uiThemeIds: themes.UI_THEMES.map((t) => t.id),
    editorThemeIds: [...store.EDITOR_THEMES] as unknown as string[],
    fontMin: store.TERMINAL_FONT_SIZE_MIN,
    fontMax: store.TERMINAL_FONT_SIZE_MAX,
    scrollMin: store.TERMINAL_SCROLLBACK_MIN,
    scrollMax: store.TERMINAL_SCROLLBACK_MAX,
  };
}

/** The registry: action -> handler. Pinned by control.test.ts against
 *  CONTROL_ACTIONS so the two lists cannot drift apart. */
const handlers: Record<string, Handler> = {
  // ── READ (P0) ──────────────────────────────────────────────────────
  "project.list": async () => {
    const { getAllProjectRuntimes, getActiveProjectRuntime } = await import(
      "@/modules/ai/store/projectRegistry"
    );
    const active = getActiveProjectRuntime();
    return {
      projects: getAllProjectRuntimes().map((r) => ({
        id: r.id,
        root: r.root,
        env: r.env,
        active: active?.id === r.id,
      })),
    };
  },

  "session.list": async (args) => {
    const projectId = typeof args.projectId === "string" ? args.projectId : undefined;
    const store = await chatStore();
    const { getProjectActiveSession } = await import(
      "@/modules/ai/store/projectRegistry"
    );
    // Project filter is a representative narrowing: the full per-project
    // roster rides sessionPreferences (archivedAt lives there, not on
    // SessionMeta). We surface the project's ACTIVE session id so callers
    // can target session.read_transcript correctly.
    const sessions = store.sessions.map((s) => ({
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      workspaceRoot: s.workspaceRoot ?? null,
    }));
    return {
      sessions,
      activeSessionId: store.activeSessionId,
      projectActiveSession: projectId
        ? getProjectActiveSession(projectId) ?? null
        : null,
    };
  },

  "session.read_transcript": async (args) => {
    const sessionId = String(args.sessionId ?? "");
    if (!sessionId) throw new Error("sessionId is required");
    const limitRaw = Number(args.limit ?? 80);
    const limit = Number.isFinite(limitRaw)
      ? Math.max(1, Math.min(Math.round(limitRaw), 500))
      : 80;
    const store = await chatStore();
    if (!store.sessions.some((s) => s.id === sessionId)) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    const chat = await ensureHydrated(sessionId);
    const msgs = [...chat.messages].slice(-limit);
    return {
      sessionId,
      count: msgs.length,
      total: chat.messages.length,
      messages: msgs.map((m) => ({
        id: m.id,
        role: m.role,
        parts: (m.parts ?? [])
          .filter(
            (p: { type?: string }): p is { type: "text"; text: string } =>
              p.type === "text",
          )
          .map((p: { text: string }) => ({ type: "text", text: p.text })),
      })),
    };
  },

  "tab.list": async () => {
    // Tabs are React state inside the active project's workspace; the
    // authoritative registry is useTabs per project. AppShell registers a
    // snapshot getter (registerTabReader) so the bridge serves tab.list
    // without owning tab state.
    const reader = tabReaderRef;
    if (!reader) return { tabs: [], note: "no tab reader installed (not in a project window)" };
    return reader();
  },

  "settings.get": async () => {
    const { usePreferencesStore } = await import("@/modules/settings/preferences");
    const p = usePreferencesStore.getState();
    // Cosmetic + behavioral prefs only. Secret-shaped fields are absent by
    // construction (keys live in the OS keyring, never in this store).
    return {
      theme: p.theme,
      uiThemeId: p.uiThemeId,
      editorTheme: p.editorTheme,
      vimMode: p.vimMode,
      editorWordWrap: p.editorWordWrap,
      showHidden: p.showHidden,
      terminalFontSize: p.terminalFontSize,
      terminalScrollback: p.terminalScrollback,
      zoomLevel: p.zoomLevel,
      customInstructions: p.customInstructions,
    };
  },

  // ── MUTATE (P1) — same store functions the UI's own buttons call ──
  "project.open": async (args) => {
    const root = String(args.root ?? "").trim();
    if (!root) throw new Error("root is required");
    // Path sanity only: the runtime factory normalizes; the shell/fs layer
    // applies the same workspace trust gates any open project gets.
    if (root.includes("\0")) throw new Error("invalid root path");
    const seam = appSeamRef;
    if (!seam?.openProject) {
      throw new Error("project seam not installed (AppShell not ready)");
    }
    const id = await seam.openProject(root);
    return { projectId: id ?? null };
  },

  "project.close": async (args) => {
    const projectId = String(args.projectId ?? "");
    if (!projectId) throw new Error("projectId is required");
    const seam = appSeamRef;
    if (!seam?.closeProject) throw new Error("project seam not installed");
    // Control-plane close is a USER-DELEGATED close: it runs the same
    // performClose path (group cleanup + workspace unmount) directly -
    // the agent's approval card on kai_control IS the confirmation the
    // AlertDialog would have asked for.
    const ok = seam.closeProject(projectId);
    return { closed: ok };
  },

  "project.activate": async (args) => {
    const projectId = String(args.projectId ?? "");
    if (!projectId) throw new Error("projectId is required");
    const seam = appSeamRef;
    if (!seam?.switchProject) throw new Error("project seam not installed");
    seam.switchProject(projectId);
    return { activated: projectId };
  },

  "session.create": async () => {
    const store = await chatStore();
    const id = store.newSession();
    return { sessionId: id };
  },

  "session.activate": async (args) => {
    const sessionId = String(args.sessionId ?? "");
    if (!sessionId) throw new Error("sessionId is required");
    const store = await chatStore();
    if (!store.sessions.some((s) => s.id === sessionId)) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    store.switchSession(sessionId);
    return { activeSessionId: sessionId };
  },

  "session.delete": async (args) => {
    const sessionId = String(args.sessionId ?? "");
    if (!sessionId) throw new Error("sessionId is required");
    const store = await chatStore();
    if (!store.sessions.some((s) => s.id === sessionId)) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    if (store.activeSessionId === sessionId) {
      throw new Error(
        "cannot delete the active session - activate another session first",
      );
    }
    store.deleteSession(sessionId);
    return { deleted: sessionId };
  },

  "session.rename": async (args) => {
    const sessionId = String(args.sessionId ?? "");
    const title = String(args.title ?? "").trim();
    if (!sessionId) throw new Error("sessionId is required");
    if (!title) throw new Error("title is required");
    if (title.length > 200) throw new Error("title too long (max 200)");
    const store = await chatStore();
    if (!store.sessions.some((s) => s.id === sessionId)) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    store.renameSession(sessionId, title);
    return { sessionId, title };
  },

  "tab.close": async (args) => {
    const tabId = Number(args.tabId);
    if (!Number.isFinite(tabId)) throw new Error("tabId is required");
    const seam = appSeamRef;
    if (!seam?.closeTab) throw new Error("tab seam not installed");
    const ok = seam.closeTab(tabId);
    // Unknown tab id = the agent's picture of the tab bar is stale: an
    // explicit error beats a silent false it would read as success.
    if (!ok) throw new Error(`unknown tab: ${tabId}`);
    return { closed: true };
  },

  "tab.activate": async (args) => {
    const tabId = Number(args.tabId);
    if (!Number.isFinite(tabId)) throw new Error("tabId is required");
    const seam = appSeamRef;
    if (!seam?.activateTab) throw new Error("tab seam not installed");
    const ok = seam.activateTab(tabId);
    if (!ok) throw new Error(`unknown tab: ${tabId}`);
    return { activated: true };
  },

  "settings.set": async (args) => {
    const key = String(args.key ?? "");
    const value = args.value;
    // Whitelist - the catalog type narrows, but args cross the IPC boundary
    // untyped, so the runtime gate is here. NO secret-adjacent key can ever
    // ride this (keys live in the OS keyring, not this store). The setters
    // are the SAME ones the settings UI and the settings_update agent tool
    // call - validation and persistence are identical by construction.
    const cfg = await useSettingsSetters();
    const s = cfg.setters;
    switch (key) {
      case "theme": {
        const v = String(value ?? "");
        if (!["light", "dark", "system"].includes(v)) {
          throw new Error("theme must be light | dark | system");
        }
        s.setTheme(v as "light" | "dark" | "system");
        return { key, value: v };
      }
      case "uiThemeId": {
        const v = String(value ?? "");
        if (!cfg.uiThemeIds.includes(v)) {
          throw new Error(`unknown uiThemeId: ${v}`);
        }
        s.setUiThemeId(v);
        return { key, value: v };
      }
      case "editorTheme": {
        const v = String(value ?? "");
        if (!cfg.editorThemeIds.includes(v)) {
          throw new Error(`unknown editorTheme: ${v}`);
        }
        s.setEditorTheme(v as never);
        return { key, value: v };
      }
      case "vimMode":
      case "editorWordWrap":
      case "showHidden": {
        const b = value === true || value === "true";
        if (key === "vimMode") s.setVimMode(b);
        else if (key === "editorWordWrap") s.setEditorWordWrap(b);
        else s.setShowHidden(b);
        return { key, value: b };
      }
      case "terminalFontSize": {
        const n = Number(value);
        if (!Number.isFinite(n) || n < cfg.fontMin || n > cfg.fontMax) {
          throw new Error(`terminalFontSize must be ${cfg.fontMin}-${cfg.fontMax}`);
        }
        s.setTerminalFontSize(Math.round(n));
        return { key, value: Math.round(n) };
      }
      case "terminalScrollback": {
        const n = Number(value);
        if (!Number.isFinite(n) || n < cfg.scrollMin || n > cfg.scrollMax) {
          throw new Error(`terminalScrollback must be ${cfg.scrollMin}-${cfg.scrollMax}`);
        }
        s.setTerminalScrollback(Math.round(n));
        return { key, value: Math.round(n) };
      }
      case "zoomLevel": {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0.5 || n > 2.0) {
          throw new Error("zoomLevel must be 0.5-2.0");
        }
        s.setZoomLevel(n);
        return { key, value: n };
      }
      default:
        throw new Error(`setting not controllable: ${key}`);
    }
  },
};

/** App-level seam: project open/close/switch + tab close/activate live in
 *  AppShell's component state (not a store), so AppShell registers closures
 *  here on mount. Absent seam = those actions refuse cleanly. */
type AppSeam = {
  openProject?: (root: string) => Promise<string | null>;
  closeProject?: (projectId: string) => boolean;
  switchProject?: (projectId: string) => void;
  closeTab?: (tabId: number) => boolean;
  activateTab?: (tabId: number) => boolean;
  listTabs?: () => Promise<unknown> | unknown;
};
let appSeamRef: AppSeam | null = null;
export function registerAppSeam(seam: AppSeam): void {
  appSeamRef = seam;
  // The tab reader rides the same seam (single registration point).
  if (seam.listTabs) tabReaderRef = seam.listTabs;
}

/** Tab reader seam: the tab bar registers a snapshot getter so the bridge
 *  can serve tab.list without owning tab state. Kept for direct installs. */
let tabReaderRef: (() => Promise<unknown> | unknown) | null = null;
export function registerTabReader(reader: () => Promise<unknown> | unknown): void {
  tabReaderRef = reader;
}

/** Dispatch one request. Throws only on unknown action (the catalog and
 *  registry are pinned together, so this is a build-time drift symptom). */
async function dispatch(req: ControlRequestPayload): Promise<ControlResponsePayload> {
  const handler = handlers[req.action];
  if (!handler) {
    return {
      id: req.id,
      ok: false,
      error: `unknown control action: ${req.action}`,
    };
  }
  try {
    const args = (req.args ?? {}) as Record<string, unknown>;
    const data = await handler(args);
    return { id: req.id, ok: true, data: data ?? null };
  } catch (e) {
    return {
      id: req.id,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

let unlisten: UnlistenFn | null = null;

/** Install the bridge (idempotent). Returns the unlisten fn for tests. */
export async function installControlBridge(): Promise<UnlistenFn | null> {
  if (unlisten) return null;
  unlisten = await listen<ControlRequestPayload>("kai-control-request", (event) => {
    const req = event.payload;
    if (!req || typeof req.id !== "string" || typeof req.action !== "string") return;
    void dispatch(req).then((resp) => {
      void invoke("control_respond", { response: resp }).catch(() => {
        // The Rust pending map may have already swept the id (timeout) -
        // that is the contract, not an error.
      });
    });
  });
  return unlisten;
}

/** Test seam: drop the listener + registry state between tests. The
 *  handler registry RESTORES to its module-scope snapshot (handlers are
 *  declared once at import - reset must not permanently delete them). */
const handlersSnapshot: Record<string, Handler> = { ...handlers };
export function __resetControlBridgeForTest(): void {
  unlisten?.();
  unlisten = null;
  for (const k of Object.keys(handlers)) delete handlers[k];
  Object.assign(handlers, handlersSnapshot);
  appSeamRef = null;
  tabReaderRef = null;
}

/** Test seam: expose the handler registry (read-only). */
export function __controlHandlersForTest(): Record<string, Handler> {
  return handlers;
}

/** Test seam: expose/set the app seam for handler behavior tests. */
export function __setAppSeamForTest(seam: AppSeam | null): void {
  appSeamRef = seam;
}
