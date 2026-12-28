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
  CONTROL_ACTIONS,
  CONTROL_AGENT_POWER_ACTIONS,
  CONTROL_MUTATING_ACTIONS,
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
  // ── META ─────────────────────────────────────────────────────────────────
  // The live action catalog. control_capabilities (Rust) proxies this; it
  // MUST exist or the command is dead (2026-12-16 review MUST).
  catalog: () => ({
    actions: CONTROL_ACTIONS,
    mutating: CONTROL_MUTATING_ACTIONS,
    agentPower: CONTROL_AGENT_POWER_ACTIONS,
  }),

  // ── READ (P0) ──────────────────────────────────────────────────────
  "app.version": async () => {
    const { getVersion } = await import("@tauri-apps/api/app");
    const { IS_MAC, IS_LINUX, IS_WINDOWS } = await import("@/lib/platform");
    return { version: await getVersion(), platform: IS_MAC ? "macos" : IS_LINUX ? "linux" : IS_WINDOWS ? "windows" : "unknown" };
  },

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

  // ── CHAT DRIVE (P2): the agent's power over other agent runs. The
  // card name + target session ride the tool call; every run started
  // through chat.send is a NORMAL agent run with its own approval gates.
  "chat.send": async (args) => {
    const sessionId = String(args.sessionId ?? "");
    const text = String(args.text ?? "");
    if (!sessionId) throw new Error("sessionId is required");
    if (!text.trim()) throw new Error("text is required (empty message)");
    if (text.length > 200_000) throw new Error("text too long (max 200k chars)");
    const store = await chatStore();
    if (!store.sessions.some((s) => s.id === sessionId)) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    // injectMessage's contract: idle -> wake the run; busy -> the text
    // lands in history as a ride-along and the model sees it next turn.
    // We do NOT hijack busy runs - same passive contract as watch fires.
    // Busy state is read BEFORE the injection via the session-meta getter.
    const { getSessionAgentMeta } = await import("@/modules/ai/store/chatStore");
    const meta = getSessionAgentMeta(sessionId);
    const wasBusy =
      meta.status === "streaming" ||
      meta.status === "thinking" ||
      meta.status === "awaiting-approval";
    await store.injectMessage(sessionId, text);
    return { sessionId, delivered: true, wasBusy };
  },

  "chat.stop": async (args) => {
    const sessionId = String(args.sessionId ?? "");
    if (!sessionId) throw new Error("sessionId is required");
    const mod = await import("@/modules/ai/store/chatStore");
    if (!mod.useChatStore.getState().sessions.some((s) => s.id === sessionId)) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    // stopSession is the Stop button's exact path (shells, media tasks,
    // abort controller, interrupted-tool settle). Stopping an IDLE session
    // is a safe no-op there by construction.
    mod.stopSession(sessionId);
    return { sessionId, stopped: true };
  },

  "chat.status": async (args) => {
    const sessionId = args.sessionId ? String(args.sessionId) : null;
    const { getSessionAgentMeta } = await import("@/modules/ai/store/chatStore");
    if (sessionId) {
      const meta = getSessionAgentMeta(sessionId);
      return { sessionId, status: meta.status, step: meta.step ?? null };
    }
    const store = await chatStore();
    const statuses: Record<string, { status: string; step: string | null }> = {};
    for (const s of store.sessions) {
      const meta = getSessionAgentMeta(s.id);
      statuses[s.id] = { status: meta.status, step: meta.step ?? null };
    }
    return { statuses, activeSessionId: store.activeSessionId };
  },

  "approval.list": async (args) => {
    const sessionId = args.sessionId ? String(args.sessionId) : null;
    const { ensureChatHydrated, useChatStore } = await import(
      "@/modules/ai/store/chatStore"
    );
    const { hasPendingApprovals } = await import(
      "@/modules/ai/store/approvalResponses"
    );
    const store = useChatStore.getState();
    const targets = sessionId
      ? store.sessions.filter((s) => s.id === sessionId)
      : store.sessions;
    const pending: Array<{
      sessionId: string;
      approvalId: string;
      toolName: string;
      summary: string;
    }> = [];
    for (const s of targets) {
      const chat = await ensureChatHydrated(s.id);
      if (!hasPendingApprovals(chat)) continue;
      // Pending approval parts carry state "approval-requested" + an
      // approval.id (the SDK's shape - the same keys applyApprovalResponse
      // matches on). toolName may live as toolName or via the dynamic-tool
      // type name ("tool-<name>").
      for (const m of chat.messages) {
        if (m.role !== "assistant") continue;
        for (const p of m.parts ?? []) {
          const part = p as {
            type?: string;
            state?: string;
            approval?: { id?: string };
            toolName?: string;
            input?: unknown;
          };
          if (part.state !== "approval-requested") continue;
          const id = part.approval?.id ?? "";
          if (!id) continue;
          const toolName =
            part.toolName ??
            (part.type?.startsWith("tool-") ? part.type.slice(5) : "unknown");
          pending.push({
            sessionId: s.id,
            approvalId: id,
            toolName,
            summary: summarizeInput(part.input),
          });
        }
      }
    }
    return { pending };
  },

  "approval.respond": async (args) => {
    const approvalId = String(args.approvalId ?? "");
    const approved = args.approved === true;
    const reason = args.reason ? String(args.reason) : undefined;
    if (!approvalId) throw new Error("approvalId is required");
    // HUMAN DELEGATION, not self-approval: this answers a card that is
    // pending for a USER-owned session. The agent's OWN approvals keep
    // flowing through its own bridge - the approvalResponders map routes
    // by owning session, and a control-plane respond is indistinguishable
    // from a user click on that session's card. The kai_control card the
    // USER approved is the delegation.
    const store = await chatStore();
    const responder = store.respondToApproval;
    responder(approvalId, approved, reason);
    return { approvalId, approved };
  },

  "usage.summary": async (args) => {
    // READ: cost/token spend from the append-only usage ledger (same source
    // the Cost Tracker UI reads). Optional sinceDays window (1-365; default
    // 7). Local-endpoint and subscription-CLI rules are the ledger's own
    // (aggregateUsage): plan rows count tokens, never dollars.
    const rawDays = Number(args.sinceDays ?? 7);
    const sinceDays = Number.isFinite(rawDays)
      ? Math.max(1, Math.min(Math.round(rawDays), 365))
      : 7;
    const { readUsageLedger, aggregateUsage } = await import(
      "@/modules/ai/lib/usageLedger"
    );
    const rows = await readUsageLedger(60_000);
    // The read is NEWEST-FIRST capped (Rust usage_ledger_read stops at the
    // limit), so a window that reaches past the cap silently under-reports.
    // Say so instead: if the OLDEST row we got is still inside the window,
    // older rows exist that we could not see.
    const cutoff = Date.now() - sinceDays * 86_400_000;
    const oldestTs = rows.length > 0 ? (rows[rows.length - 1].ts ?? 0) : Infinity;
    const truncated = rows.length >= 60_000 && oldestTs >= cutoff;
    const scoped = rows.filter((r) => (r.ts ?? 0) >= cutoff);
    const report = aggregateUsage(scoped);
    return {
      sinceDays,
      truncated,
      requests: report.totals.requests,
      spentUsd: report.totals.spentUsd,
      savedUsd: report.totals.savedUsd,
      unpricedRequests: report.totals.unpricedRequests,
      perModel: report.perModel.slice(0, 12).map((m) => ({
        modelId: m.modelId,
        provider: m.provider,
        requests: m.requests,
        spentUsd: m.spentUsd,
        tokens: m.tokens,
      })),
    };
  },

  "group.list": async () => {
    const { getGroups } = await import("@/modules/ai/store/groupChatStore");
    return {
      groups: getGroups().map((g) => ({
        id: g.id,
        name: g.name,
        ended: g.endedAt !== null,
        swarm: Boolean(g.swarm),
        participants: g.participants.map((p) => ({
          projectId: p.projectId,
          name: p.name,
        })),
        messageCount: g.messages.length,
      })),
    };
  },

  "group.send": async (args) => {
    const groupId = String(args.groupId ?? "");
    const text = String(args.text ?? "");
    const targetProjectId = args.targetProjectId
      ? String(args.targetProjectId)
      : undefined;
    if (!groupId) throw new Error("groupId is required");
    if (!text.trim()) throw new Error("text is required");
    // Same cap as chat.send (review NIT): group texts fan out to every
    // member's run AND the transcript - a runaway caller must not balloon
    // either.
    if (text.length > 200_000) throw new Error("text too long (max 200k chars)");
    const { sendGroupMessage, getGroup } = await import(
      "@/modules/ai/store/groupChatStore"
    );
    if (!getGroup(groupId)) throw new Error(`unknown group: ${groupId}`);
    const routed = await sendGroupMessage(groupId, text, targetProjectId);
    return { groupId, routed };
  },

  "group.end": async (args) => {
    const groupId = String(args.groupId ?? "");
    if (!groupId) throw new Error("groupId is required");
    const { endGroupChat, getGroup } = await import(
      "@/modules/ai/store/groupChatStore"
    );
    if (!getGroup(groupId)) throw new Error(`unknown group: ${groupId}`);
    await endGroupChat(groupId);
    return { groupId, ended: true };
  },
};

