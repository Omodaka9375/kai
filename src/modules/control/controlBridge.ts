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
 *  - Every handler is READ-ONLY in P0: it may hydrate lazily (sessions.ts
 *    already does), but never mutates store state.
 *  - A handler that throws answers ok:false with the message - the awaiting
 *    agent gets the failure instead of a timeout.
 *  - The bridge NEVER answers requests after app teardown (unlisten runs
 *    on unmount) - expired ids are ignored by the Rust sweeper.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  CONTROL_ACTIONS,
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

/** The registry: action -> handler. Pinned by controlCatalog.test.ts
 *  against CONTROL_ACTIONS so the two lists cannot drift apart. */
const handlers: Record<string, Handler> = {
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
    // Project filter is a representative narrowing for now: the full
    // per-project roster rides sessionPreferences (archivedAt lives there,
    // not on SessionMeta). We surface the project's ACTIVE session id so
    // callers can target session.read_transcript correctly.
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
    // authoritative registry is useTabs per project. The control surface
    // reads the module-scoped snapshot installed by AppShell (installed on
    // mount in controlBridge install hook - see registerTabReader).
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
};

/** Tab reader seam: the tab bar registers a snapshot getter so the bridge
 *  can serve tab.list without owning tab state. Installed once by App. */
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

/** Test seam: drop the listener + registry between tests. */
export function __resetControlBridgeForTest(): void {
  unlisten?.();
  unlisten = null;
  for (const k of Object.keys(handlers)) delete handlers[k];
}

/** Test seam: expose the handler registry (read-only). */
export function __controlHandlersForTest(): Record<string, Handler> {
  return handlers;
}

/** Test seam: catalog coverage pin source. */
export const __KNOWN_ACTIONS = CONTROL_ACTIONS;
