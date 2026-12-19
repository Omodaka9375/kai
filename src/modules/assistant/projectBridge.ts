/**
 * Project monitoring bridge ("send project to assistant") - Telegram as a
 * remote-control surface for projects you own on the desktop.
 *
 * TWO SEPARATE CONCERNS, deliberately kept apart:
 *
 *  1. The assistant's OWN toolset stays fenced to ~/.kai/assistant
 *     (makeAssistantToolContext in index.ts). Nothing here widens it - no
 *     project file ever reaches the assistant persona.
 *
 *  2. This module routes the OWNER'S messages into a PROJECT's agent
 *     session via chatStore.injectMessage - the same primitive watches and
 *     cross-project groups use. The project agent keeps its own sandbox,
 *     approvals, and model config exactly as if the user typed at the desk.
 *     Telegram is a transport, not a capability.
 *
 * SECURITY:
 *  - The Rust owner gate runs first (non-owner chats are dropped before any
 *    JS handler sees the event) - /tell inherits it. Only the bound owner
 *    can reach projects.
 *  - Every routed message + every mirrored reply is audited
 *    (auditAppend, kind "assistant.exec") so a transcript exists of what a
 *    Telegram-originated prompt drove.
 *  - Reply mirroring uses the group-chat causality contract: a reply is
 *    mirrored only when it was PROVOKED by a /tell delivery (delivery
 *    boundary snapshot + one-shot provision), never background chatter.
 *
 * BUSY SEMANTICS: an idle session wakes through injectMessage. A busy run
 * uses the composer's steering queue, which stops the current run and starts
 * the Telegram prompt as the next request instead of silently parking it in
 * history. Mirror provisions apply only to that next reply.
 */

import { getTelegramToken, loadAssistantPrefs, mutateAssistantPrefs, telegramNative } from "./prefs";
import { auditAppend, AUDIT_KINDS } from "@/modules/ai/lib/audit";
import {
  ensureChatHydrated,
  getSessionAgentMeta,
  getSessionSteeringMessage,
  isProjectOpen,
  resolveBackgroundProjectSession,
  setSessionSteeringMessage,
  subscribeSessionAgentMeta,
  useChatStore,
} from "@/modules/ai/store/chatStore";
import { projectIdFor } from "@/modules/workspace/projectRuntime";
import { LOCAL_WORKSPACE } from "@/modules/workspace/env";

// ── Bindings ────────────────────────────────────────────────────────────

export type BoundProject = { root: string; name: string; sessionId: string | null };

export async function listBoundProjects(): Promise<Record<string, BoundProject>> {
  const prefs = await loadAssistantPrefs();
  return prefs.boundProjects;
}

/**
 * EVERY session id that counts as "a bound project's chat", per the same
 * predicate the Telegram control gate uses (controlGate.isBoundSession):
 *  - the session id recorded in the binding, and
 *  - any session whose PROJECT ID (scope:normalizedRoot) is a binding key.
 *
 * Why beyond the recorded id: the desktop may have switched sessions or
 * opened more sessions of the bound project after "Send to Assistant" was
 * clicked; those sessions' approvals would otherwise be invisible to
 * /approvals and answerable by neither path. Why the project-ID match: two
 * WSL distros can carry the same root path — root-only matching would leak
 * one distro's project into another's binding.
 */
export function boundSessionIds(bound: Record<string, BoundProject>): Set<string> {
  const out = new Set<string>();
  // Tolerate a partial store (test mocks surface before the store import):
  // the recorded session ids alone are still a correct SUBSET answer, and
  // pendingTelegramApprovals treats "session missing from the set" as
  // "not listed" — never as "listed for the wrong project".
  const state =
    (useChatStore as unknown as { getState?: () => { sessions: unknown[] } }).getState?.() ??
    ({ sessions: [] } as { sessions: unknown[] });
  for (const [projectId, b] of Object.entries(bound)) {
    if (b.sessionId) out.add(b.sessionId);
    for (const s of state.sessions as Array<{
      id: string;
      workspaceRoot?: string | null;
      workspaceEnv?: { kind: string } | null;
    }>) {
      if (!s.workspaceRoot) continue;
      let pid: string;
      try {
        const env =
          s.workspaceEnv && s.workspaceEnv.kind === "wsl"
            ? (s.workspaceEnv as unknown as { kind: "wsl"; distro: string })
            : LOCAL_WORKSPACE;
        pid = projectIdFor(s.workspaceRoot, env);
      } catch {
        continue;
      }
      if (pid === projectId) out.add(s.id);
    }
  }
  return out;
}

