/**
 * Telegram gate for the control plane (`kai_control`) — 2026-12-19,
 * review-hardened same day.
 *
 * WHY: the desktop's kai_control tool is gated by an APPROVAL CARD. A
 * headless Telegram turn has no card to click — the assistant strips
 * `needsApproval` for allow-listed tools and auto-runs them. If kai_control
 * were auto-run unguarded, "prompt an agent in any session" / "answer any
 * approval card" would be reachable from a chat message with zero consent.
 *
 * BOUNDARY: the owner's "Send to Assistant" binding (`boundProjects`) IS
 * that consent — the same list that already gates /tell and /approve.
 * Reads stay open (they answer "monitor progress" and expose only the
 * owner's own data to the owner's own chat — the Rust owner gate already
 * drops every non-owner Telegram message before JS sees it).
 *
 * RULES (fail-closed on every unknown):
 *   - READ actions: an EXPLICIT allowlist (`CONTROL_READ_ACTIONS`), not
 *     "everything not mutating". A catalog action added tomorrow that
 *     forgets to register here (or in CONTROL_MUTATING_ACTIONS) must be
 *     REFUSED on the headless path, where no approval card can catch it.
 *   - chat.send / chat.stop -> only for a session of a BOUND project.
 *     Bound means: the binding's recorded session id, OR the session's
 *     PROJECT ID (scope:normalizedRoot — the same identity the binding
 *     map is keyed by) is a binding key. The project-id check is
 *     authoritative when resolvable: two WSL distros can carry the SAME
 *     root path ("/home/u/demo" in Ubuntu and in Debian), and root-only
 *     matching would let a binding for one authorize the other. Only when
 *     a session carries no root/env info at all do we fall back to a
 *     normalized-root compare.
 *   - approval.respond -> only for a pending approval in a bound session
 *     (per the same predicate — including a session the desktop switched
 *     to after the binding was stored), and NEVER for the desktop-only
 *     carve-outs (look_at_screen, bash_run) — identical to the /approve
 *     command path. One decision surface for both paths.
 *   - Everything else (project.open/close/activate, session.create/delete/
 *     activate/rename, tab.*, settings.set, group.*, any UNKNOWN action)
 *     -> refused. The phone is for bound-project agent work, not desktop
 *     reconfiguration.
 *
 * ORDERING (review finding): the action is classified BEFORE bindings are
 * loaded, so a refused action (settings.set) reports its own refusal —
 * never the "bind a project first" hint, which would imply binding unlocks
 * it.
 *
 * The tool itself is opt-in: `kai_control` is in TOOL_CATALOG's execute
 * tier (off by default) and group turns never see it (GROUP_ALLOWED_TOOLS
 * does not list it — groupChat.test.ts pins that).
 *
 * The impl fails CLOSED on a gate error: if prefs or the pending-approval
 * scan cannot be read, the call is refused rather than allowed.
 */

import { loadAssistantPrefs } from "./prefs";
import { auditAppend, AUDIT_KINDS } from "@/modules/ai/lib/audit";

export type BoundProjectMap = Record<
  string,
  { root: string; name: string; sessionId: string | null }
>;

export type AssistantControlGate = { ok: true } | { ok: false; reason: string };

/**
 * The ONLY control actions the headless assistant may run without a bound
 * project. Keep in sync with src/modules/control/catalog.ts — anything NOT
 * here and NOT one of the three bound-chat cases below is refused.
 */
const CONTROL_READ_ACTIONS = new Set<string>([
  "project.list",
  "session.list",
  "session.read_transcript",
  "tab.list",
  "settings.get",
  "chat.status",
  "approval.list",
  "group.list",
  "usage.summary",
  "catalog",
]);

/** True only for the explicit read allowlist. Unknown actions are NOT reads. */
export function isReadOnlyControlAction(action: string): boolean {
  return CONTROL_READ_ACTIONS.has(action);
}

/** Case/separator-normalized path compare. IDENTITY compare is the
 *  projectId path; this is only the no-metadata fallback, so the app-wide
 *  case-folded identity rule (workspacePath.ts) applies. */
