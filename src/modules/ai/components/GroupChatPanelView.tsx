import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { memo, useSyncExternalStore } from "react";
import { motion, AnimatePresence } from "motion/react";
import { cn } from "@/lib/utils";
import {
  AiWindowBackdrop,
  AI_EXPANDED_WINDOW_GEOMETRY_WITH_PILL,
} from "./AiWindowBackdrop";
import { Button } from "@/components/ui/button";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import ArrowExpand01Icon from "@hugeicons/core-free-icons/ArrowExpand01Icon";
import ArrowShrink01Icon from "@hugeicons/core-free-icons/ArrowShrink01Icon";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import LeftToRightBlockQuoteIcon from "@hugeicons/core-free-icons/LeftToRightBlockQuoteIcon";
import Logout03Icon from "@hugeicons/core-free-icons/Logout03Icon";
import Link01Icon from "@hugeicons/core-free-icons/Link01Icon";
import MinusSignIcon from "@hugeicons/core-free-icons/MinusSignIcon";
import PencilEdit01Icon from "@hugeicons/core-free-icons/PencilEdit01Icon";
import StopIcon from "@hugeicons/core-free-icons/StopIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { MessageResponse } from "@/components/ai-elements/message";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { getProjectAgentStatus } from "../store/projectStatus";
import { useAgentsStore } from "../store/agentsStore";
import { BUILTIN_AGENTS } from "../lib/agents";
import {
  useChatStore,
  subscribeSessionAgentMeta,
  getSessionMetaVersion,
  getSessionMetaVersionFor,
} from "../store/chatStore";
import { AiToolApproval } from "./AiToolApproval";
import {
  respondUnifiedApproval,
  unifiedGroupApprovals,
} from "../lib/groupApprovals";
import {
  addPersonaParticipants,
  createGroupChat,
  deleteGroupChat,
  endGroupChat,
  getGroupStoreVersion,
  getGroup,
  getGroups,
  groupsForProject,
  getPersonaApprovals,
  isPersonaParticipantId,
  lastGroupRefusal,
  participantActivity,
  renameGroupChat,
  resumeGroupChat,
  setGroupAutoApprove,
  stopGroupParticipant,
  stopGroupParticipants,
  subscribeGroupChats,
  type GroupChat,
  type GroupMessage,
  type GroupParticipant,
} from "../store/groupChatStore";
import type { ProjectSwitcherItem } from "@/modules/workspace/ProjectRail";
import { CoordinatorMenu } from "./CoordinatorMenu";
import { mirrorOpenGroupId } from "./ProjectChatGrid";
import { InvitePicker, ParticipantsMenu, participantDisplayName } from "./GroupChatInvitePicker";
import {
  quoteExcerpt,
  splitQuoteBlock,
} from "../lib/chatText";
export { resolveGroupMentionTarget } from "../lib/groupMention";
import { unfence } from "../lib/fence";
import { useChatFontSize, installChatZoomShortcuts } from "../lib/chatFont";

import { useT } from "@/modules/theme/locales";
/**
 * Cross-project group chat panel — app-level surface (mounted once in
 * AppShell, sibling of AiMiniWindow's slot), NOT bound to any project's
 * session. The user coordinates participant agents from here; participant
 * replies are mirrored in by AgentRunBridge.
 *
 * Phase 1 scope: user-as-coordinator messaging, invite from the rail's
 * project list, queue-while-busy delivery, end/resume. Agent-coordinator
 * delegation tools are Phase 2 (see groupChatStore doc comment).
 */

