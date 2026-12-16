/**
 * KAI Control Plane catalog - the typed action set the webview bridge
 * dispatches. The agent-facing tool (tools/control.ts) sends these through
 * the Rust round-trip (control.rs), the bridge (controlBridge.ts) resolves
 * them against the live stores.
 *
 * This file is the SINGLE source of truth: Rust carries no per-action
 * knowledge (only transport + audit), so TS here defines what exists and
 * controlCatalog.test.ts pins the bridge's registry against it.
 */

export type ControlAction =
  // ── project surface ──────────────────────────────────────────────
  | { action: "project.list" }
  // ── session surface (chat conversations) ─────────────────────────
  | { action: "session.list"; projectId?: string }
  | { action: "session.read_transcript"; sessionId: string; limit?: number }
  // ── tab surface (terminal/editor/preview tabs of the ACTIVE project) ──
  | { action: "tab.list" }
  // ── settings (cosmetic + behavioral; secrets are NEVER reachable) ──
  | { action: "settings.get" };

export type ControlActionInput =
  | { action: "project.list"; args?: undefined }
  | { action: "session.list"; args?: { projectId?: string } }
  | {
      action: "session.read_transcript";
      args: { sessionId: string; limit?: number };
    }
  | { action: "tab.list"; args?: undefined }
  | { action: "settings.get"; args?: undefined };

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
  "session.list",
  "session.read_transcript",
  "tab.list",
  "settings.get",
] as const;