function normRoot(root: string): string {
  return root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export type PendingApprovalView = {
  id: string;
  sessionId: string;
  desktopOnly: boolean;
};

export type GateInput = {
  action: string;
  args?: Record<string, unknown> | null;
  bound: BoundProjectMap;
  /** Session id -> PROJECT ID (scope:normalizedRoot). Authoritative when
   *  resolvable; distinguishes same-path projects in different WSL distros. */
  sessionProjectId?: (sessionId: string) => string | null;
  /** Session id -> workspace root. Fallback ONLY when no project id can be
   *  resolved for the session (missing root/env metadata). */
  sessionRoot?: (sessionId: string) => string | null;
  /** Pending approvals across bound sessions (telegramApprovals). */
  pending?: PendingApprovalView[];
};

const deny = (reason: string): AssistantControlGate => ({ ok: false, reason });

/** How a control action is treated on the headless path. */
export type ControlActionClass = "read" | "bound-chat" | "refused";

/** Pure classification — runs before any binding lookup. */
export function classifyControlAction(action: string): ControlActionClass {
  if (isReadOnlyControlAction(action)) return "read";
  if (action === "chat.send" || action === "chat.stop" || action === "approval.respond") {
    return "bound-chat";
  }
  return "refused";
}

/** True when the session belongs to a project the owner bound for Telegram. */
export function isBoundSession(
  sessionId: string,
  bound: BoundProjectMap,
  sessionProjectId?: (sessionId: string) => string | null,
  sessionRoot?: (sessionId: string) => string | null,
): boolean {
  if (!sessionId) return false;
  const bindings = Object.values(bound ?? {});
  if (bindings.some((b) => b.sessionId === sessionId)) return true;
  const pid = sessionProjectId?.(sessionId);
  if (pid) {
    // Authoritative identity: same path in a DIFFERENT WSL distro has a
    // different project id and must NOT fall through to the root compare.
    return Object.prototype.hasOwnProperty.call(bound ?? {}, pid);
  }
  const root = sessionRoot?.(sessionId);
  if (!root) return false;
  const norm = normRoot(root);
  return bindings.some((b) => !!b.root && normRoot(b.root) === norm);
}

/** Pure decision — unit-tested without Tauri/stores. */
export function gateAssistantControlAction(input: GateInput): AssistantControlGate {
  const action = input?.action ?? "";
  const cls = classifyControlAction(action);
  if (cls === "read") return { ok: true };
  if (cls === "refused") {
    return deny(
      `${action || "(missing action)"} is not available from Telegram - allowed: read actions and bound-project chat actions (chat.send, chat.stop, approval.respond).`,
    );
  }
  const args = input.args ?? {};
  switch (action) {
    case "chat.send":
    case "chat.stop": {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId : "";
      if (!sessionId) return deny(`${action} needs a sessionId`);
      if (
        !isBoundSession(sessionId, input.bound, input.sessionProjectId, input.sessionRoot)
      ) {
        return deny(
          `${action}: session ${sessionId} is not a bound project's chat. Bind the project from its desktop session menu ("Send to Assistant") first, then use session.list for its session id.`,
        );
      }
      return { ok: true };
    }
    case "approval.respond": {
      const approvalId = typeof args.approvalId === "string" ? args.approvalId : "";
      if (!approvalId) return deny("approval.respond needs an approvalId");
      const pending = input.pending ?? [];
      const target = pending.find((p) => p.id === approvalId);
      if (!target) {
        return deny(
          `no pending approval ${approvalId} in a bound project - /approvals lists them.`,
        );
      }
      if (target.desktopOnly) {
        return deny(
          "that call can only be approved on the desktop (privacy / elevated risk).",
        );
      }
      return { ok: true };
    }
    default:
      // Unreachable (classifyControlAction already split the classes), but
      // kept as a fail-closed belt: never let a new action name slip through.
      return deny(`${action} is not available from Telegram.`);
  }
}

/**
 * Impure gate: resolve bound projects + (for approval.respond) the pending
 * approvals across them, then decide. FAIL CLOSED: any lookup error that
 * leaves the gate unable to verify a bound session refuses the call.
 *
 * Order: classification FIRST (refused actions never touch prefs), then
 * the binding load for the bound-chat class only.
 */
export async function checkAssistantControlAction(
  action: string,
  args: Record<string, unknown> | null | undefined,
): Promise<AssistantControlGate> {
  const name = typeof action === "string" ? action : "";
  if (classifyControlAction(name) === "read") return { ok: true };
  if (classifyControlAction(name) === "refused") {
    return gateAssistantControlAction({ action: name, args, bound: {} });
  }

  let bound: BoundProjectMap;
  try {
    const prefs = await loadAssistantPrefs();
    bound = prefs.boundProjects ?? {};
  } catch {
    return deny("could not read assistant bindings");
  }
  if (Object.keys(bound).length === 0) {
    return deny(
      `no projects are bound for Telegram - bind one from its desktop session menu ("Send to Assistant") before using ${name} from here.`,
    );
  }

  let sessionProjectId: ((id: string) => string | null) | undefined;
  let sessionRoot: ((id: string) => string | null) | undefined;
  try {
    const { useChatStore } = await import("@/modules/ai/store/chatStore");
    const { projectIdFor } = await import("@/modules/workspace/projectRuntime");
    const { LOCAL_WORKSPACE } = await import("@/modules/workspace/env");
    const sessionMeta = (id: string) =>
      useChatStore.getState().sessions.find((x) => x.id === id) as
        | { workspaceRoot?: string | null; workspaceEnv?: { kind: string } | null }
        | undefined;
    sessionProjectId = (id) => {
      const meta = sessionMeta(id);
      if (!meta?.workspaceRoot) return null;
      const env =
        meta.workspaceEnv && meta.workspaceEnv.kind === "wsl"
          ? (meta.workspaceEnv as unknown as { kind: "wsl"; distro: string })
          : LOCAL_WORKSPACE;
      try {
        return projectIdFor(meta.workspaceRoot, env);
      } catch {
        return null;
      }
    };
    sessionRoot = (id) => sessionMeta(id)?.workspaceRoot ?? null;
  } catch {
    // No chat store in this context (tests / settings window): fall back to
    // the binding's recorded session id only.
  }

  let pending: PendingApprovalView[] | undefined;
  if (name === "approval.respond") {
    try {
      const { pendingTelegramApprovals } = await import("./telegramApprovals");
      pending = (await pendingTelegramApprovals()).map((a) => ({
        id: a.id,
        sessionId: a.sessionId,
        desktopOnly: a.desktopOnly,
      }));
    } catch {
      return deny("could not read pending approvals");
    }
  }

  return gateAssistantControlAction({
    action: name,
    args,
    bound,
    sessionProjectId,
    sessionRoot,
    pending,
  });
}

/**
 * Wrap a tool definition (kai_control) so every call runs through the gate
 * BEFORE the tool's own execute. On refusal returns the tool's own failure
 * shape `{ ok: false, error }` and audits the denial.
 */
export function withAssistantControlGate<T extends Record<string, unknown>>(toolDef: T): T {
  const original = (
    toolDef as { execute?: (input: unknown, opts?: unknown) => Promise<unknown> }
  ).execute;
  if (typeof original !== "function") return toolDef;
  const wrapped = { ...toolDef };
  const desc = (toolDef as { description?: unknown }).description;
  if (typeof desc === "string" && !desc.includes("TELEGRAM RULES")) {
    (wrapped as { description?: unknown }).description =
      `${desc}\n\nTELEGRAM RULES (enforced by a gate, not a card): read actions are allowed; chat.send / chat.stop / approval.respond work ONLY for projects the owner has bound for Telegram ("Send to Assistant") - call project.list + session.list first to get a session id. Desktop reconfiguration actions (project.open/close/activate, session.create/delete/rename, tab.*, settings.set, group.*) are refused here; ask the owner to do those at the desk.`;
  }
  (wrapped as { execute?: unknown }).execute = async (input: unknown, opts?: unknown) => {
    const i = (input ?? {}) as { action?: unknown; args?: unknown };
    const action = typeof i.action === "string" ? i.action : "";
    const args =
      i.args && typeof i.args === "object"
        ? (i.args as Record<string, unknown>)
        : null;
    let gate: AssistantControlGate;
    try {
      gate = await checkAssistantControlAction(action, args);
    } catch (e) {
      gate = { ok: false, reason: `control gate failed: ${String(e)}` };
    }
    if (!gate.ok) {
      auditAppend(
        AUDIT_KINDS.assistantExec,
        "telegram-control-denied",
        `${action || "?"}: ${gate.reason}`.slice(0, 200),
        "",
      );
      return { ok: false, error: gate.reason };
    }
    return original(input, opts);
  };
  return wrapped as T;
}