export function GroupChatPanel({
  projects,
  activeProjectId,
}: {
  /** Rail items — the invite picker needs open projects. */
  projects: ProjectSwitcherItem[];
  activeProjectId: string | null;
}) {
  const tr = useT();
  // Monotonic store version as the snapshot — group deletes/ends/messages
  // MUST re-render this panel, or it shows ghosts of dead groups (the X
  // would seem not to work: the pill/panel would keep pointing at a group
  // that no longer exists until some unrelated re-render).
  const version = useSyncExternalStore(
    subscribeGroupChats,
    getGroupStoreVersion,
    getGroupStoreVersion,
  );
  const [openGroupId, setOpenGroupId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // SURFACE ERRORS (2026-11-02 audit SHOULD 8-9): every void-async group
  // action relied on the store promise never rejecting — an end/persist
  // failure was an unhandled rejection and the user saw nothing. One
  // shared transient strip, one line, dismissible.
  const [actionError, setActionError] = useState<string | null>(null);
  const runGroupAction = useCallback(
    (label: string, fn: () => Promise<unknown>) => {
      Promise.resolve(fn()).catch((e) => {
        console.error(`[Kai-groups] ${label} failed:`, e);
        setActionError(
          `${label} failed${e instanceof Error ? `: ${e.message}` : ""}`,
        );
      });
    },
    [],
  );
  // Right-gutter stack: the group panel and the AI mini window share ONE
  // expanded slot. Whichever surface owns it renders as the window; the
  // other is a pill. `expanded` = the group panel owns the slot.
  const stackSurface = useChatStore((s) => s.stackRail.surface);
  const openGroupToStack = useChatStore((s) => s.openGroupToStack);
  const closeGroupFromStack = useChatStore((s) => s.closeGroupFromStack);
  // Full-view toggle — twin of the AI mini window's expand state.
  const groupExpanded = useChatStore((s) => s.groupPanelExpanded);
  const setGroupExpanded = useChatStore((s) => s.setGroupPanelExpanded);
  // The group pill always sits at the bottom of the right-gutter stack;
  // the expanded surface (whoever owns the slot) renders above it.
  const groups = useMemo(() => getGroups(), [version]);
  // PILL SCOPING (2026-10-31): the collapsed pill (and the panel entry
  // surfaces) show ONLY when the ACTIVE project is engaged in a group —
  // not on every project just because SOME group exists. The panel is
  // app-level, so without this gate a group between two OTHER projects
  // advertised itself under the active project's AI window too. The tray
  // itself lists only the ACTIVE project's groups (same filter the pill
  // names from); creation is unaffected - it enters via the status-bar
  // button's window event, not the pill.
  // LIVE-only, active-project groups: the exact predicate AiMiniWindow uses
  // to reserve its extra 42px pill strip. Ended groups stay in the store for
  // the picker's Resume action, but must not reserve a collapsed-pill gap.
  const activeProjectGroups = useMemo(
    () => (activeProjectId === null ? [] : groupsForProject(activeProjectId)),
    [groups, activeProjectId],
  );
  const active = useMemo(
    () => (openGroupId ? getGroup(openGroupId) : null),
    [openGroupId, version],
  );
  const expanded = stackSurface === "group" && active !== null;

  // Chat font size (Settings → General → Chat; Ctrl+scroll / Ctrl+±/0 inside
  // the panel): shared preference with the AI mini window — one knob drives
  // BOTH chat surfaces, per the 2026-11-17 ask. The zoom style itself is
  // applied on the TRANSCRIPT (see Transcript) so headers/input keep their
  // fixed size.
  installChatZoomShortcuts();

  // Auto-open the newest group when created; close the panel state when the
  // open group vanishes (deleted, etc.). If it owned the expanded slot, the
  // AI mini window comes back automatically.
  useEffect(() => {
    if (!openGroupId) return;
    if (!getGroup(openGroupId)) {
      setOpenGroupId(null);
      if (useChatStore.getState().stackRail.surface === "group") {
        closeGroupFromStack();
      }
    }
  }, [openGroupId, version, closeGroupFromStack]);

  // Stack invariant: a selected group only makes sense while the group
  // panel owns the expanded slot. When the AI window takes the slot back
  // (openMiniToStack from the AI pill), clear the selection — otherwise the
  // group is unreachable: the tray pill hides on activeId !== null while
  // the panel hides on !expanded.
  useEffect(() => {
    if (stackSurface !== "group" && openGroupId !== null) {
      setOpenGroupId(null);
    }
  }, [stackSurface, openGroupId]);

  // WORKSPACES MIRROR (2026-11-19): the Workspaces grid binds a project's
  // card to its group when the panel actively shows it. openGroupId is
  // component-local, so mirror it (only while the panel owns the rail) into
  // the grid's module-level read. Both deps re-run this; the mirror itself
  // is a no-op when unchanged.
  useEffect(() => {
    mirrorOpenGroupId(stackSurface === "group" ? openGroupId : null);
  }, [stackSurface, openGroupId]);

  // PROJECT-SWITCH CLOSE (2026-11-01 report: "when a group chat is active
  // and I switch project it doesn't close"): the expanded panel is a
  // participant-scoped surface — the pill already hides on projects that
  // aren't in the group, but the panel kept owning the right-gutter slot
  // across every switch. On a REAL project switch (prev-project ref — the
  // invite picker's "open existing group" may open a group this project
  // isn't in, and that explicit open must survive), close the panel when the
  // newly active project is NOT a participant of the open group; switching
  // between the group's own projects keeps it open. The pill re-opens it
  // wherever the new project is engaged.
  const prevProjectRef = useRef<string | null>(activeProjectId);
  useEffect(() => {
    if (activeProjectId === prevProjectRef.current) return; // not a switch
    prevProjectRef.current = activeProjectId;
    if (!openGroupId) return;
    const g = getGroup(openGroupId);
    if (!g) return; // the vanish effect above handles deletion
    const inGroup =
      activeProjectId !== null &&
      g.participants.some((p) => p.projectId === activeProjectId);
    if (inGroup) return;
    setOpenGroupId(null);
    if (useChatStore.getState().stackRail.surface === "group") {
      closeGroupFromStack();
    }
  }, [activeProjectId, openGroupId, closeGroupFromStack]);

  // Cross-surface entries via window events (the rail and the status bar
  // live inside project workspaces; the panel is app-level — events keep
  // them decoupled, same pattern as Kai:term-command-end).
  useEffect(() => {
    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (typeof id === "string" && getGroup(id)) {
        setOpenGroupId(id);
        openGroupToStack();
      }
    };
    // Status-bar "start group chat" button → open the invite picker here.
    const onNew = () => setPickerOpen(true);
    window.addEventListener("Kai:open-group-chat", onOpen);
    window.addEventListener("Kai:new-group-chat", onNew);
    return () => {
      window.removeEventListener("Kai:open-group-chat", onOpen);
      window.removeEventListener("Kai:new-group-chat", onNew);
    };
  }, [openGroupToStack]);

  const onCreate = useCallback(
    async (invitees: ProjectSwitcherItem[], personas: string[]) => {
      const inviter = projects.find((p) => p.id === activeProjectId);
      if (!inviter) return;
      if (invitees.length === 0 && personas.length === 0) return;
      // Persona invitees ride the SAME createGroupChat invitees array — the
      // store recognizes the synthetic "persona:<id>" projectId and skips
      // session resolution for them (see createGroupChat's map).
      const personaItems = personas.map((id) => {
        const all = [
          ...useAgentsStore.getState().customAgents,
          ...BUILTIN_AGENTS,
        ];
        const found = all.find((a) => a.id === id);
        return {
          projectId: `persona:${id}`,
          root: "",
          name: found?.name ?? id,
        };
      });
      // SHORT AUTO-NAME (2026-11-01 report: "group names are too long"):
      // the old default joined EVERY participant name into the group name,
      // and that name rides every delivery prefix into each session — a
      // 5-member group burned a full line of context per message. Bounded
      // now and creative: a themed name from the store's pool (Idea Lab,
      // Council, …) — roster names already show in the participant list, so
      // the header should carry identity, not a name census. Renamable
      // inline from the header.
      const g = await createGroupChat(
        {
          projectId: inviter.id,
          sessionId: "",
          root: inviter.root,
          name: inviter.name,
        },
        [
          ...invitees.map((i) => ({
            projectId: i.id,
            root: i.root,
            name: i.name,
          })),
          ...personaItems,
        ],
        // No explicit name → the store's creative pool default. The user
        // can rename inline from the header.
      );
      if (g && personas.length > 0) {
        // Re-add via the validated store path (idempotent per persona) so a
        // deleted-during-creation persona can't slip in as a zombie.
        await addPersonaParticipants(g.id, personas);
      }
      setPickerOpen(false);
      // Claim the expanded slot immediately. Without openGroupToStack the
      // new group is INVISIBLE: the tray pill hides itself while a group is
      // selected (activeId !== null) and the panel needs the slot to expand.
      if (g) {
        setOpenGroupId(g.id);
        openGroupToStack();
      }
    },
    [projects, activeProjectId, openGroupToStack],
  );

  // No groups and no picker open — nothing to render. Starting a group lives
  // in the status bar (next to the AI panel toggle). The pill is the group's
  // floating entry point now.
  if (groups.length === 0 && !pickerOpen) return null;

  return (
    <>
      {/* Corner-crack matte: same contract as the AI mini window's - the
          expanded panel's rounded corners let editor content leak through.
          Rendered OUTSIDE the AnimatePresence (a fragment inside it would
          break the motion.div's exit animation). */}
      <AiWindowBackdrop active={expanded && groupExpanded} pillBelow />
      <InvitePicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        projects={projects}
        activeProjectId={activeProjectId}
        onCreate={onCreate}
        onOpenGroup={(id) => {
          setPickerOpen(false);
          setOpenGroupId(id);
          openGroupToStack();
        }}
      />
      <AnimatePresence>
        {expanded ? (
          <motion.div
            key={active.id}
            initial={{ opacity: 0, x: 16 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 16 }}
            transition={{ type: "spring", stiffness: 320, damping: 32 }}
            data-group-chat-panel
            data-group-id={active.id}
            className={cn(
              "fixed z-40 flex flex-col overflow-hidden",
              // NEVER add a second position class (`relative`) here: cn() =
              // twMerge(clsx(...)), and fixed/relative are the SAME tailwind-
              // merge position group, so the LAST class silently wins. With
              // both present the panel rendered position:relative and its
              // right-2/bottom-[...] viewport anchors offset from the static
              // flow position instead - the panel appeared stuck at the
              // workspace's top-left, permanently (2026-11-02 report:
              // first group created in a project). `fixed` alone is already
              // a positioned ancestor for the absolute children (the top
              // gradient, the error strip).
              "rounded-2xl border border-border/60 bg-card text-[12px] shadow-lg",
              "ring-1 ring-black/5 dark:ring-white/5",
              // Twin of the AI mini window in BOTH states: expanded mirrors
              // the mini window's full-workspace overlay (and owns the
              // +42px strip — the AI pill hides); docked keeps the same
              // width, height formula, and the +84px anchor (AI pill below).
              // EXPANDED consistency (2026-11-14): the AI pill stacks
              // below the expanded panel (GroupPill always renders while
              // the group owns the slot), so the expanded branch uses the
              // pill-lifted geometry - the plain +42 bottom edge is the
              // pill's BOTTOM edge, covering the pill band entirely.
              groupExpanded
                ? `${AI_EXPANDED_WINDOW_GEOMETRY_WITH_PILL} rounded-xl`
                : "right-2 w-[min(34rem,calc(100vw-2rem))] bottom-[calc(var(--kai-input-bar-h,0px)+84px)] h-[min(42rem,calc(100vh-var(--kai-input-bar-h,0px)-134px))]"
            )}
          >
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-foreground/[0.03] to-transparent"
            />
            {actionError ? (
              <div className="absolute inset-x-0 top-11 z-20 flex items-center justify-between gap-1.5 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-[10.5px] text-destructive">
                <span className="min-w-0 flex-1 truncate">{actionError}</span>
                <button
                  type="button"
                  aria-label={tr("Dismiss")}
                  onClick={() => setActionError(null)}
                  className="shrink-0 rounded p-0.5 hover:text-foreground"
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={9} strokeWidth={2} />
                </button>
              </div>
            ) : null}
            <PanelHeader
              group={active}
              candidates={projects}
              onEnd={() =>
                runGroupAction("Ending the group", () =>
                  endGroupChat(active.id),
                )
              }
              onStopAll={() =>
                runGroupAction("Stopping participants", () =>
                  stopGroupParticipants(active.id),
                )
              }
              expanded={groupExpanded}
              onToggleExpand={() => setGroupExpanded(!groupExpanded)}
              // Minimize hands the slot back to the AI mini window; the
              // group keeps running and its pill re-opens it.
              onClose={() => {
                setOpenGroupId(null);
                closeGroupFromStack();
              }}
            />
            <Transcript group={active} />
            <GroupApprovals group={active} />
            <ActivityStrip group={active} />
            {active.endedAt !== null ? (
              <div className="shrink-0 border-t border-border/60 px-3 py-2 text-center text-[11px] text-muted-foreground">
                {tr("Group ended - participants continue independently. Resume to re-open.")}{" "}</div>
            ) : null}
          </motion.div>
        ) : null}
      </AnimatePresence>
      {/* PILL-VISIBLE derives from the panel's OWN expanded boolean, never
          from chatStore's surface field (2026-11-01: "come back to the
          group project — the collapsed group chat is not there, just a
          gap"). surface==="group" with no group selected is a desync state
          the close paths can leave behind; gating the pill on the surface
          then hid BOTH surfaces (panel needs a group, pill needed the
          surface) — a gap with nothing in it. With !expanded the pill
          self-heals: it paints whenever no group is actually open, and
          opening one re-syncs the surface. Same rule as the AI window: one
          derived boolean drives the window and its pill. */}
      {activeProjectGroups.length > 0 && !expanded ? (
        <GroupListTray
          groups={activeProjectGroups}
          activeId={active?.id ?? null}
          onOpen={(id) => {
            setOpenGroupId(id);
            openGroupToStack();
          }}
          onEnd={(id) => {
            // End (soft-stop participants) THEN delete (transcript gone,
            // pill falls to the next group or disappears entirely). A
            // failed end must surface AND the pill must not strand the
            // group live (SHOULD 9).
            runGroupAction("Ending the group", () =>
              endGroupChat(id).then(() => deleteGroupChat(id)),
            );
          }}
        />
      ) : null}
    </>
  );
}