export async function bindProjectForTelegram(projectId: string): Promise<boolean> {
  // ChatStore is the source of truth for what a project IS; the assistant
  // module must not import it statically (settings-window weight), so the
  // DESKTOP caller passes identity in. This variant is for tests/internal.
  const root = useChatStore.getState().live.getWorkspaceRoot();
  if (!root) return false;
  const name = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
  const sessionId = useChatStore.getState().activeSessionId;
  await mutateAssistantPrefs((prefs) => ({
    ...prefs,
    boundProjects: { ...prefs.boundProjects, [projectId]: { root, name, sessionId } },
  }));
  auditAppend(AUDIT_KINDS.sandboxChange, "telegram-bind", `bound ${name} (${projectId})`, root);
  return true;
}

/** Desktop-side bind with explicit identity (avoids a chatStore import in
 *  the UI layer): call from the session menu of the ACTIVE project. */
export async function bindProjectForTelegramWith(
  projectId: string,
  root: string,
  name: string,
  sessionId: string | null,
): Promise<void> {
  await mutateAssistantPrefs((prefs) => ({
    ...prefs,
    boundProjects: { ...prefs.boundProjects, [projectId]: { root, name, sessionId } },
  }));
  auditAppend(AUDIT_KINDS.sandboxChange, "telegram-bind", `bound ${name} (${projectId})`, root);
}

export async function unbindProjectFromTelegram(projectId: string): Promise<void> {
  const removed = (await loadAssistantPrefs()).boundProjects[projectId];
  if (!removed) return;
  if (removed.sessionId) {
    clearMirrorProvision(removed.sessionId);
    monitorPrevStatus.delete(removed.sessionId);
    monitorLastReplyId.delete(removed.sessionId);
  }
  await mutateAssistantPrefs((prefs) => {
    const { [projectId]: _, ...rest } = prefs.boundProjects;
    return { ...prefs, boundProjects: rest };
  });
  auditAppend(AUDIT_KINDS.sandboxChange, "telegram-unbind", `unbound ${projectId}`, "");
}

export function isProjectBound(projectId: string, prefs: { boundProjects: Record<string, BoundProject> }): boolean {
  return Object.prototype.hasOwnProperty.call(prefs.boundProjects, projectId);
}

/** Watch phone notifications are project-scoped, not a global bot route.
 *  Re-check on BOTH watch creation and firing so unbinding takes effect
 *  even while a command is running. No project identity means no phone
 *  notification: a watch must never fall back to the owner's private chat. */
export async function watchTelegramProjectAllowed(projectId: string | null): Promise<boolean> {
  if (!projectId) return false;
  return isProjectBound(projectId, await loadAssistantPrefs());
}

export async function watchTelegramPing(text: string, projectId: string | null): Promise<void> {
  if (!(await watchTelegramProjectAllowed(projectId))) return;
  // Import lazily: this module already imports chatStore, which imports the
  // watch tool. Avoid another static store <-> assistant cycle on this path.
  const { telegramPing } = await import("./index");
  await telegramPing(text);
}

// ── Session resolution (group-store pattern) ─────────────────────────────

/** Resolve the session a /tell should land in: the project's CURRENT active
 *  session. Binding a project does not fork a second, frozen conversation
 *  when the user later switches sessions on the desktop. */
