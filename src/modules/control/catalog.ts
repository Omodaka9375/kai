/**
 * KAI Control Plane catalog - the typed action set the webview bridge
 * dispatches. The agent-facing tool (tools/control.ts) sends these through
 * the Rust round-trip (control.rs), the bridge (controlBridge.ts) resolves
 * them against the live stores.
 *
 * This file is the SINGLE source of truth: Rust carries no per-action
 * knowledge (only transport + audit), so TS here defines what exists and
 * controlCatalog.test.ts pins the bridge's registry against it.
 *
 * READ-ONLY (P0): *list / *get / *read_*.
 * MUTATING (P1): everything else. The agent tool flips to needsApproval:
 * true when the caller's session is not the user's own keyboard; the
 * STANDING_AUTHORITY review governs any further Always-Allow surface.
 */

export type ControlAction =
  // ── project surface ──────────────────────────────────────────────
  | { action: "project.list" }
  | { action: "project.open"; root: string }
  | { action: "project.close"; projectId: string }
  | { action: "project.activate"; projectId: string }
  // ── session surface (chat conversations) ─────────────────────────
  | { action: "session.list"; projectId?: string }
  | { action: "session.create" }
  | { action: "session.activate"; sessionId: string }
  | { action: "session.delete"; sessionId: string }
  | { action: "session.rename"; sessionId: string; title: string }
  | { action: "session.read_transcript"; sessionId: string; limit?: number }
  // ── tab surface (terminal/editor/preview tabs of the ACTIVE project) ──
  | { action: "tab.list" }
  | { action: "tab.close"; tabId: number }
  | { action: "tab.activate"; tabId: number }
  // ── settings (cosmetic + behavioral; secrets are NEVER reachable) ──
  | { action: "settings.get" }
  | {
      action: "settings.set";
      key:
        | "theme"
        | "uiThemeId"
        | "editorTheme"
        | "vimMode"
        | "editorWordWrap"
        | "showHidden"
        | "terminalFontSize"
        | "terminalScrollback"
        | "zoomLevel";
      value: string | number | boolean;
    }
  // ── chat surface (P2: drive agent runs) ────────────────────────────
  | { action: "chat.send"; sessionId: string; text: string }
  | { action: "chat.stop"; sessionId: string }
  | { action: "chat.status"; sessionId?: string }
  | { action: "approval.list"; sessionId?: string }
  | { action: "approval.respond"; approvalId: string; approved: boolean; reason?: string }
  // ── group surface (P2) ────────────────────────────────────────────
  | { action: "group.list" }
  | { action: "group.send"; groupId: string; text: string; targetProjectId?: string }
  | { action: "group.end"; groupId: string }
  // ── usage surface (READ, 2026-12-19) ──────────────────────────────
  | { action: "usage.summary"; sinceDays?: number };

export type ControlActionInput =
  | { action: "project.list"; args?: undefined }
  | { action: "project.open"; args: { root: string } }
  | { action: "project.close"; args: { projectId: string } }
  | { action: "project.activate"; args: { projectId: string } }
  | { action: "session.list"; args?: { projectId?: string } }
  | { action: "session.create"; args?: undefined }
  | { action: "session.activate"; args: { sessionId: string } }
  | { action: "session.delete"; args: { sessionId: string } }
  | { action: "session.rename"; args: { sessionId: string; title: string } }
  | {
      action: "session.read_transcript";
      args: { sessionId: string; limit?: number };
    }
  | { action: "tab.list"; args?: undefined }
  | { action: "tab.close"; args: { tabId: number } }
  | { action: "tab.activate"; args: { tabId: number } }
  | { action: "settings.get"; args?: undefined }
  | { action: "settings.set"; args: { key: string; value: string | number | boolean } }
  | { action: "chat.send"; args: { sessionId: string; text: string } }
  | { action: "chat.stop"; args: { sessionId: string } }
  | { action: "chat.status"; args?: { sessionId?: string } }
  | { action: "approval.list"; args?: { sessionId?: string } }
  | {
      action: "approval.respond";
      args: { approvalId: string; approved: boolean; reason?: string };
    }
  | { action: "group.list"; args?: undefined }
  | { action: "group.send"; args: { groupId: string; text: string; targetProjectId?: string } }
  | { action: "group.end"; args: { groupId: string } }
  | { action: "usage.summary"; args?: { sinceDays?: number } };

/** Wire shape the bridge receives (event payload). */
export type ControlRequestPayload = {
  id: string;
  action: string;
  args: unknown;
  deadlineMs: number;
};

export type ControlResponsePayload = {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
};

/** Every action name in the catalog - the bridge registry must cover
 *  exactly this set (pinned by controlCatalog.test.ts). */
export const CONTROL_ACTIONS: readonly string[] = [
  "project.list",
  "project.open",
  "project.close",
  "project.activate",
  "session.list",
  "session.create",
  "session.activate",
  "session.delete",
  "session.rename",
  "session.read_transcript",
  "tab.list",
  "tab.close",
  "tab.activate",
  "settings.get",
  "settings.set",
  "chat.send",
  "chat.stop",
  "chat.status",
  "approval.list",
  "approval.respond",
  "group.list",
  "group.send",
  "group.end",
  "usage.summary",
  "app.version",
  "catalog",
] as const;

/** Actions that mutate app state or drive agent runs. The agent tool gates
 *  these behind the approval card; reads stay auto-execute. */
export const CONTROL_MUTATING_ACTIONS: readonly string[] = [
  "project.open",
  "project.close",
  "project.activate",
  "session.create",
  "session.activate",
  "session.delete",
  "session.rename",
  "tab.close",
  "tab.activate",
  "settings.set",
  "chat.send",
  "chat.stop",
  "approval.respond",
  "group.send",
  "group.end",
] as const;

/** HIGHEST-CAUTION actions: these let an agent influence OTHER agent runs
 *  (spawn runs in any session via chat.send, or answer approval cards via
 *  approval.respond - which is the permission boundary itself). These are
 *  never eligible for standing-authority Always-Allow and the tool-level
 *  card must name the target session + action explicitly. */
export const CONTROL_AGENT_POWER_ACTIONS: readonly string[] = [
  "chat.send",
  "approval.respond",
] as const;