function PanelHeader({
  group,
  candidates,
  onEnd,
  onStopAll,
  expanded,
  onToggleExpand,
  onClose,
}: {
  group: GroupChat;
  candidates: ProjectSwitcherItem[];
  onEnd: () => void;
  onStopAll: () => void;
  expanded: boolean;
  onToggleExpand: () => void;
  onClose: () => void;
}) {
  const tr = useT();
  // Inline rename (2026-11-01): the auto-name is bounded but the user's
  // own label always beats a generated one. Human-only, like every group
  // mutation; Enter commits, Escape cancels, blur cancels.
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  // Audit M3: resume refusal reason (single-membership) — transient.
  const [resumeRefusal, setResumeRefusal] = useState<string | null>(null);
  return (
    <div className="relative flex h-11 shrink-0 items-center gap-3 border-b border-border/60 px-3">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {/* Expand toggle LEFTMOST (2026-11-14 ask) - minimize stays at the
            far right. Same arrangement as the AI mini window's header. */}
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-5 shrink-0"
          aria-label={expanded ? "Collapse to mini window" : "Expand to panel"}
          title={expanded ? "Collapse to mini window" : "Expand to panel"}
          onClick={onToggleExpand}
        >
          <HugeiconsIcon
            icon={expanded ? ArrowShrink01Icon : ArrowExpand01Icon}
            size={11}
            strokeWidth={1.75}
          />
        </Button>
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted/70 text-muted-foreground">
          <HugeiconsIcon icon={Link01Icon} size={13} strokeWidth={1.75} />
        </span>
        {editingName ? (
          <input
            autoFocus
            value={nameDraft}
            maxLength={120}
            onChange={(e) => setNameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                // Rename rejections (persist failure) reuse the header's
                // dismissal strip — the input still closes, the name retries
                // on the next edit.
                Promise.resolve(renameGroupChat(group.id, nameDraft)).catch(
                  (err: unknown) => {
                    console.error("[Kai-groups] rename failed:", err);
                    setResumeRefusal("Rename failed — try again.");
                  },
                );
                setEditingName(false);
              } else if (e.key === "Escape") {
                setEditingName(false);
              }
            }}
            onBlur={() => setEditingName(false)}
            placeholder={tr("Group name")}
            aria-label={tr("Group name")}
            className="min-w-0 flex-1 rounded-md border border-border/70 bg-background/60 px-1.5 py-0.5 text-[12px] font-medium outline-none focus:border-primary/50"
          />
        ) : (
          <>
            {/* Name shown in BOTH states (2026-11-16): names are short pool
                picks now, so the docked mini window shows the same header
                identity the expanded panel does. Rename available inline in
                both. */}
            <span
              className="min-w-0 truncate text-[12px] font-medium"
              title={group.name}
            >
              <span className="text-muted-foreground/70">
                {group.swarm ? "Swarm: " : "Group: "}
              </span>
              {group.name}
            </span>
            {group.swarm ? (
              <span
                className="shrink-0 whitespace-nowrap rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-[9.5px] font-medium text-primary"
                title={`Swarm chat — persona members have workspace access to ${group.swarm.root}`}
              >
                {tr("Swarm")}{" "}</span>
            ) : null}
            <button
              type="button"
              title={tr("Rename group")}
              aria-label={tr("Rename group")}
              onClick={() => {
                setNameDraft(group.name);
                setEditingName(true);
              }}
              className="shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
            >
              <HugeiconsIcon
                icon={PencilEdit01Icon}
                size={11}
                strokeWidth={1.75}
              />
            </button>
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {group.endedAt !== null ? (
          <span className="flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border/60 px-2.5 text-[10.5px] font-medium text-muted-foreground">
            <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" />
            {tr("Ended")}{" "}</span>
        ) : (
          <ParticipantsMenu
            group={group}
            candidates={candidates}
            onStopOne={(pid) => void stopGroupParticipant(group.id, pid)}
            trigger={(open) => (
              <button
                type="button"
                title={tr("Participants — click to view, invite, stop or remove")}
                aria-label={tr("Participants")}
                aria-expanded={open}
                className={cn(
                  "flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border/60 px-2.5 text-[10.5px] font-medium transition-colors hover:border-foreground/30 hover:text-foreground",
                  open && "border-foreground/30 text-foreground",
                )}
              >
                <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                {group.participants.length} {tr("participant")}{" "}{group.participants.length === 1 ? "" : "s"}
                <HugeiconsIcon
                  icon={ArrowDown01Icon}
                  size={10}
                  strokeWidth={1.75}
                  className={cn(
                    "shrink-0 text-muted-foreground/70 transition-transform",
                    open ? "rotate-0" : "rotate-180",
                  )}
                />
              </button>
            )}
          />
        )}
        {group.coordinator.kind === "agent" && group.endedAt === null ? (
          <span
            className="mr-1 shrink-0 rounded-md bg-primary/10 px-1.5 py-1 text-[10px] font-medium text-primary"
            title={`${group.participants.find((p) => group.coordinator.kind === "agent" && p.projectId === group.coordinator.projectId)?.name ?? "Participant"} coordinates this group`}
          >
            {tr("Delegated")}{" "}</span>
        ) : null}
        {group.endedAt !== null ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 shrink-0 rounded-full border border-border/60 px-2.5 text-[11px]"
              onClick={() => {
                // Audit M3: resume may refuse when every project member now
                // belongs to another live group — surface the reason instead
                // of a silent no-op. SHOULD 9: a resume REJECTION (not just
                // a refusal reason) also surfaces now.
                Promise.resolve(resumeGroupChat(group.id))
                  .then((ok) => {
                    if (!ok) setResumeRefusal(lastGroupRefusal());
                  })
                  .catch((e: unknown) => {
                    console.error("[Kai-groups] resume failed:", e);
                    setResumeRefusal("Resume failed — try again.");
                  });
              }}
          >
            {tr("Resume")}{" "}</Button>
        ) : (
          <>
            <GroupAutoApproveToggle group={group} />
            <CoordinatorMenu group={group} />
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6 shrink-0 rounded-full border border-border/60 text-muted-foreground"
              title={tr("Stop every busy participant agent now")}
              aria-label={tr("Stop every busy participant agent now")}
              onClick={onStopAll}
            >
              <HugeiconsIcon icon={StopIcon} size={11} strokeWidth={1.75} />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6 shrink-0 rounded-full border border-border/60 text-muted-foreground"
              title={tr("End group chat - every agent keeps running as before")}
              aria-label={tr("End group chat")}
              onClick={onEnd}
            >
              <HugeiconsIcon icon={Logout03Icon} size={12} strokeWidth={1.75} />
            </Button>
          </>
        )}
        {/* Minimize ( _ ) at the FAR RIGHT, NOT close: hands the expanded
            slot back to the AI mini window but the group keeps running — the
            tray pill at the bottom of the gutter re-opens it. Ending the
            group lives on the collapsed pill's ✕ (and the End button). */}
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-5"
          aria-label={tr("Minimize group chat")}
          title={tr("Minimize — the group keeps running in its pill")}
          onClick={onClose}
        >
          <HugeiconsIcon icon={MinusSignIcon} size={11} strokeWidth={1.75} />
        </Button>
      </div>
      {resumeRefusal ? (
        <div className="absolute inset-x-0 top-full z-10 flex items-start justify-center gap-1.5 border-b border-border/60 bg-muted/95 px-3 py-1.5 text-[10.5px] text-muted-foreground">
          <span className="max-w-full truncate">{resumeRefusal}</span>
          <button
            type="button"
            aria-label={tr("Dismiss")}
            className="shrink-0 rounded p-0.5 hover:text-foreground"
            onClick={() => setResumeRefusal(null)}
          >
            <HugeiconsIcon icon={Cancel01Icon} size={9} strokeWidth={2} />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Group auto-allow toggle — twin of the AI input bar's AutoApproveToggle
 *  (same Ask/Allow labels, same emerald dot) but scoped to THIS group's
 *  PERSONA approvals. Project participants are deliberately untouched:
 *  their own sessions' bridges decide with their per-chat setting. */
function GroupAutoApproveToggle({ group }: { group: GroupChat }) {
  const on = group.autoApprove === true;
  return (
    <button
      type="button"
      onClick={() => void setGroupAutoApprove(group.id, !on)}
      title={
        on
          ? "Auto-allow for this group: persona tool calls run without asking. Elevated commands, screen capture, and signed commits still ask. Project participants keep their own chat's setting."
          : "Ask before every persona tool call — click to auto-allow for this group"
      }
      className="flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border/60 px-2.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:text-foreground"
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          on ? "bg-emerald-500" : "bg-muted-foreground/50",
        )}
      />
      {on ? "Allow" : "Ask"}
    </button>
  );
}

export function ParticipantDot({
  participant,
  groupId,
}: {
  participant: GroupParticipant;
  groupId: string;
}) {
  const status = isPersonaParticipantId(participant.projectId)
    ? participantActivity(participant.sessionId, groupId) === "working"
      ? "streaming"
      : participantActivity(participant.sessionId, groupId) === "approval"
        ? "awaiting-approval"
        : "idle"
    : getProjectAgentStatus(participant.projectId);
  return (
    <span
      title={`${participant.name}: ${status}`}
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        status === "streaming" || status === "thinking"
          ? "bg-emerald-500 animate-pulse"
          : status === "awaiting-approval"
            ? "bg-amber-500"
            : status === "error"
              ? "bg-destructive"
              : "bg-muted-foreground/40",
      )}
    />
  );
}