async function resolveBoundSession(
  projectId: string,
  binding: BoundProject,
): Promise<string | null> {
  if (!isProjectOpen(projectId)) return null;
  const candidate = await resolveBackgroundProjectSession(projectId);
  if (!candidate) return null;
  const state = useChatStore.getState();
  if (!state.sessions.some((s) => s.id === candidate)) return null;
  if (binding.sessionId !== candidate) {
    await mutateAssistantPrefs((prefs) => {
      // A concurrent unbind wins: never resurrect a removed project just to
      // update the session it used to point at.
      if (!prefs.boundProjects[projectId]) return prefs;
      return {
        ...prefs,
        boundProjects: {
          ...prefs.boundProjects,
          [projectId]: { ...binding, sessionId: candidate },
        },
      };
    });
  }
  return candidate;
}

// ── /projects status listing ────────────────────────────────────────────

export async function formatProjectsStatus(): Promise<string> {
  const bound = await listBoundProjects();
  const entries = Object.entries(bound);
  if (entries.length === 0) {
    return [
      "No projects monitored.",
      "Bind one from its session menu on the desktop (Send to Assistant).",
    ].join("\n");
  }
  const lines = [];
  for (const [id, b] of entries) {
    let status = "idle";
    let step = "";
    const sid = await resolveBoundSession(id, b);
    if (sid) {
      const meta = getSessionAgentMeta(sid);
      status =
        meta.status === "streaming" || meta.status === "thinking"
          ? "working"
          : meta.status === "awaiting-approval"
            ? "needs approval (desktop)"
            : meta.status === "error"
              ? "error"
              : "idle";
      step = meta.step ? ` - ${meta.step}` : "";
    }
    lines.push(`- ${b.name} (${id}): ${status}${step}`);
  }
  return [
    `Monitored projects (${entries.length}):`,
    ...lines,
    "",
    "/tell <name|id> <message> - prompt a project's agent from here.",
  ].join("\n");
}

// ── /tell routing + reply mirroring ──────────────────────────────────────

/** One Telegram prompt -> its next assistant reply. A second /tell replaces
 *  the pending provision; no unrelated desktop reply is eligible. */
type MirrorProvision = {
  chatId: number;
  /** Actual Telegram user message text, used to locate the prompt after
   *  composer steering creates its message. */
  promptText: string;
};
const mirrorProvisions = new Map<string, MirrorProvision>();

/** Find a bound project by user text (case-insensitive name or exact id). */
async function findBoundProject(
  text: string,
): Promise<{ id: string; binding: BoundProject } | null> {
  const bound = await listBoundProjects();
  const needle = text.trim().toLowerCase();
  for (const [id, binding] of Object.entries(bound)) {
    if (id.toLowerCase() === needle || binding.name.toLowerCase() === needle) {
      return { id, binding };
    }
  }
  // Prefix match as a convenience ("kai" matches "KAI-terminal").
  for (const [id, binding] of Object.entries(bound)) {
    if (binding.name.toLowerCase().startsWith(needle)) {
      return { id, binding };
    }
  }
  return null;
}

/** All bound projects, for routing plain text (the "current" one is the
 *  single- binding convenience: with exactly one project bound, plain text
 *  routes to it; /tell names the target when several are bound). */
export async function soleBoundProject(): Promise<{ id: string; binding: BoundProject } | null> {
  const bound = await listBoundProjects();
  const entries = Object.entries(bound);
  return entries.length === 1 ? { id: entries[0]![0], binding: entries[0]![1] } : null;
}

/** Route an owner message into a bound project's agent session.
 *  `allowSoleFallback` = true when the routing is implicit (plain text /
 *  voice to the single bound project); an EXPLICIT /tell target that
 *  doesn't match should error, not silently hit the only binding.
 *  Returns a human-readable outcome for the Telegram reply. */
