import { tool } from "ai";
import { z } from "zod";
import type { ToolContext } from "./context";
import {
  addParticipants,
  addPersonaParticipants,
  addSwarmMembers,
  armGroupFirstPost,
  coordinatorGroupForSession,
  createGroupChat,
  createSwarmChat,
  delegateCoordination,
  endGroupChat,
  getGroup,
  isPersonaParticipantId,
  lastGroupRefusal,
  liveGroupForProject,
  participantActivity,
  sendFromCoordinator,
  stopGroupParticipants,
  swarmInstanceKey,
} from "../store/groupChatStore";
import { getProjectAgentStatus } from "../store/projectStatus";
import { useAgentsStore } from "../store/agentsStore";
import { getOrCreateChat } from "../store/chatStore";
import { BUILTIN_AGENTS } from "../lib/agents";

/** Display name for a project runtime: the root's basename (the panel and
 *  rail derive their project names the same way). */
function runtimeName(root: string): string {
  const parts = root.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? root;
}

/** Snapshot the assistant ids that exist when create_group executes: the
 *  first-post mirror must only ever pick a message produced AFTER the
 *  create call - never the pre-tool narration ("let me set that up..."),
 *  never an older turn. */
function preArmAssistantIds(sessionId: string): Set<string> {
  try {
    return new Set(
      getOrCreateChat(sessionId)
        .messages.filter((m) => m.role === "assistant")
        .map((m) => m.id),
    );
  } catch {
    return new Set();
  }
}

/**
 * Phase 2 group-chat tools — attached ONLY when this session is the
 * user-delegated AGENT COORDINATOR of a live group. buildGroupTools returns
 * {} for every other session, so the tools never ride a normal turn.
 *
 * send_to_project is FIRE-AND-FORGET by design: it queues the message for
 * the participant (busy agents flush on idle) and returns immediately. The
 * participant's reply is relayed back as the coordinator's NEXT user
 * message by AgentRunBridge — the same yield-and-resume pattern as watch
 * wake-ups. No polling, no held tool executions.
 *
 * invite_agent (2026-11-01): the AGENT-driven invite. When the user asks
 * the coordinator to "invite X into this group", the tool joins a project
 * agent or a persona into the live group — the same store path the panel's
 * human invite uses (addParticipants/addPersonaParticipants) — and then
 * OPENS the group panel on the user's screen via the same window event the
 * status-bar button uses, so the user sees the group exactly as if they had
 * opened it themselves (their ask: "it needs to be visible in UI when agent
 * opens group chat so user can see the group like he opened it").
 * APPROVAL-GATED: joining an agent into a group is a membership grant — a
 * bigger deal than a message send — so the user clicks Allow first, every
 * time (never auto-approved).
 */