/**
 * PER-PARTICIPANT TINT (2026-11-14 ask): each agent gets a stable accent
 * color so replies are distinguishable at a glance. The palette is the
 * theme's own hue tokens (Tailwind utilities like `text-red-500` — literal
 * strings, compiled; NEVER interpolated, or Tailwind purges them). The
 * hash is over the participant's projectId, so a project keeps its color
 * across groups and restarts.
 */
const PARTICIPANT_TINTS = [
  { name: "blue", text: "text-blue-600 dark:text-blue-400", border: "border-l-blue-500/60", bg: "bg-blue-500/[0.05]", dot: "bg-blue-500" },
  { name: "violet", text: "text-violet-600 dark:text-violet-400", border: "border-l-violet-500/60", bg: "bg-violet-500/[0.05]", dot: "bg-violet-500" },
  { name: "emerald", text: "text-emerald-600 dark:text-emerald-400", border: "border-l-emerald-500/60", bg: "bg-emerald-500/[0.05]", dot: "bg-emerald-500" },
  { name: "amber", text: "text-amber-600 dark:text-amber-400", border: "border-l-amber-500/60", bg: "bg-amber-500/[0.05]", dot: "bg-amber-500" },
  { name: "rose", text: "text-rose-600 dark:text-rose-400", border: "border-l-rose-500/60", bg: "bg-rose-500/[0.05]", dot: "bg-rose-500" },
  { name: "cyan", text: "text-cyan-600 dark:text-cyan-400", border: "border-l-cyan-500/60", bg: "bg-cyan-500/[0.05]", dot: "bg-cyan-500" },
  { name: "orange", text: "text-orange-600 dark:text-orange-400", border: "border-l-orange-500/60", bg: "bg-orange-500/[0.05]", dot: "bg-orange-500" },
  { name: "fuchsia", text: "text-fuchsia-600 dark:text-fuchsia-400", border: "border-l-fuchsia-500/60", bg: "bg-fuchsia-500/[0.05]", dot: "bg-fuchsia-500" },
] as const;

