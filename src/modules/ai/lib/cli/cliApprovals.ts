import { isApprovalDenied, noteApprovalDenied } from "@/modules/ai/lib/approvalLatch";
import { DEFAULT_DENY_REASON } from "@/modules/ai/store/approvalResponses";

/**
 * CLI approval coordinator (Phase A4 of the subscription-CLI plan,
 * docs/subscription-oauth.md section 8.3).
 *
 * Claude Code and Codex ask permission through their own protocols
 * (can_use_tool / requestApproval). This module lets a CLI session register a
 * pending approval under a KAI-side id so it renders as a NORMAL approval
 * card and is answered through the SAME `respondToApproval` path as BYOK
 * tool calls — one card model, one deny latch, one auto-approve gate.
 *
 * Flow:
 *   1. The CLI session calls `registerCliApproval({sessionId, label, detail,
 *      respond})` when the CLI asks. `respond(approved, reason)` speaks the
 *      CLI's protocol (Claude control_response / Codex JSON-RPC decision).
 *   2. The session driver adds a `cli-approval` message part
 *      (approval {id}) to the chat so the existing card UI renders it and
 *      `findApprovalOwner` routes clicks back.
 *   3. chatStore.respondToApproval checks this registry FIRST. A CLI
 *      approval never reaches the SDK's addToolApprovalResponse — there is
 *      no SDK run behind it — it is answered via `respond` and the part is
 *      flipped to approval-responded in place.
 *
 * Auto-approve: the driver decides at register time (it owns the session and
 * its trust context — effectiveSessionAutoApprove). `autoApproved` marks the
 * registration so the coordinator answers immediately and no card is shown.
 */

export interface CliApprovalRegistration {
  /** KAI chat session the card belongs to. */
  sessionId: string;
  /**
   * Id the card part carries (from addApprovalPart). When omitted a fresh
   * id is generated and returned — the driver must then use the returned id
   * for the message part it renders.
   */
  approvalId?: string;
  /** Card title, e.g. "Run command" / "Edit file" (from the CLI tool name). */
  label: string;
  /** Human-facing detail: the command line, file path, or reason. */
  detail?: string;
  /** Raw CLI tool name for presentation lookup (Bash/Edit/Write/commandExecution). */
  toolName?: string;
  /**
   * Answer the CLI. MUST be idempotent — the coordinator latches on the KAI
   * side, but the CLI adapters have their own per-request latch too.
   */
  respond: (approved: boolean, reason?: string) => void;
  /** True when the driver already auto-approved (Allow mode) — no card shown. */
  autoApproved?: boolean;
}

interface CliApprovalEntry extends CliApprovalRegistration {
  resolved: boolean;
}

const registry = new Map<string, CliApprovalEntry>();
let nextId = 1;

/** Fresh KAI-side id for a CLI approval (namespace keeps them greppable). */
export function newCliApprovalId(): string {
  return `cli-appr-${Date.now().toString(36)}-${nextId++}`;
}

/** Register a pending CLI approval. Returns its KAI-side approval id. */
export function registerCliApproval(reg: CliApprovalRegistration): string {
  const id = reg.approvalId ?? newCliApprovalId();
  const entry: CliApprovalEntry = { ...reg, resolved: false };
  registry.set(id, entry);
  if (reg.autoApproved) {
    // Answer immediately; the CLI's subscription work continues without a card.
    entry.resolved = true;
    try {
      reg.respond(true);
    } finally {
      registry.delete(id);
    }
  }
  return id;
}

/** True when `approvalId` belongs to a live (unanswered) CLI approval. */
export function isCliApproval(approvalId: string): boolean {
  const entry = registry.get(approvalId);
  return !!entry && !entry.resolved;
}

export function getCliApproval(
  approvalId: string,
): Readonly<CliApprovalEntry> | null {
  return registry.get(approvalId) ?? null;
}

/** Answer a CLI approval: deny-latch + protocol respond + local resolve. */
export function resolveCliApproval(
  approvalId: string,
  approved: boolean,
  reason?: string,
): boolean {
  const entry = registry.get(approvalId);
  if (!entry || entry.resolved) return false;
  // Same monotonic latch as SDK cards: a denied id can never be re-permitted.
  if (!approved) noteApprovalDenied(approvalId);
  else if (isApprovalDenied(approvalId)) return false;
  entry.resolved = true;
  registry.delete(approvalId);
  try {
    entry.respond(approved, !approved ? (reason ?? DEFAULT_DENY_REASON) : reason);
  } catch {
    // The CLI session may have died between card render and click. Nothing to
    // answer anymore; the exit handler resolves the card via cancelPending.
  }
  return true;
}

/** Deny every live approval for a session (Stop button / CLI process exit). */
export function cancelPendingCliApprovals(sessionId: string, reason?: string): void {
  for (const [id, entry] of registry) {
    if (entry.sessionId !== sessionId) continue;
    if (!entry.resolved) {
      noteApprovalDenied(id);
      try {
        entry.respond(false, reason ?? "The run was stopped before this approval was answered.");
      } catch {
        // Process already gone.
      }
    }
    registry.delete(id);
  }
}

/** Test hook: wipe the registry and latch. */
export function __resetCliApprovalsForTests(): void {
  registry.clear();
}