export function buildGroupTools(ctx: ToolContext) {
  const sessionId = ctx.getSessionId();
  const group = sessionId ? coordinatorGroupForSession(sessionId) : null;
  if (!group) return {} as Record<string, never>;

  const participantNames = group.participants
    .filter((p) => p.sessionId !== sessionId)
    .map((p) =>
      isPersonaParticipantId(p.projectId)
        ? `${p.name} (persona id: ${p.projectId} — no project/workspace; it replies from its own expertise)`
        : `${p.name} (project id: ${p.projectId})`)
    .join("; ");

  // INVITABLE roster for the tool description: projects open in the app
  // (registered runtimes) + agent personas, minus existing members.
  const memberIds = new Set(group.participants.map((p) => p.projectId));
  // Open projects come from the ToolContext provider (chatRuntime injects
  // the store accessor; tests inject doubles) — the tool never reaches into
  // chatStore's module-private registry itself.
  const allRuntimes = ctx.getAllProjectRuntimes?.() ?? [];
  const invitableProjects = allRuntimes
    .filter((r) => !memberIds.has(r.id))
    // SINGLE MEMBERSHIP (audit M3, Option A): a project already live in
    // ANOTHER group cannot join this one either — leaving it in the roster
    // invites an approval card that can only end in a refusal note.
    .filter((r) => !liveGroupForProject(r.id))
    .map((r) => `${runtimeName(r.root)} (project id: ${r.id})`);
  const invitablePersonas = [
    ...useAgentsStore.getState().customAgents,
    ...BUILTIN_AGENTS,
  ]
    .map((a) => ({ id: a.id, name: a.name }))
    .filter((a) => !memberIds.has(`persona:${a.id}`))
    .map((a) => `${a.name} (persona id: ${a.id})`);
  const invitableList = [...invitableProjects, ...invitablePersonas].join("; ");

  return {
    invite_agent: tool({
      description:
        `Invite another agent into this cross-project group chat (you are the coordinator). Pass a project id to invite that project's agent, or a persona id to invite an agent persona (replies from its own expertise, no project). The user is asked to approve before anyone joins. After the invite the group panel opens on the user's screen so they see the group. Invitable now: ${invitableList || "(nobody — all open projects and personas are already members)"}.`,
      inputSchema: z.object({
        agent: z
          .string()
          .describe("Who to invite: a project id or a persona id (from the list in the tool description)."),
        announce: z
          .string()
          .optional()
          .describe("Optional one-line note appended to the group transcript (why they were invited)."),
      }),
      needsApproval: true,
      execute: async ({ agent, announce }) => {
        const live = getGroup(group.id);
        if (!live || live.endedAt !== null)
          return { ok: false, note: "the group has ended — nobody can join" };
        // Resolve what the id names: an open project (fresh roster read at
        // execute time — projects may have opened since build), a registered
        // persona, or a persona already in synthetic form ("persona:<id>").
        const project = (ctx.getAllProjectRuntimes?.() ?? []).find(
          (r) => r.id === agent,
        );
        const { customAgents } = useAgentsStore.getState();
        const personaId = agent.startsWith("persona:")
          ? agent.slice("persona:".length)
          : agent;
        const persona =
          customAgents.find((x) => x.id === personaId) ??
          BUILTIN_AGENTS.find((x) => x.id === personaId);
        if (!project && !persona)
          return {
            ok: false,
            note: `unknown agent "${agent}" — invitable: ${invitableList || "(nobody)"}`,
          };
        // SWARM GROUPS (2026-12-01): a persona invite spawns a NEW INSTANCE
        // with workspace access (addSwarmMembers); projects cannot join a
        // swarm (the host project IS the workspace). Ordinary groups keep
        // the exact pre-swarm behavior.
        const swarm = live.swarm ?? null;
        if (project && swarm) {
          return {
            ok: false,
            note: "this is a swarm chat — its members are persona agents working inside the host project. Invite a persona instead.",
          };
        }
        if (project) {
          await addParticipants(group.id, [
            { projectId: project.id, root: project.root, name: runtimeName(project.root) },
          ]);
        } else if (persona) {
          const added = swarm
            ? await addSwarmMembers(group.id, [persona.id])
            : [];
          if (swarm && added.length === 0) {
            return { ok: false, note: "instance limit reached for this persona" };
          }
          if (!swarm) {
            await addPersonaParticipants(group.id, [persona.id]);
          }
        }
        if (announce?.trim()) {
          const { appendGroupMessage } = await import("../store/groupChatStore");
          // AGENT-AUTHORED, AGENT-LABELED (2026-11-02 audit NIT): the
          // announce note is the COORDINATOR's own words, not machinery
          // output. "system" mislabeled model text; attribute the author
          // so the transcript (and any future consumer) sees who spoke.
          const coord = live.coordinator;
          await appendGroupMessage(group.id, {
            from: "agent",
            projectId: coord.kind === "agent" ? coord.projectId : "",
            sessionId: coord.kind === "agent" ? coord.sessionId : "",
            text: announce.trim().slice(0, 200),
          });
        }
        // OPEN THE GROUP PANEL for the user — the same event the rail/status
        // bar dispatches. The agent "opening" the group must be as visible
        // as the user opening it themselves (their ask, 2026-11-01).
        window.dispatchEvent(
          new CustomEvent("Kai:open-group-chat", { detail: group.id }),
        );
        const invitedName = swarm
          ? (await import("../store/groupChatStore")).getGroup(group.id)?.participants.slice(-1)[0]?.name ?? persona?.name
          : project
            ? runtimeName(project.root)
            : persona?.name;
        return {
          ok: true,
          note: `${invitedName} was invited into the group and the group panel is now open for the user. Greet the new member by @-mentioning them.`,
        };
      },
    }),

    // ── SWARM REVIEW/APPLY/DISCARD (2026-12-01) ─────────────────────────
    // Isolated swarm members work in per-instance copies; these tools let
    // the LEAD review each member's changes (dry-run merge report), apply
    // them to the real project (approval-gated), or throw them away.
    // Apply is clobber-safe: files the real project changed since the copy
    // was made come back as conflicts, never overwritten.
    ...(group.swarm ? buildSwarmReviewTools(group, participantNames) : {}),

    send_to_project: tool({
      description:
        `Send a message to another participant in the cross-project group chat (you are the coordinator). FIRE-AND-FORGET: the reply arrives as your NEXT user message — end your turn after calling it, do NOT poll or wait. Project participants work only inside their own repo; persona participants have no project and reply from their own expertise. Busy participants receive the message when they go idle. Available participants: ${participantNames}.`,
      inputSchema: z.object({
        project: z
          .string()
          .describe("Target participant id (from the list in the tool description)."),
        message: z
          .string()
          .describe("The task or question for that project's agent. Self-contained: include file paths, type names, snippets it needs."),
      }),
      needsApproval: true,
      execute: async ({ project, message }) => {
        const result = await sendFromCoordinator(group.id, project, message);
        return { delivered: result.startsWith("Delivered"), note: result };
      },
    }),

    project_status: tool({
      description:
        "Check whether another participant in the group chat is busy (running/thinking), awaiting your approval request, or idle. Project participants and persona participants are both probed. Use before send_to_project if you expect an immediate answer.",
      inputSchema: z.object({
        project: z.string().describe("Participant id to probe."),
      }),
      needsApproval: false,
      execute: async ({ project }) => {
        const target = group.participants.find((p) => p.projectId === project);
        const status = isPersonaParticipantId(project)
          ? // groupId-scoped (2026-11-02 audit NIT): a persona in two groups
            // reports THIS group's state, not the any-group bleed.
            participantActivity(target?.sessionId ?? project, group.id)
          : getProjectAgentStatus(project);
        const name = target?.name ?? project;
        return { project, name, status };
      },
    }),

    // STOP + CLOSE (2026-11-26 ask: "Agent need tools to stop and close
    // groups when user asks"). stop_participants aborts every running
    // participant WITHOUT ending the group (the group stays live and can
    // resume); close_group soft-stops everyone AND ends the group (the
    // panel's End button semantics). Both are approval-gated - they halt
    // other agents' work, the same class as endGroupChat from the pill.
    stop_participants: tool({
      description:
        `Stop every running participant agent in the cross-project group chat WITHOUT ending the group (you are the coordinator). Running runs abort immediately; the group stays live and can keep chatting. Use when the user asks you to stop the agents / halt the group's work. Participants: ${participantNames}.`,
      inputSchema: z.object({}),
      needsApproval: true,
      execute: async () => {
        const live = getGroup(group.id);
        if (!live || live.endedAt !== null)
          return { ok: false, note: "the group has ended - there is nothing to stop" };
        await stopGroupParticipants(group.id);
        return {
          ok: true,
          note: "All running participants were asked to stop. The group remains open - messages can still be sent.",
        };
      },
    }),

    close_group: tool({
      description:
        `End AND close the cross-project group chat (you are the coordinator). Every running participant is stopped, the group is marked ended (participants keep their sessions), and the group no longer accepts messages. Use when the user asks you to close/end/shut down the group. This cannot be undone from your side - the user can resume it from the group panel if needed.`,
      inputSchema: z.object({}),
      needsApproval: true,
      execute: async () => {
        const live = getGroup(group.id);
        if (!live || live.endedAt !== null)
          return { ok: false, note: "the group has already ended" };
        await endGroupChat(group.id);
        return {
          ok: true,
          note: "The group has ended: participants were stopped and the group is closed. Acknowledge to the user; do not send more group messages.",
        };
      },
    }),
  };
}