/** Deterministic FNV-1a over the projectId — same project, same tint,
 *  across groups and app runs. */
function tintForProject(projectId: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < projectId.length; i++) {
    h ^= projectId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return PARTICIPANT_TINTS[h % PARTICIPANT_TINTS.length];
}

function Transcript({ group }: { group: GroupChat }) {
  const tr = useT();
  const version = useSyncExternalStore(
    subscribeGroupChats,
    getGroupStoreVersion,
    getGroupStoreVersion,
  );
  // Re-read the group each version bump — messages arrays are replaced.
  const live = useMemo(() => getGroup(group.id) ?? group, [group.id, version]);
  // AUTO-SCROLL (2026-11-01): the SAME stick-to-bottom machinery the main
  // AI chat uses (Conversation/ConversationContent/ConversationScrollButton
  // — StickToBottom under the hood), so the group transcript follows new
  // messages while the user is at the bottom and shows the catch-up arrow
  // when they scroll up — instead of the plain div that never auto-scrolled.
  const scrollCtx = useRef<StickToBottomContext | null>(null);
  // Transcript-scoped zoom style (same shared preference as the panel's
  // installChatZoomShortcuts): scales ALL transcript content by one ratio.
  const chatFontZoomStyle = useChatFontSize().rootStyle;
  // A NEW message from the USER always jumps to the bottom (their own send
  // must be visible — same rule as the main chat). Agent/system messages
  // just grow the bottom and follow via the stick-to-bottom lock — the
  // 2026-11-02 audit SHOULD 5 fix: force-scrolling on `from === "agent"`
  // yanked the user out of any manual scroll-up whenever a participant
  // replied, contradicting the comment above. Stick-to-bottom already
  // follows agent traffic WHEN the user is at the bottom.
  const prevCountRef = useRef(live.messages.length);
  useEffect(() => {
    if (live.messages.length > prevCountRef.current) {
      const newest = live.messages[live.messages.length - 1];
      if (newest && newest.from === "user") {
        // instant - spring re-triggered by streamed updates visibly slides
        scrollCtx.current?.scrollToBottom({ animation: "instant" });
      }
    }
    prevCountRef.current = live.messages.length;
  }, [live.messages]);
  const nameFor = useCallback(
    (projectId: string) => {
      const p = live.participants.find((x) => x.projectId === projectId);
      // "Persona (Project)" — same identity the participants dropdown shows
      // (2026-11-17 ask), so the sender label matches the roster.
      return p ? participantDisplayName(p) : projectId;
    },
    [live],
  );
  return (
    <Conversation contextRef={scrollCtx}>
      {/* SYMMETRIC CHAT ZOOM (2026-11-18): zoom the TRANSCRIPT, not the
          panel root — code blocks, prose and labels scale by ONE ratio
          (fixed text-[11.5px]/[12px] utilities and all), while the panel
          header, composer and strips keep their fixed size. */}
      <ConversationContent
        className="gap-3 px-4 py-4"
        style={chatFontZoomStyle}
      >
        {live.messages.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
            <span className="mb-3 flex size-10 items-center justify-center rounded-xl bg-muted/50 text-muted-foreground/70">
              <HugeiconsIcon icon={Link01Icon} size={20} strokeWidth={1.5} />
            </span>
            <span className="text-[12px] font-medium text-foreground/80">
              {tr("Coordinate your projects together")}{" "}</span>
            <span className="mt-1 max-w-64 text-[11px] leading-relaxed text-muted-foreground">
              {tr("Send a message and each project's agent receives it in its own session.")}{" "}</span>
          </div>
        ) : (
          live.messages.map((m) =>
            m.from === "system" ? (
              <div
                key={m.id}
                className="px-1 text-center text-[10px] italic text-muted-foreground/70"
              >
                {m.text}
              </div>
            ) : (
              <div
                key={m.id}
                // Main chat layout (message.tsx): user bubbles right-aligned
                // and capped at 85%, participant replies full-width — the same
                // shape the normal AI chat uses, at any panel width.
                className={cn(
                  "flex flex-col gap-0.5",
                  m.from === "user" && "ml-auto max-w-[85%]",
                )}
                data-msg-author={
                  m.from === "user" ? "You" : nameFor(m.projectId)
                }
              >
                <div
                  className={cn(
                    "flex items-center gap-1.5 text-[10px] text-muted-foreground",
                    m.from === "user" && "justify-end",
                  )}
                >
                  {m.from === "agent" ? (
                    // Author dot in the participant's tint — instant visual
                    // grouping of each agent's messages on quick look.
                    <span
                      aria-hidden
                      className={cn("size-1.5 shrink-0 rounded-full", tintForProject(m.projectId).dot)}
                    />
                  ) : null}
                  <span
                    className={cn(
                      "font-medium",
                      m.from === "user"
                        ? "text-foreground"
                        : // Tinted author name: the strongest at-a-glance cue.
                          tintForProject(m.projectId).text,
                    )}
                  >
                    {m.from === "user" ? "You" : nameFor(m.projectId)}
                  </span>
                  <span>
                    {m.from === "user"
                      ? m.projectId === "all"
                        ? "→ all"
                        : `→ ${nameFor(m.projectId)}`
                      : "replied"}
                  </span>
                </div>
                {m.from === "agent" ? (
                  // Tinted wrapper (2026-11-14): a colored left border +
                  // faint per-agent fill. GroupMessageBody stays untouched
                  // (it's memoized with a pinned call shape) - the tint is
                  // the parent's className so each agent's replies group
                  // visually on quick look.
                  <div
                    className={cn(
                      "rounded-lg border-l-2",
                      tintForProject(m.projectId).border,
                      tintForProject(m.projectId).bg,
                    )}
                  >
                    <GroupMessageBody text={m.text} from={m.from} />
                  </div>
                ) : (
                  <GroupMessageBody text={m.text} from={m.from} />
                )}
              </div>
            ),
          )
        )}
      </ConversationContent>
      <ConversationScrollButton />
    </Conversation>
  );
}