export async function tellProject(
  targetText: string,
  message: string,
  chatId: number,
  allowSoleFallback = false,
): Promise<string> {
  const token = await getTelegramToken();
  if (!token) return "assistant bridge not running";
  const found = (await findBoundProject(targetText)) ??
    (allowSoleFallback ? await soleBoundProject() : null);
  if (!found) {
    return `No monitored project matches "${targetText}". /projects lists them.`;
  }
  const { id, binding } = found;
  const sessionId = await resolveBoundSession(id, binding);
  if (!sessionId) {
    return `${binding.name} has no chat session to prompt - open its AI panel on the desktop first.`;
  }
  await ensureChatHydrated(sessionId);
  // CAUSALITY: only an assistant message AFTER this exact Telegram prompt
  // is eligible for mirroring (never an older interrupted/background run).
  const text = `[via Telegram] ${message}`;
  mirrorProvisions.set(sessionId, { chatId, promptText: text });

  const state = useChatStore.getState();
  const meta = getSessionAgentMeta(sessionId);
  const busy =
    meta.status === "streaming" ||
    meta.status === "thinking" ||
    meta.status === "awaiting-approval";
  try {
    if (busy) {
      const pending = getSessionSteeringMessage(sessionId) ?? [];
      setSessionSteeringMessage(sessionId, [...pending, { type: "text", text }]);
    } else {
      await state.injectMessage(sessionId, text, () =>
        useChatStore.getState().sessions.some((s) => s.id === sessionId),
      );
    }
  } catch (e) {
    clearMirrorProvision(sessionId);
    throw e;
  }
  auditAppend(
    AUDIT_KINDS.assistantExec,
    "telegram-tell",
    `${binding.name} <- "${message.slice(0, 120)}"`,
    binding.root,
  );
  return busy
    ? `Sent to ${binding.name} (agent busy - your message will steer the run).`
    : `Sent to ${binding.name} - reply follows here.`;
}

/**
 * Mirror a session's settled reply to Telegram when a /tell provision is
 * pending. Called from the assistant module's reply-mirror hook (wired in
 * index.ts against chatStore meta transitions); one-shot: the provision is
 * consumed whether or not the text was usable, so a follow-up /tell always
 * gets its own reply.
 */
export async function mirrorProjectReply(
  sessionId: string,
  replyText: string,
): Promise<void> {
  const provision = mirrorProvisions.get(sessionId);
  if (!provision) return;
  mirrorProvisions.delete(sessionId);
  const token = await getTelegramToken();
  const prefs = await loadAssistantPrefs();
  if (!token || !prefs.enabled || prefs.ownerChatId == null) return;
  // Find the project for a readable prefix.
  let name = "project";
  for (const b of Object.values(prefs.boundProjects)) {
    if (b.sessionId === sessionId) {
      name = b.name;
      break;
    }
  }
  const body = replyText.trim() || "(no output)";
  const capped =
    body.length > 3_800 ? `${body.slice(0, 3_800)}\n… (truncated - full reply on desktop)` : body;
  await telegramNative
    .sendMessage(token, provision.chatId, `${name}:\n${capped}`)
    .catch(() => {});
  auditAppend(AUDIT_KINDS.assistantExec, "telegram-reply", `${name} -> owner (${body.length} ch)`, "");
}

/** Drop a pending mirror (session deleted / project unbound). */
export function clearMirrorProvision(sessionId: string): void {
  mirrorProvisions.delete(sessionId);
}

/** Is a mirror pending for this session? (Idle-ping suppression: a bound
 *  project's "reply ready" ping is redundant when we're about to mirror the
 *  reply itself.) */
export function hasMirrorProvision(sessionId: string): boolean {
  return mirrorProvisions.has(sessionId);
}

// ── Proactive monitor (meta-transition hook) ────────────────────────────