/** Approval summary helper: one human line from a tool-call input. */
function summarizeInput(input: unknown): string {
  try {
    const i = (input ?? {}) as Record<string, unknown>;
    if (typeof i.command === "string") return i.command.slice(0, 120);
    if (typeof i.path === "string") return i.path.slice(0, 120);
    if (typeof i.prompt === "string") return i.prompt.slice(0, 120);
    return JSON.stringify(i).slice(0, 120);
  } catch {
    return "";
  }
}

/** App-level seam: project open/close/switch + tab close/activate live in
 *  component state (not a store), so the owners register closures here.
 *  MERGE semantics (2026-12-16 review MUST): AppShell registers the project
 *  family ONCE ([] deps) and every ProjectWorkspace registers the tab
 *  family on its own lifecycle - a wholesale overwrite would kill one
 *  family whenever the other re-registers (React runs child effects first,
 *  so the tab seam would clobber the project seam at boot and vice versa
 *  on every tab change). */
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
  appSeamRef = { ...(appSeamRef ?? {}), ...seam };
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
  installEventFanout();
  void startControlSocket().catch(() => {
    // Socket is optional (a CLI client convenience); its absence must
    // never break the webview bridge.
  });
  return unlisten;
}

// ── P3a: event fanout (store transitions → Rust subscribers) ─────────────