/**
 * UNIFIED approval section: the SAME rich card the regular AI chat renders
 * (AiToolApproval), fed from every group participant source:
 *   - personas (headless runs paused in groupChatStore) and
 *   - background project sessions (approval parts in their live chats,
 *     decided via respondToApprovalStandalone - the audited, latched
 *     standalone responder built for background-project approvals).
 * The foreground session's approvals stay inline in the AI chat (suppressed
 * here - double cards would double-answer). Queue chips render for
 * multi-approval steps exactly like the regular chat. Proxy cards carry a
 * "requested by <name>" subtitle and no edit affordance (edited-shell
 * approve injects into the FOREGROUND terminal - wrong project for a proxy).
 * Version-driven off BOTH the group store (persona registry) and the
 * session-meta store (background approvals land in chat history).
 */
function GroupApprovals({ group }: { group: GroupChat }) {
  const version = useSyncExternalStore(
    subscribeGroupChats,
    getGroupStoreVersion,
    getGroupStoreVersion,
  );
  // PERF (2026-11-24): sum only THIS group's participant session versions
  // rather than subscribing to the global counter, so unrelated projects
  // streaming in other tabs/Workspaces cards never re-render GroupApprovals.
  const getParticipantMetaSum = useCallback(() => {
    let sum = 0;
    for (const p of group.participants) {
      if (p.sessionId) sum += getSessionMetaVersionFor(p.sessionId);
    }
    return sum;
  }, [group.participants]);
  const metaVersion = useSyncExternalStore(
    subscribeSessionAgentMeta,
    getParticipantMetaSum,
    getParticipantMetaSum,
  );
  const foregroundSessionId = useChatStore((s) => s.activeSessionId);
  const pending = useMemo(
    () =>
      unifiedGroupApprovals({
        personaApprovals: getPersonaApprovals(),
        participants: group.participants.map((p) => ({
          name: p.name,
          sessionId: p.sessionId,
        })),
        foregroundSessionId,
      }).filter((a) => a.groupId === null || a.groupId === group.id),
    [group, foregroundSessionId, version, metaVersion],
  );
  if (pending.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-t border-border/60 px-3 py-2">
      {pending.map((a, i) => (
        <AiToolApproval
          key={a.id}
          part={{
            type: `tool-${a.toolName}`,
            toolCallId: a.id,
            state: "approval-requested",
            input: a.input ?? {},
            approval: { id: a.id },
          }}
          toolName={a.toolName}
          onRespond={(approved) => respondUnifiedApproval(a, approved)}
          queue={
            pending.length > 1
              ? { queued: false, position: i + 1, total: pending.length }
              : null
          }
          proxy={{
            requester: a.requester,
            // SWARM (2026-12-01 review): a swarm persona's writes land in
            // its ISOLATED COPY of the host project (applied to the real
            // repo only by the lead, user-approved) — "no project" would
            // understate the grant on the card.
            context:
              a.source === "group-persona"
                ? group.swarm
                  ? `persona \u00B7 swarm copy of ${group.swarm.root}`
                  : "persona \u00B7 no project"
                : undefined,
          }}
        />
      ))}
    </div>
  );
}