/**
 * Module-level status watcher for bound projects. Same lifetime as the main
 * window's Telegram delivery ownership (installed by App's assistant
 * bootstrap, after the bridge starts). On every agent-meta bump it compares
 * each bound session's status to the previous tick:
 *
 *  - busy -> idle with a FRESH assistant reply:
 *      - a pending /tell mirror provision exists -> mirror the reply text
 *        to Telegram (one-shot; reply must follow the Telegram prompt)
 *      - else -> "reply ready" ping (the AFK monitoring contract: you left
 *        a run going; here's when it lands). Ping-side causality: only when
 *        the last assistant id CHANGED since the previous ping, so a
 *        re-notify of the same reply never double-pings.
 *  - * -> awaiting-approval: ping "needs your approval (desktop)" once per
 *    transition (approving from the phone is a later phase - the desktop
 *    card is the human gate).
 *
 * The chatStore meta subscription carries no session id, so the tick scans
 * bound sessions (bounded by the number of bindings - tiny) and diffs
 * against a local prev map.
 */
const monitorPrevStatus = new Map<string, string>();
const monitorLastReplyId = new Map<string, string>();
let monitorUnlisten: (() => void) | null = null;
let monitorTick = 0;

async function monitorBoundSessions(): Promise<void> {
  const prefs = await loadAssistantPrefs();
  if (!prefs.enabled) return;
  const entries = Object.entries(prefs.boundProjects);
  for (const [projectId, binding] of entries) {
    const sessionId = await resolveBoundSession(projectId, binding);
    if (!sessionId) continue;
    const meta = getSessionAgentMeta(sessionId);
    const prev = monitorPrevStatus.get(sessionId) ?? "idle";
    monitorPrevStatus.set(sessionId, meta.status);
    const busyPrev = prev === "thinking" || prev === "streaming";
    const settled = meta.status === "idle" && busyPrev;

    if (meta.status === "awaiting-approval" && prev !== "awaiting-approval") {
      // Rich approval ping (Phase 3): the tool + summary + INLINE Approve /
      // Deny buttons for phone-approvable calls; the generic "respond on
      // the desktop" line remains for privacy/elevated carve-outs.
      let text: string | null = null;
      let approvalId: string | null = null;
      try {
        const { approvalPing } = await import("./telegramApprovals");
        const ping = await approvalPing(sessionId);
        text = ping?.text ?? null;
        approvalId = ping?.id ?? null;
      } catch {
        text = null;
      }
      if (text && approvalId) {
        await pingOwnerApprovalWithButtons(text, approvalId);
      } else {
        await pingOwnerBound(
          text ??
            `${binding.name}: agent needs your approval (respond on the desktop).`,
        );
      }
      continue;
    }

    const provision = mirrorProvisions.get(sessionId);
    if (provision && meta.status === "error") {
      clearMirrorProvision(sessionId);
      const token = await getTelegramToken();
      if (token) {
        await telegramNative
          .sendMessage(
            token,
            provision.chatId,
            `${binding.name}: agent run failed - see the desktop session.`,
          )
          .catch(() => {});
      }
      continue;
    }
    if (!settled) continue;

    // The live chat is the source of truth for the reply text. The session
    // existence guard prevents recreating a deleted conversation.
    const state = useChatStore.getState();
    if (!state.sessions.some((s) => s.id === sessionId)) continue;
    const chat = await ensureChatHydrated(sessionId);
    const lastAssistant = [...chat.messages].reverse().find((m) => m.role === "assistant");
    const replyText = lastAssistant
      ? (lastAssistant.parts ?? [])
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim()
      : "";

    const promptIndex = provision
      ? chat.messages.findIndex((m) =>
          m.role === "user" && (m.parts ?? []).some((p) =>
            (p as { type?: string }).type === "text" &&
            (p as { text?: string }).text === provision.promptText,
          )
        )
      : -1;
    const replyIndex = lastAssistant
      ? chat.messages.findIndex((m) => m.id === lastAssistant.id)
      : -1;
    if (provision && lastAssistant && promptIndex >= 0 && replyIndex > promptIndex) {
      // The /tell round-trip completes: mirror the provoked reply.
      await mirrorProjectReply(sessionId, replyText);
      monitorLastReplyId.set(sessionId, lastAssistant.id);
      continue;
    }
    // A settled run without a Telegram reply consumes the provision. It
    // must never capture a later desktop-originated response.
    if (provision) {
      clearMirrorProvision(sessionId);
      continue;
    }
    // Plain monitor ping: only when a genuinely new reply landed (not the
    // same one re-notified by a later idle flip).
    if (lastAssistant && monitorLastReplyId.get(sessionId) !== lastAssistant.id) {
      monitorLastReplyId.set(sessionId, lastAssistant.id);
      await pingOwnerBound(
        `${binding.name}: agent finished${replyText ? ` - "${replyText.slice(0, 140)}${replyText.length > 140 ? "\u2026" : ""}"` : "."}`,
      );
    }
  }
}