/**
 * create_group (2026-11-18): the agent-driven CREATE path. Until now group
 * creation was human-only (panel InvitePicker) — an agent asked to "create
 * a group with X" could only decline ("group chat is a UI thing"), because
 * the coordinator tools below attach ONLY to a delegated coordinator of an
 * EXISTING group. This tool closes the bootstrap gap.
 *
 * TRUST BOUNDARY — membership stays HUMAN-GRANTED, the approval card IS the
 * grant: needsApproval is always-on (never auto-approved, same class as
 * invite_agent; the STANDING_AUTHORITY carve-outs do not apply either). The
 * card shows exactly which projects/personas will join, and the user clicks
 * Allow before anything is created. After creation the group panel opens on
 * the user's screen (same event invite_agent uses) so it is as visible as if
 * they had opened it themselves.
 *
 * The INVITER is this session's project; the creating agent's session is the
 * inviter's active session (the same record shape the panel writes).
 *
 * COORDINATOR DEFAULTS (2026-11-18 product decision): an AGENT-created group
 * defaults the creating agent to coordinator (delegate_to_self, default
 * true) — the user asked THAT agent to run the group, and the approval
 * card IS the human grant of both membership and coordination. A
 * USER-created group (panel) keeps the USER as coordinator, unchanged.
 * delegate_to_self: false leaves the user as coordinator for the rare case
 * the agent should not run it.
 *
 * PHASE-2 PIN, NARROWED (not dropped): delegation from tool code is allowed
 * ONLY here, inside create_group's approval-gated execute — buildGroupTools
 * still never delegates (the phase2 pin test asserts the call appears only
 * after this function's marker).
 *
 * Available to EVERY session (not gated on coordinator status — that is the
 * point), but returns an honest error when this tool context carries no
 * project (assistant/headless contexts) or the project is busy elsewhere.
 */