/** One group message bubble: renders a leading <quote author="..."> block as
 *  a reply-quote preview (accent bar + author + excerpt) when present - the
 *  same wire shape the regular composer emits. */
const GroupMessageBody = memo(function GroupMessageBody({
  text,
  from,
}: {
  text: string;
  from: GroupMessage["from"];
}) {
  // Agent lines render UNFENCED: fence markers are a model-context trust
  // device, never content — a model that echoed the wrapper it was taught
  // must not paint raw markers into the group UI, and PERSISTED history
  // (written before the store's production sites stripped at the source)
  // is cleaned here too. User text renders exactly as typed.
  const raw = from === "agent" ? unfence(text) : text;
  const parsed = splitQuoteBlock(raw);
  const body = parsed ? parsed.rest : raw;
  return (
    <div
      className={cn(
        "rounded-lg border px-2.5 py-1.5",
        // FILL (2026-11-01 report: "responses from agents all have black
        // background, in AI chat it's rendered with gray"): the app-base
        // token is near-black; the panel is bg-card (gray). The main
        // chat renders assistant text with NO fill on that gray — the group
        // bubble must not paint the near-black base over it. Transparent =
        // the panel gray shows through exactly like the AI chat; the border
        // keeps per-agent separation the main chat doesn't need.
        from === "user"
          ? "border-border/60 bg-muted/40"
          : "border-border/60 bg-transparent",
      )}
    >
      {parsed ? (
        <div className="mb-1.5 flex items-start gap-1.5 rounded-md border-l-2 border-primary/60 bg-muted/50 px-2 py-1">
          <HugeiconsIcon
            icon={LeftToRightBlockQuoteIcon}
            size={10}
            strokeWidth={1.75}
            className="mt-0.5 shrink-0 text-primary/70"
          />
          <div className="min-w-0 flex-1">
            <span className="text-[10px] font-semibold text-primary/90">
              {parsed.author}
            </span>
            <span className="ml-1.5 text-[10px] text-muted-foreground line-clamp-2">
              {quoteExcerpt(parsed.quoteText)}
            </span>
          </div>
        </div>
      ) : null}
      {body ? (
        // The SAME markdown renderer the main AI chat uses for assistant
        // text (MessageResponse → Streamdown with the MarkdownCode +
        // ChatTable components): agent replies in the group are markdown —
        // headings, lists, code fences, tables — and must render exactly
        // like the main chat, not as pre-wrapped raw text.
        <MessageResponse>{body}</MessageResponse>
      ) : null}
    </div>
  );
  // MEMO (2026-11-02 audit SHOULD 6): the transcript renders EVERY message
  // on every store-version bump — and the version fires on participant
  // status changes, not just message adds. Markdown parsing is not free;
  // unchanged messages (stable string props) must not re-parse.
});

/**
 * Live per-participant presence, rendered between transcript and composer:
 * who is working (typing dots), who is waiting on an approval, whose
 * message queued behind a busy run, and who stopped on an error. Driven by
 * chatStore's session-meta version (fires on every status transition) plus
 * the group-store version (queue changes also notify).
 */