/** Install the monitor (idempotent). Lives in the MAIN window alongside the
 *  Telegram delivery ownership - App.tsx calls this from the assistant
 *  bootstrap effect. */
export function installTelegramProjectMonitor(): void {
  if (monitorUnlisten) return;
  monitorUnlisten = subscribeSessionAgentMeta(() => {
    // Debounce coalesced patches (steps/usage bump the version rapidly
    // during a run): one scan per macrotask is plenty.
    if (monitorTick) return;
    monitorTick = window.setTimeout(() => {
      monitorTick = 0;
      void monitorBoundSessions().catch((e) =>
        console.warn("[kai:assistant] project monitor tick failed:", e),
      );
    }, 250);
  });
}

/** Test seam: reset monitor state between tests. */
export function __resetProjectMonitorForTest(): void {
  monitorUnlisten?.();
  monitorUnlisten = null;
  if (monitorTick) window.clearTimeout(monitorTick);
  monitorTick = 0;
  monitorPrevStatus.clear();
  monitorLastReplyId.clear();
  mirrorProvisions.clear();
}

// ── Proactive pings (monitor without prompting) ──────────────────────────

/**
 * Ping the owner about a bound project's state transition. Called from the
 * desktop bridge on busy->idle settles and approval transitions for bound
 * projects. Fail-soft like telegramPing. `text` should already name the
 * project.
 */
export async function pingOwnerBound(text: string): Promise<void> {
  const token = await getTelegramToken();
  const prefs = await loadAssistantPrefs();
  if (!token || !prefs.enabled || prefs.ownerChatId == null) return;
  await telegramNative.sendMessage(token, prefs.ownerChatId, text).catch(() => {});
}

/**
 * Approval ping WITH inline buttons (Phase 3): Approve / Deny ride the
 * message as callback_data ("approve:<id>" / "deny:<id>"), handled by the
 * callback_query event in index.ts through the same audited decision path
 * as the /approve command. Desktop-only carve-outs send plain text (no
 * buttons - there is nothing to press).
 */
export async function pingOwnerApprovalWithButtons(
  text: string,
  approvalId: string,
): Promise<void> {
  const token = await getTelegramToken();
  const prefs = await loadAssistantPrefs();
  if (!token || !prefs.enabled || prefs.ownerChatId == null) return;
  const chatId = prefs.ownerChatId;
  await telegramNative
    .sendMessageWithButtons(token, chatId, text, [
      ["Approve", `approve:${approvalId}`],
      ["Deny", `deny:${approvalId}`],
    ])
    .catch(() => {
      // Button send failed (old bridge / API hiccup): plain text still
      // delivers the approval notice; the /approve command still works.
      void telegramNative
        .sendMessage(token, chatId, text)
        .catch(() => {});
    });
}

/** Proactive-ping gate: is this session bound? (Desktop hook consults this
 *  before formatting a ping, so unbound projects never ping.) */
export async function sessionOwnerName(sessionId: string): Promise<string | null> {
  const prefs = await loadAssistantPrefs();
  for (const b of Object.values(prefs.boundProjects)) {
    if (b.sessionId === sessionId) return b.name;
  }
  return null;
}