/**
 * SWARM REVIEW/APPLY/DISCARD (2026-12-01) — isolated-member change control.
 * Each swarm member works in its own keyed shadow copy of the project; these
 * tools let the LEAD review each member's changes (dry-run merge report),
 * apply them to the real project (approval-gated), or throw them away.
 * Apply is clobber-safe: files the real project changed since the copy was
 * made come back as conflicts, never overwritten. Members never git-commit;
 * the lead applies, then commits.
 */
function buildSwarmReviewTools(
  group: { id: string; swarm?: { root: string } },
  participantNames: string,
) {
  const swarmRoot = group.swarm!.root;
  // KEY PARITY (2026-12-01 review): the member run creates its copy keyed
  // `swarmInstanceKey(groupId, participantId)` — the tools MUST derive the
  // exact same key or diff/apply/discard hit a nonexistent copy.
  const keyOf = (member: string) => swarmInstanceKey(group.id, member);
  return {
  swarm_member_diff: tool({
    description:
      `SWARM: show what one isolated swarm member changed in its private copy of the project (vs the real project). Lists new/modified files, files it deleted, and conflicts (files changed both in its copy and in the real project since the copy was made). Read-only. Available members: ${participantNames}.`,
    inputSchema: z.object({
      member: z
        .string()
        .describe("The swarm member's participant id (from the tool description)."),
    }),
    needsApproval: false,
    execute: async ({ member }) => {
      const { native: n } = await import("../lib/native");
      try {
        const report = await n.shadowInstanceMerge(
          swarmRoot,
          keyOf(member),
          true,
        );
        return {
          member,
          copied: report.copied,
          conflicts: report.conflicts,
          deletedInShadow: report.deletedInShadow,
          note:
            report.copied.length === 0 && report.conflicts.length === 0
              ? "no changes in this member's copy"
              : `${report.copied.length} changed, ${report.conflicts.length} conflict(s), ${report.deletedInShadow.length} deleted in copy`,
        };
      } catch (e) {
        return {
          member,
          copied: [],
          conflicts: [],
          deletedInShadow: [],
          note: `diff failed: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
    },
  }),
  swarm_member_apply: tool({
    description:
      `SWARM: apply one isolated swarm member's changes from its private copy into the REAL project. The user approves first. Refused while the member is still running (stop it first — its copy may be mid-write). Clobber-safe: files the real project changed since the copy was made are reported as conflicts and left untouched. The member's copy is consumed on success. After applying, review the result and COMMIT yourself (members never commit). Available members: ${participantNames}.`,
    inputSchema: z.object({
      member: z
        .string()
        .describe("The swarm member's participant id (from the tool description)."),
    }),
    needsApproval: true,
    execute: async ({ member }) => {
      // BUSY GUARD (2026-12-01 review): merging while the member is mid-run
      // walks a tree it is actively writing (torn reads) and deletes the
      // copy dir out from under the run. Refuse; the lead stops the member
      // first.
      const live = getGroup(group.id);
      const target = live?.participants.find((p) => p.projectId === member);
      // BUSY GUARD HARDENING (2026-12-07 review): a lookup miss used to
      // SKIP the guard entirely (stale member id / not-yet-reloaded group
      // record) — refuse instead; the copy may still be mid-write.
      if (!target) {
        return {
          ok: false,
          member,
          applied: [],
          note: `Member ${member} not found in this swarm — cannot verify it is idle. Reload the group or pass the exact participant id. Available members: ${participantNames}.`,
        };
      }
      if (participantActivity(target.sessionId, group.id) !== "idle") {
        return {
          ok: false,
          member,
          applied: [],
          note: `${target.name} is still running — stop it first (stop_participants or the panel), then apply. Applying mid-run can copy half-finished state.`,
        };
      }
      const { native: n } = await import("../lib/native");
      try {
        const report = await n.shadowInstanceMerge(
          swarmRoot,
          keyOf(member),
          false,
        );
        return {
          ok: true,
          member,
          applied: report.copied,
          conflicts: report.conflicts,
          note:
            `Applied ${report.copied.length} change(s).` +
            (report.conflicts.length
              ? ` ${report.conflicts.length} file(s) changed in BOTH the copy and the real project were left untouched: ${report.conflicts.join(", ")}. Resolve them manually — the member's copy was KEPT with the member's versions.`
              : "") +
            (report.deletedInShadow.length
              ? ` ${report.deletedInShadow.length} file(s) the member DELETED were NOT deleted in the real project (deletions are never auto-applied): ${report.deletedInShadow.join(", ")}. Delete them manually if intended.`
              : "") +
            ((report.conflicts.length || report.deletedInShadow.length)
              ? " The member's copy was kept for manual resolution — swarm_member_discard it when done."
              : " Now review the project state and commit."),
        };
      } catch (e) {
        return {
          ok: false,
          member,
          applied: [],
          note: `apply failed: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
    },
  }),
  swarm_member_discard: tool({
    description:
      `SWARM: throw away one isolated swarm member's changes (delete its private copy; the real project is untouched). The user approves first. Refused while the member is still running. Use when a member's work is rejected in review. Available members: ${participantNames}.`,
    inputSchema: z.object({
      member: z
        .string()
        .describe("The swarm member's participant id (from the tool description)."),
    }),
    needsApproval: true,
    execute: async ({ member }) => {
      const live = getGroup(group.id);
      const target = live?.participants.find((p) => p.projectId === member);
      if (target && participantActivity(target.sessionId, group.id) !== "idle") {
        return {
          ok: false,
          member,
          note: `${target.name} is still running — stop it first, then discard.`,
        };
      }
      const { native: n } = await import("../lib/native");
      try {
        await n.shadowInstanceDiscard(swarmRoot, keyOf(member));
        return {
          ok: true,
          member,
          note: "the member's copy was discarded - the real project was never touched by its work",
        };
      } catch (e) {
        return {
          ok: false,
          member,
          note: `discard failed: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
    },
  }),

  };
}

export function buildCreateGroupTool(ctx: ToolContext) {
  return {
    create_group: tool({
      description:
        `Create a cross-project group chat between THIS project's agent and other open projects' agents and/or agent personas — or, with swarm: true, a SWARM chat of persona agents working INSIDE THIS project's workspace. Use swarm mode when the user wants a lead + several coders/reviewers on ONE project (e.g. "spawn a swarm: you lead, 3 Coders implement, a Reviewer checks"). In swarm mode members must be persona ids; REPEAT a persona id to spawn multiple instances ("3x Coder" = the same coder id three times). Swarm members get the project's workspace (subject to its sandbox and normal write approvals). Every member joining requires the user's approval on a card first; after creation the group panel opens on the user's screen and YOU become the group's coordinator by default (use send_to_project to message members and invite_agent to add more). Pass delegate_to_self: false to leave the user as coordinator. Invitable now: ` +
        (() => {
          const runtimes = ctx.getAllProjectRuntimes?.() ?? [];
          const own = ctx.projectId;
          const memberable = runtimes.filter(
            (r) => r.id !== own && !liveGroupForProject(r.id),
          );
          const projects = memberable
            .map((r) => `${runtimeName(r.root)} (project id: ${r.id})`);
          const personas = [
            ...useAgentsStore.getState().customAgents,
            ...BUILTIN_AGENTS,
          ].map((a) => `${a.name} (persona id: ${a.id})`);
          const list = [...projects, ...personas].join("; ");
          return list || "(nobody — open more projects or use personas)";
        })() +
        `. Your own project joins automatically as the inviter; do not include it in members.`,
      inputSchema: z.object({
        members: z
          .array(z.string())
          .min(1)
          .describe(
            "Who to bring into the group: project ids and/or persona ids (from the list in the tool description). In swarm mode pass ONLY persona ids; repeat an id to spawn multiple instances of that persona.",
          ),
        group_name: z
          .string()
          .optional()
          .describe(
            "Optional short group name. Defaults to a themed auto-name.",
          ),
        delegate_to_self: z
          .boolean()
          .optional()
          .describe(
            "Make YOU the group coordinator after creation (default true). Pass false only when the user should coordinate it themselves.",
          ),
        swarm: z
          .boolean()
          .optional()
          .describe(
            "SWARM MODE: persona members work inside THIS project's workspace instead of scratch dirs. The approval card shows the workspace grant. Default false (ordinary cross-project group).",
          ),
      }),
      needsApproval: true,
      execute: async ({ members, group_name, delegate_to_self, swarm }) => {
        const sessionId = ctx.getSessionId();
        const ownProjectId = ctx.projectId;
        if (!sessionId)
          return { ok: false, note: "no active chat session" };
        if (!ownProjectId)
          return {
            ok: false,
            note: "this session has no project — groups are created between projects",
          };
        const runtimes = ctx.getAllProjectRuntimes?.() ?? [];
        const own = runtimes.find((r) => r.id === ownProjectId);
        if (!own)
          return {
            ok: false,
            note: "this project has no open runtime",
          };
        // Already live elsewhere? SINGLE MEMBERSHIP applies to the inviter
        // too — surface the store refusal instead of a silent null.
        if (liveGroupForProject(ownProjectId)) {
          return {
            ok: false,
            note: `this project is already in the live group "${liveGroupForProject(ownProjectId)!.name}" — end it first`,
          };
        }

        // Resolve members: open projects and personas, split by kind.
        const projectMembers: Array<{ projectId: string; root: string; name: string }> = [];
        const personaMembers: string[] = [];
        const unknown: string[] = [];
        const { customAgents } = useAgentsStore.getState();
        for (const m of members) {
          const personaId = m.startsWith("persona:") ? m.slice("persona:".length) : m;
          const persona =
            customAgents.find((x) => x.id === personaId) ??
            BUILTIN_AGENTS.find((x) => x.id === personaId);
          if (persona) {
            personaMembers.push(persona.id);
            continue;
          }
          if (swarm) {
            // Swarm members must be personas — projects have no business
            // joining a workspace grant over another project.
            unknown.push(m);
            continue;
          }
          const project = runtimes.find((r) => r.id === m && r.id !== ownProjectId);
          if (project) {
            projectMembers.push({
              projectId: project.id,
              root: project.root,
              name: runtimeName(project.root),
            });
            continue;
          }
          unknown.push(m);
        }
        if (personaMembers.length === 0 && projectMembers.length === 0)
          return {
            ok: false,
            note: swarm
              ? `swarm chats need at least one persona member (repeat an id for multiple instances) — these were not personas: ${unknown.join(", ")}`
              : `no invitable members matched: ${unknown.join(", ")}`,
          };

        // ── SWARM BRANCH ────────────────────────────────────────────────
        // The host project's agent is the lead; repeated persona ids spawn
        // distinct instances ("3x Coder"). The approval card IS the human
        // grant of the workspace access each member gets.
        if (swarm) {
          if (personaMembers.length === 0)
            return {
              ok: false,
              note: "swarm chats need at least one persona member (repeat an id for multiple instances)",
            };
          const counts = new Map<string, number>();
          for (const id of personaMembers) counts.set(id, (counts.get(id) ?? 0) + 1);
          const g = await createSwarmChat(
            {
              projectId: ownProjectId,
              sessionId,
              root: own.root,
              name: runtimeName(own.root),
            },
            [...counts.entries()].map(([personaId, count]) => ({ personaId, count })),
            group_name,
          );
          if (!g) {
            return {
              ok: false,
              note: lastGroupRefusal() ?? "swarm creation was refused",
            };
          }
          const selfCoordinate = delegate_to_self !== false;
          if (selfCoordinate) {
            await delegateCoordination(g.id, ownProjectId);
            // FIRST-POST (2026-12-10): the agent's NEXT reply IS the group's
            // first message - the old flow left it in the 1:1 chat and the
            // members never saw it.
            if (sessionId)
              armGroupFirstPost(sessionId, {
                groupId: g.id,
                preArmIds: preArmAssistantIds(sessionId),
              });
          }
          window.dispatchEvent(
            new CustomEvent("Kai:open-group-chat", { detail: g.id }),
          );
          const live = getGroup(g.id);
          return {
            ok: true,
            group_id: g.id,
            group_name: live?.name ?? g.name,
            note:
              `Swarm created: ${live?.participants.length ?? 0} members (you as lead + persona instances with workspace access to ${own.root}) and the panel is open for the user. ` +
              (selfCoordinate
                ? "You are the coordinator: your NEXT text reply is posted to the group as the group's first message - address members with @Name to wake them (send_to_project is a PRIVATE delivery, not a group message)."
                : "The user coordinates the swarm.") +
              (unknown.length
                ? ` Skipped non-persona members (swarms take personas only): ${unknown.join(", ")}.`
                : ""),
          };
        }

        // ── ORDINARY GROUP (unchanged behavior) ──────────────────────────
        if (projectMembers.length === 0 && personaMembers.length === 0)
          return {
            ok: false,
            note: `no invitable members matched: ${unknown.join(", ")}`,
          };
        const g = await createGroupChat(
          {
            projectId: ownProjectId,
            sessionId,
            root: own.root,
            name: runtimeName(own.root),
          },
          projectMembers,
          group_name,
        );
        if (!g) {
          return {
            ok: false,
            note: lastGroupRefusal() ?? "group creation was refused",
          };
        }
        if (personaMembers.length > 0) {
          await addPersonaParticipants(g.id, personaMembers);
        }
        // AGENT-CREATED DEFAULT (2026-11-18): the creating agent becomes the
        // group's coordinator — the approval card granted it. The ONLY
        // tool-code call site of delegateCoordination (see the narrowed
        // phase-2 pin in this file's header + phase2 test).
        const selfCoordinate = delegate_to_self !== false;
        if (selfCoordinate) {
          await delegateCoordination(g.id, ownProjectId);
          // FIRST-POST (2026-12-10): the agent's NEXT reply IS the group's
          // first message - the old flow left it in the 1:1 chat and the
          // members never saw it.
          if (sessionId)
            armGroupFirstPost(sessionId, {
              groupId: g.id,
              preArmIds: preArmAssistantIds(sessionId),
            });
        }
        // OPEN THE GROUP PANEL — same event invite_agent dispatches, so the
        // agent-created group is exactly as visible as a user-created one.
        window.dispatchEvent(
          new CustomEvent("Kai:open-group-chat", { detail: g.id }),
        );
        const live = getGroup(g.id);
        return {
          ok: true,
          group_id: g.id,
          group_name: live?.name ?? g.name,
          note:
            `Group created with ${live?.participants.length ?? 0} participants and the panel is now open for the user. ` +
            (selfCoordinate
              ? "You are the coordinator: your NEXT text reply is posted to the group as the group's first message - address members with @Name to wake them (send_to_project is a PRIVATE delivery, not a group message)."
              : "The user coordinates the group.") +
            (unknown.length
              ? ` Skipped unknown members: ${unknown.join(", ")}.`
              : ""),
        };
      },
    }),
  };
}