function ActivityStrip({ group }: { group: GroupChat }) {
  const tr = useT();
  // Real version snapshot: the old constant (() => 0) NEVER notified React,
  // so the strip only refreshed by accident of parent re-renders. The group
  // store version joins it: persona busy/queue changes bump THAT signal.
  useSyncExternalStore(
    subscribeSessionAgentMeta,
    getSessionMetaVersion,
    getSessionMetaVersion,
  );
  useSyncExternalStore(
    subscribeGroupChats,
    getGroupStoreVersion,
    getGroupStoreVersion,
  );
  if (group.endedAt !== null) return null;
  const live = group.participants
    .map((p) => ({ p, act: participantActivity(p.sessionId, group.id) }))
    .filter((x) => x.act !== "idle");
  if (live.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/40 px-4 py-1.5 text-[10.5px] text-muted-foreground">
      {live.map(({ p, act }) => (
        <span key={p.projectId} className="flex min-w-0 items-center gap-1.5">
          {act === "working" ? (
            <>
              <TypingDots />
              <span className="truncate font-medium text-foreground/80">
                {p.name}
              </span>
              <span>{tr("is working…")}</span>
            </>
          ) : act === "approval" ? (
            <>
              <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-amber-500" />
              <span className="truncate font-medium text-foreground/80">
                {p.name}
              </span>
              <span>{tr("needs your approval")}</span>
            </>
          ) : act === "queued" ? (
            <>
              <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/50" />
              <span className="truncate font-medium text-foreground/80">
                {p.name}
              </span>
              <span>{tr("queued (busy)")}</span>
            </>
          ) : (
            <>
              <span className="size-1.5 shrink-0 rounded-full bg-destructive" />
              <span className="truncate font-medium text-foreground/80">
                {p.name}
              </span>
              <span>{tr("stopped on error")}</span>
            </>
          )}
        </span>
      ))}
    </div>
  );
}

/** Three bouncing dots — the chat-app "typing" affordance. Pure CSS (the
 *  shared .kai-typing-dots keyframe in globals.css): no JS animation loop. */
function TypingDots() {
  return (
    <span
      className="kai-typing-dots flex shrink-0 items-center gap-0.5 text-foreground/60"
      aria-hidden
    >
      <span />
      <span />
      <span />
    </span>
  );
}

// 2026-11-26 group-input unification: the panel no longer renders its own
// Composer strip - while a group owns the right-gutter slot, the main
// AiInputBar at the bottom routes submits, @-mentions, quotes, and voice
// directly to this group. resolveGroupMentionTarget lives in ../lib/groupMention
// and is re-exported above for existing consumers/tests.

function GroupListTray({
  groups,
  activeId,
  onOpen,
  onEnd,
}: {
  groups: GroupChat[];
  activeId: string | null;
  onOpen: (id: string) => void;
  /** END + DELETE the named group (the pill's ✕): the group is torn down,
   *  its transcript removed, and the pill falls back to the next group or
   *  disappears. Lives HERE because the tray is the group's collapsed
   *  surface — minimizing the panel never deletes anything. */
  onEnd: (id: string) => void | Promise<void>;
}) {
  const tr = useT();
  // ONE pill for the whole gutter: it names the most recent live group and
  // WIDTH STRETCH (2026-11-14 ask): while the AI window above is EXPANDED,
  // this pill anchors to the expanded geometry's left edge instead of the
  // fixed mini-window width - the collapsed pill spans the same width as
  // the window above it. Hooks must run before the early returns below.
  const stretchBelowExpanded = useChatStore(
    (s) => s.mini.open && s.mini.expanded,
  );
  // ONE pill for the whole gutter: it names the most recent live group and
  // expands whichever group it names. While a group is expanded it is the
  // panel, not the pill - so with a group owning the slot the pill is hidden
  // entirely (App renders the AI pill instead).
  // ENDED groups do NOT paint the pill (2026-10-31 regression report: "when
  //  I close chat on X the collapsed pill is still there"): the old
  //  any-group fallback kept a just-ended group advertising itself on every
  //  project in it. Resume is an explicit re-entry (picker/status bar), not
  //  an always-on pill.
  if (activeId !== null) return null;
  const g = groups.find((x) => x.endedAt === null);
  if (!g) return null;
  return (
    <div
      data-group-pill
      className={cn(
        // Twin of the AI pill: same width as the mini window stack, sits at
        // the bottom of the right gutter below the AI window/pill.
        "fixed z-40 flex h-8 items-center gap-1.5 rounded-lg border border-border/60 bg-card px-2.5",
        "text-[11px] text-muted-foreground shadow-md transition-colors hover:bg-accent hover:text-foreground",
        "right-2 bottom-[calc(var(--kai-input-bar-h,0px)+42px)]",
        stretchBelowExpanded
          ? "left-[calc(var(--kai-workspace-left,0px)+8px)]"
          : "w-[min(34rem,calc(100vw-2rem))]",
      )}
    >
      <button
        type="button"
        onClick={() => onOpen(g.id)}
        title={tr("Open group chat")}
        className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch text-left"
      >
        <HugeiconsIcon
          icon={Link01Icon}
          size={12}
          strokeWidth={1.75}
          className="shrink-0 text-muted-foreground"
        />
        <span className="truncate">
          {g.swarm ? "Swarm: " : "Group: "}
          {g.name}
        </span>
      </button>
      {/* Small ✕ on the pill's right edge: ends AND deletes the group —
          the true close the panel's minimize is not. Confirmation-free by
          design (matching the panel's End button), but scoped to THIS
          click: the pill body is a separate button, so opening still
          needs a deliberate click on the name. */}
      <button
        type="button"
        aria-label={tr("End and close group chat")}
        title={tr("End & close this group chat")}
        onClick={(e) => {
          e.stopPropagation();
          void onEnd(g.id);
        }}
        className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-accent hover:text-destructive"
      >
        <HugeiconsIcon icon={Cancel01Icon} size={10} strokeWidth={2} />
      </button>
    </div>
  );
}