/** Fire-and-forget one event into the Rust fanout. Never throws: a failed
 *  emit (no subscribers, transport wedge) is invisible here by design. */
export function controlEventEmit(kind: string, payload: unknown): void {
  void invoke("control_emit_event", { kind, payload }).catch(() => {});
}

/** Wire the store transitions the P3 event surface exposes. Idempotent
 *  (guarded by the same unlisten ref family as install itself). Fires:
 *  - agent.status: any session's run status change (thinking/streaming/
 *    idle/error/awaiting-approval) - the "observe without polling" core.
 *  - approval.pending: a card parks / unparks in any session.
 *  - group.message: any message appended to any group transcript. */
let fanoutInstalled = false;
function installEventFanout(): void {
  if (fanoutInstalled) return;
  fanoutInstalled = true;
  void (async () => {
    try {
      const { subscribeSessionAgentMeta, useChatStore } = await import(
        "@/modules/ai/store/chatStore"
      );
      const prev = new Map<string, { status: string; approvals: boolean }>();
      subscribeSessionAgentMeta(() => {
        try {
          const store = useChatStore.getState();
          for (const s of store.sessions) {
            const meta = agentMetaOf(s.id);
            if (!meta) continue;
            const approvals = meta.status === "awaiting-approval";
            const before = prev.get(s.id);
            prev.set(s.id, { status: meta.status, approvals });
            if (!before || before.status !== meta.status) {
              controlEventEmit("agent.status", {
                sessionId: s.id,
                status: meta.status,
                step: meta.step ?? null,
              });
            }
            if (before && before.approvals !== approvals) {
              controlEventEmit("approval.pending", {
                sessionId: s.id,
                pending: approvals,
              });
            }
          }
        } catch {
          // Fanout must never break the store subscription chain.
        }
      });
      const { subscribeGroupChats, getGroups } = await import(
        "@/modules/ai/store/groupChatStore"
      );
      const groupCounts = new Map<string, number>();
      subscribeGroupChats(() => {
        try {
          const live = getGroups();
          // PRUNE (2026-12-16 review NIT): ended groups are GC'd from the
          // store; leaving their counters here leaked one entry per group
          // ever seen, per process.
          const liveIds = new Set(live.map((g) => g.id));
          for (const id of groupCounts.keys()) {
            if (!liveIds.has(id)) groupCounts.delete(id);
          }
          for (const g of live) {
            const before = groupCounts.get(g.id) ?? -1;
            if (g.messages.length > before) {
              groupCounts.set(g.id, g.messages.length);
              const last = g.messages[g.messages.length - 1];
              if (last) {
                controlEventEmit("group.message", {
                  groupId: g.id,
                  from: last.from,
                  text: (last.text ?? "").slice(0, 2000),
                });
              }
            }
          }
        } catch {
          // Same never-break contract.
        }
      });
    } catch {
      // Store modules unavailable (settings window): fanout stays off.
    }
  })();
}

/** Session meta getter bound late (chatStore import is lazy). */
let metaGetter: ((id: string) => { status: string; step?: string | null } | null) | null = null;
function agentMetaOf(sessionId: string): { status: string; step?: string | null } | null {
  return metaGetter ? metaGetter(sessionId) : null;
}

// Bind the meta getter inside the fanout async block (chatStore import):
// done via a wrapper so the sync loop above stays allocation-free.
void (async () => {
  try {
    const { getSessionAgentMeta } = await import("@/modules/ai/store/chatStore");
    metaGetter = (id) => {
      const m = getSessionAgentMeta(id);
      return { status: m.status, step: m.step ?? null };
    };
  } catch {
    // Fanout reads nothing when chatStore is unavailable.
  }
})();

// ── P3b: external control socket boot ────────────────────────────────────
async function startControlSocket(): Promise<void> {
  await invoke("control_socket_start");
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
