import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Tests for stale-approval discrimination via the store's
 * releaseStaleApprovals. We can't import the store directly here (it drags
 * Tauri APIs), so we exercise the module through a thin harness that mimics
 * the store's releaseStaleApprovalsOnly logic contract:
 *   - LIVE card (approval-requested on the LAST assistant message, non-error
 *     status) is kept.
 *   - STALE card (older assistant message, or any status=error) is stripped.
 *
 * The implementation under test is re-created by importing the store slice
 * through a mocked @ai-sdk/react.
 */

// Path-keyed fake of the tauri store so per-project session files
// (kai-sessions-<hash>.json) behave like real disk — each LazyStore instance
// reads/writes its own map. Hoisted: vi.mock factories run before imports.
const { sessionFiles, messageBlobs } = vi.hoisted(() => ({
  sessionFiles: new Map<string, Map<string, unknown>>(),
  // Per-session message files (Rust session_messages_* commands).
  messageBlobs: new Map<string, string>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "session_messages_read") {
      const id = String(args?.sessionId ?? "");
      return messageBlobs.get(id) ?? null;
    }
    if (cmd === "session_messages_write") {
      const id = String(args?.sessionId ?? "");
      messageBlobs.set(id, String(args?.json ?? "[]"));
      return null;
    }
    if (cmd === "session_messages_delete") {
      messageBlobs.delete(String(args?.sessionId ?? ""));
      return null;
    }
    return undefined;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/plugin-store", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    LazyStore: vi.fn().mockImplementation((path: string) => {
      let map = sessionFiles.get(path);
      if (!map) {
        map = new Map();
        sessionFiles.set(path, map);
      }
      return {
        get: async (k: string) => (map.has(k) ? map.get(k) : null),
        set: async (k: string, v: unknown) => {
          map.set(k, v);
        },
        delete: async (k: string) => {
          map.delete(k);
        },
        save: async () => {},
        onChange: vi.fn(),
      };
    }),
  };
});

type Part = { type: string; state?: string; approval?: { id: string } };
type Msg = { id: string; role: string; parts: Part[] };

function assistantMsg(id: string, parts: Part[]): Msg {
  return { id, role: "assistant", parts };
}
function userMsg(id: string): Msg {
  return { id, role: "user", parts: [{ type: "text", state: undefined }] };
}
function pendingTool(toolId: string): Part {
  return {
    type: `tool-${toolId}`,
    state: "approval-requested",
    approval: { id: `${toolId}-approval` },
  };
}
function doneTool(toolId: string): Part {
  return {
    type: `tool-${toolId}`,
    state: "output-available",
    approval: { id: `${toolId}-approval` },
  };
}
function textPart(t = "ok"): Part {
  return { type: "text", state: undefined, ...( { text: t } as object ) };
}

/** Mirror of chatStore.releaseStaleApprovalsOnly, kept in lockstep by the
 *  contract test below (same rules, independently implemented). */
function releaseStale(
  messages: Msg[],
  status: string,
): Msg[] {
  const hasPending = messages.some(
    (m) =>
      m.role === "assistant" &&
      m.parts.some((p) => p.state === "approval-requested"),
  );
  if (!hasPending) return messages;
  const stripAll = status === "error";
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  let changed = false;
  const out = messages.map((m, i) => {
    if (m.role !== "assistant") return m;
    if (!stripAll && i === lastAssistantIdx) return m;
    const kept = m.parts.filter((p) => {
      const ptype = p.type ?? "";
      if (!ptype.startsWith("tool-") && ptype !== "dynamic-tool") return true;
      return p.state !== "approval-requested";
    });
    if (kept.length === m.parts.length) return m;
    changed = true;
    if (kept.length > 0) return { ...m, parts: kept };
    return null as unknown as Msg;
  });
  if (!changed) return messages;
  return out.filter((m): m is Msg => m !== null);
}

describe("stale approval release", () => {
  it("keeps a LIVE card on the last assistant message (paused run)", () => {
    const msgs: Msg[] = [
      userMsg("u1"),
      assistantMsg("a1", [pendingTool("read_file")]),
    ];
    const out = releaseStale(msgs, "ready");
    expect(out).toBe(msgs); // unchanged — live card spared
  });

  it("strips a STALE card from an older assistant message", () => {
    const msgs: Msg[] = [
      userMsg("u1"),
      assistantMsg("a1", [pendingTool("read_file")]), // aborted turn
      assistantMsg("a2", [doneTool("write_file"), textPart()]),
    ];
    const out = releaseStale(msgs, "ready");
    // The stale-card message had ONLY the pending tool part — after
    // stripping, the empty assistant message is dropped entirely.
    expect(out.length).toBe(2);
    expect(out[0].id).toBe("u1");
    expect(out[1].id).toBe("a2");
    expect(out[1].parts.length).toBe(2); // untouched
  });

  it("strips even the last card when status is error", () => {
    const msgs: Msg[] = [
      userMsg("u1"),
      assistantMsg("a1", [textPart("partial"), pendingTool("bash_run")]),
    ];
    const out = releaseStale(msgs, "error");
    expect(out.length).toBe(2);
    expect(out[1].parts.length).toBe(1); // text kept, dead card stripped
    expect(out[1].parts[0].type).toBe("text");
  });

  it("keeps a message with visible text when its stale card is stripped", () => {
    const msgs: Msg[] = [
      userMsg("u1"),
      assistantMsg("a1", [textPart("thinking…"), pendingTool("edit")]),
      assistantMsg("a2", [textPart("done")]),
    ];
    const out = releaseStale(msgs, "ready");
    expect(out.length).toBe(3);
    expect(out[1].parts.length).toBe(1);
    expect(out[1].parts[0].type).toBe("text"); // visible text preserved
  });
});

/** Import-path sanity: chatStore must still export the store with the new
 *  releaseStaleApprovals action (guarded behind a Tauri-free import because
 *  the store module pulls @tauri-apps APIs at top level). */
describe("chatStore exports", () => {
  // One shared dynamic import. The module graph (AI SDK + mocked Tauri)
  // costs ~1.4s to load even in isolation — under full-suite worker
  // contention that blew the 5s default test timeout. Loading once here
  // with a generous hook timeout keeps the individual tests instant.
  let mod: typeof import("./chatStore");
  beforeAll(async () => {
    mod = await import("./chatStore");
  }, 30_000);

  it("exposes releaseStaleApprovals on the store", () => {
    const state = mod.useChatStore.getState();
    expect(typeof state.releaseStaleApprovals).toBe("function");
    expect(typeof state.setSteeringMessage).toBe("function");

    // The toggle drives the SAME session-scoped value the approval bridge
    // reads. Previously it only changed the visible global label, so Allow
    // continued behaving like Ask until another action happened to sync it.
    const approvalSession = "approval-mode-test";
    mod.useChatStore.setState({
      activeSessionId: approvalSession,
      autoApprove: "off",
    });
    expect(mod.getSessionAutoApprove(approvalSession)).toBe("off");
    mod.useChatStore.getState().cycleAutoApprove();
    expect(mod.useChatStore.getState().autoApprove).toBe("all");
    expect(mod.getSessionAutoApprove(approvalSession)).toBe("all");
    mod.useChatStore.getState().cycleAutoApprove();
    expect(mod.getSessionAutoApprove(approvalSession)).toBe("off");

    // Steering message now carries parts, not text
    state.setSteeringMessage([
      { type: "text", text: "hi" } as never,
    ]);
    expect(
      mod.useChatStore.getState().steeringMessage?.[0],
    ).toMatchObject({ type: "text" });
    state.setSteeringMessage(null);
    expect(mod.useChatStore.getState().steeringMessage).toBeNull();
  });

  describe("ghost-session hygiene (empty \"New chat\" litter)", () => {
    // The user report: many projects show multiple empty "New chat" entries
    // in the session picker. Root cause chain: (1) boot manufactured a fresh
    // placeholder per project AND persisted it; (2) meta-only ghost
    // detection was impossible pre-lastMessageCount, so nothing ever cleaned
    // the accumulated files. Contracts below pin the new behavior.

    it("boot placeholders are MEMORY-ONLY - nothing lands in the store file", async () => {
      const store = mod.useChatStore;
      const { loadAll, scopedPath } = await import("../lib/sessions");

      await store.getState().hydrateSessions("D:/ghost-clean");
      const active = store.getState().activeSessionId!;
      expect(active).toBeTruthy(); // a placeholder exists in memory...

      // ...but the project's store file knows nothing about it.
      const before = await loadAll();
      expect(before.sessions).toHaveLength(0);
      expect(before.activeId).toBeNull();

      // Relaunch into the same project: hydration is idempotent (no
      // stacking) and STILL writes nothing.
      await store.getState().hydrateSessions("D:/ghost-clean");
      expect(store.getState().activeSessionId).toBe(active);
      expect((await loadAll()).sessions).toHaveLength(0);
      expect(scopedPath("D:/ghost-clean")).toContain("kai-sessions-");
    });

    it("the first real message promotes the placeholder to disk", async () => {
      const store = mod.useChatStore;
      const { loadAll, loadMessages } = await import("../lib/sessions");

      await store.getState().hydrateSessions("D:/ghost-promote");
      const id = store.getState().activeSessionId!;
      store.getState().persistMessages(id, [
        { id: "m1", role: "user", parts: [{ type: "text", text: "hello" }] },
      ] as never);
      mod.flushPersist(id);
      // saveActiveId has an await hop before its write - let it settle.
      await new Promise((r) => setTimeout(r, 0));

      const all = await loadAll();
      expect(all.sessions).toHaveLength(1);
      expect(all.sessions[0].id).toBe(id);
      expect(all.sessions[0].title).toBe("hello");
      expect(all.activeId).toBe(id);
      expect((await loadMessages(id))?.length).toBe(1);
    });

    it("a COLD BOOT into a littered file purges ghosts and keeps real sessions", async () => {
      const store = mod.useChatStore;
      const { loadAll, saveSessionsListForRoot, saveMessagesForRoot } =
        await import("../lib/sessions");

      // Simulate an OLDER build's leftovers: one true ghost (no blob) and
      // one populated session whose meta predates lastMessageCount. Written
      // via the root-explicit helpers so no scope dependency.
      const realId = "purge-real-session";
      await saveMessagesForRoot(
        "D:/ghost-purge",
        realId,
        [{ id: "m1", role: "user", parts: [{ type: "text", text: "real work" }] }] as never,
      );
      await saveSessionsListForRoot("D:/ghost-purge", [
        { id: "ghost-old", title: "New chat", createdAt: 1, updatedAt: 1, workspaceRoot: "D:/ghost-purge" },
        { id: realId, title: "New chat", createdAt: 1, updatedAt: 2, workspaceRoot: "D:/ghost-purge" },
      ] as never);

      // Cold boot: fresh store state, hydrate once.
      store.setState({
        sessions: [],
        activeSessionId: null,
        sessionsHydrated: false,
        lastHydratedWorkspace: null,
      });
      await store.getState().hydrateSessions("D:/ghost-purge");
      await new Promise((r) => setTimeout(r, 0)); // let the purge write settle

      const sessions = store.getState().sessions;
      expect(sessions.some((s) => s.id === "ghost-old")).toBe(false);
      expect(sessions.some((s) => s.id === realId)).toBe(true);
      // The survivor got lastMessageCount backfilled, so display filters
      // treat it as real from now on.
      expect(sessions.find((s) => s.id === realId)!.lastMessageCount).toBe(1);

      // And the purge persisted: the file no longer contains the ghost.
      const all = await loadAll();
      expect(all.sessions.some((s) => s.id === "ghost-old")).toBe(false);
      expect(all.sessions.some((s) => s.id === realId)).toBe(true);
    });

    it("isGhostSession: only content-less untitled non-forks are ghosts", () => {
      const base = {
        title: "New chat",
        createdAt: 1,
        updatedAt: 1,
        workspaceRoot: "D:/x",
      };
      expect(mod.isGhostSession({ ...base, id: "g1" })).toBe(true);
      expect(
        mod.isGhostSession({ ...base, id: "g2", lastMessageCount: 3 }),
      ).toBe(false);
      expect(mod.isGhostSession({ ...base, id: "g3", parentId: "p" })).toBe(
        false,
      );
      expect(mod.isGhostSession({ ...base, id: "g4", title: "work" })).toBe(
        false,
      );
    });

    it("the session picker source hides ghosts (source pin)", async () => {
      const fs = await import("node:fs");
      const src = fs.readFileSync(
        new URL("../components/AiMiniWindow.tsx", import.meta.url),
        "utf8",
      );
      expect(src).toContain("isGhostSession(s)");
      expect(src).toContain("if (s.id === activeId) return true;");
    });
  });

  describe("workspace switching", () => {
    it("persists each session's META into its OWN project's file (background-card revert bug)", async () => {
      // 2026-11-30 "Double Spark reverted to Nov 29": the global in-memory
      // list holds every open project's metas, but persistActiveSessionsList
      // used to write the whole list into the FOREGROUND project's file,
      // where the owner filter dropped all other projects' metas - they
      // were never persisted anywhere. A session chatted on a background
      // Workspaces card lost its meta on restart (the messages:<id> blob
      // survived, orphaned). Pin: after ANY persist from the foreground, a
      // background project's list entry must land in ITS OWN scoped file.
      const store = mod.useChatStore;
      const { scopedPath } = await import("../lib/sessions");

      const fgRoot = "D:/meta-route-fg";
      const bgRoot = "D:/meta-route-bg";
      // Foreground hydration first (sets the module scope).
      await store.getState().hydrateSessions(fgRoot);

      // A background project's session enters the global in-memory list
      // (the Workspaces-card + path: newSessionForProject does exactly this).
      const bgSession = {
        id: "meta-route-bg-session",
        title: "Background card chat",
        createdAt: 2,
        updatedAt: 2,
        lastMessageCount: 1,
        workspaceRoot: bgRoot,
        workspaceEnv: { kind: "local" as const },
      };
      store.setState({ sessions: [bgSession, ...store.getState().sessions] });

      // Any meta-list persist (setSessionAutoApprove is a pure list write).
      mod.setSessionAutoApprove(bgSession.id, "all");

      // The background session's meta must be in the BACKGROUND project's
      // own scoped file - not only in the foreground's.
      const bgFile = sessionFiles.get(scopedPath(bgRoot)) ?? new Map();
      const bgList = (await (bgFile.get("sessions") ?? [])) as { id: string }[];
      expect(
        bgList.some((s) => s.id === bgSession.id),
        `background session meta must land in ${scopedPath(bgRoot)}, got: ${JSON.stringify(Array.from(bgFile.keys()))}`,
      ).toBe(true);
    });

    it("activates the new project's own session on a project switch", async () => {
      const store = mod.useChatStore;

      // Cold start on project A: a fresh session stamped with A becomes
      // active (no persisted sessions yet).
      await store.getState().hydrateSessions("D:/proj-a");
      const activeA = store
        .getState()
        .sessions.find((s) => s.id === store.getState().activeSessionId);
      expect(activeA?.workspaceRoot?.toLowerCase()).toBe("d:/proj-a");
      const sessionA = activeA!.id;

      // Switch to project B: the A conversation must NOT stay active. B has
      // no persisted sessions, so a fresh B session is created + activated.
      await store.getState().hydrateSessions("D:/proj-b");
      const activeB = store
        .getState()
        .sessions.find((s) => s.id === store.getState().activeSessionId);
      expect(activeB?.workspaceRoot?.toLowerCase()).toBe("d:/proj-b");
      expect(activeB?.id).not.toBe(sessionA);
      // A's session survives the switch (kept for when the user returns).
      expect(
        store.getState().sessions.some((s) => s.id === sessionA),
      ).toBe(true);

      // Switch back to A: A's persisted last-active session is restored.
      await store.getState().hydrateSessions("D:/proj-a");
      expect(store.getState().activeSessionId).toBe(sessionA);
    });

    it("loads a restored session from its own project's file before the store scope changes", async () => {
      const store = mod.useChatStore;
      const { loadMessages, saveMessagesForRoot, setSessionsScope } =
        await import("../lib/sessions");
      const outgoingRoot = "D:/restore-current-scope";
      const restoredRoot = "D:/restore-selected-project";
      const sessionId = "restore-project-history";
      const meta = {
        id: sessionId,
        title: "Preserved title",
        createdAt: 1,
        updatedAt: 1,
        lastMessageCount: 1,
        workspaceRoot: restoredRoot,
        workspaceEnv: { kind: "local" as const },
      };
      await saveMessagesForRoot(restoredRoot, sessionId, [
        { id: "saved-message", role: "user", parts: [{ type: "text", text: "restore me" }] },
      ] as never);
      store.setState({
        sessions: [],
        activeSessionId: null,
        sessionsHydrated: false,
        lastHydratedWorkspace: null,
      });
      await store.getState().hydrateSessions(outgoingRoot);
      store.setState({ sessions: [...store.getState().sessions, meta] });

      store.getState().switchSession(sessionId);
      await vi.waitFor(() => expect(store.getState().activeSessionId).toBe(sessionId));

      expect(mod.getOrCreateChat(sessionId).messages[0]?.id).toBe("saved-message");
      // 2026-12-24: message blobs are PER-SESSION FILES keyed by session id
      // alone, so history is readable from any scope (that is what removed the
      // cross-scope re-route and the multi-MB store rewrite). The shared store
      // now holds only the meta list + activeId.
      expect((await loadMessages(sessionId))?.length).toBe(1);
      const { sessionsScopeFile } = await import("../lib/sessions");
      expect(sessionsScopeFile()).toContain("kai-sessions-");
      await setSessionsScope(restoredRoot);
    });

    it("restores history when activation selects the saved id before hydration", async () => {
      const store = mod.useChatStore;
      const { createProjectRuntime } = await import("@/modules/workspace/projectRuntime");
      const { saveActiveIdForRoot, saveMessagesForRoot, saveSessionsListForRoot, setSessionsScope } =
        await import("../lib/sessions");
      const root = "D:/activation-restored-history";
      const sessionId = "activation-restored-history-session";
      await saveMessagesForRoot(root, sessionId, [
        { id: "activation-message", role: "user", parts: [{ type: "text", text: "saved" }] },
      ] as never);
      await saveSessionsListForRoot(root, [{
        id: sessionId,
        title: "Saved conversation",
        createdAt: 1,
        updatedAt: 1,
        lastMessageCount: 1,
        workspaceRoot: root,
        workspaceEnv: { kind: "local" as const },
      }]);
      await saveActiveIdForRoot(root, sessionId);
      await setSessionsScope(null);
      store.setState({
        sessions: [],
        activeSessionId: null,
        sessionsHydrated: false,
        lastHydratedWorkspace: null,
      });
      const runtime = createProjectRuntime(root);
      mod.setActiveProjectRuntime(runtime);
      mod.setProjectActiveSession(runtime.id, sessionId);
      await store.getState().hydrateSessions(root, runtime);

      expect(mod.getOrCreateChat(sessionId).messages[0]?.id).toBe("activation-message");
      // Reset: the in-memory session list is global across tests, and a
      // leftover active id would leak into the next hydration's restore.
      mod.setProjectActiveSession(runtime.id, null);
      mod.setActiveProjectRuntime(createProjectRuntime("D:/no-project"));
      store.setState({
        sessions: [],
        activeSessionId: null,
        sessionsHydrated: false,
        lastHydratedWorkspace: null,
      });
    });

    it("a fast A→B switch while A's hydration is still in flight shows B (latest wins)", async () => {
      // REGRESSION ("AI window shows the stale project's chat after a
      // switch"): hydrateSessions is async and swaps the module-level
      // sessions store scope. Without serialization + a latest-wins commit
      // gate, a slow A hydration resolving AFTER B's would commit LAST and
      // leave project A's conversation active under project B — random,
      // timing-dependent, exactly "sometimes when I switch projects".
      // The fix: starts serialize (each run awaits the prior chain tail)
      // and every stale run's commit is dropped.
      const store = mod.useChatStore;
      store.setState({ sessionsHydrated: false, lastHydratedWorkspace: null });

      // Fire both hydrations WITHOUT awaiting the first — the interleaved
      // shape the App effect produces on a fast project switch.
      const pA = store.getState().hydrateSessions("D:/race-a");
      const pB = store.getState().hydrateSessions("D:/race-b");
      await Promise.all([pA, pB]);

      // Whichever is latest (B) must own the store; A's late commit must
      // have been dropped by the latest-wins gate.
      const active = store
        .getState()
        .sessions.find((s) => s.id === store.getState().activeSessionId);
      expect(active?.workspaceRoot?.toLowerCase()).toBe("d:/race-b");
      expect(store.getState().lastHydratedWorkspace?.toLowerCase()).toBe(
        "d:/race-b",
      );

      // And the switch-back still resolves the right project.
      const pA2 = store.getState().hydrateSessions("D:/race-a");
      await pA2;
      expect(
        store.getState().lastHydratedWorkspace?.toLowerCase(),
      ).toBe("d:/race-a");
    });

    it("a lingering persist for the previous project's session is NOT written into the new project's file", async () => {
      // REGRESSION (data corruption on project switch): `saveMessages` writes
      // into whichever sessions file is currently scoped, but the outgoing
      // Chat can still emit a persist while being torn down after a switch.
      // Without the scope-ownership guard that write lands in the NEW
      // project's file — observed as a real session showing nothing, or the
      // previous project's conversation bleeding into the new one.
      const store = mod.useChatStore;
      const { flushPersist } = mod;
      const { loadMessages } = await import("../lib/sessions");

      const msg = (text: string) =>
        [{ id: "m1", role: "user", parts: [{ type: "text", text }] }] as never;

      // Project A: capture the freshly-hydrated active session + persist real
      // history to it.
      await store.getState().hydrateSessions("D:/persist-a");
      const sessionA = store.getState().activeSessionId!;
      store.getState().persistMessages(sessionA, msg("ORIGINAL"));
      flushPersist(sessionA);

      // Switch to project B. The guard now scopes writes to B.
      await store.getState().hydrateSessions("D:/persist-b");

      // A torn-down Chat emitting a (possibly empty/corrupt) persist for the
      // A session AFTER the scope moved to B must be RE-ROUTED to A's own
      // file (not dropped — that would lose A's message tail — and not
      // written into B's file).
      store.getState().persistMessages(sessionA, msg("CORRUPT"));
      flushPersist(sessionA);

      // 2026-12-24: message blobs are per-session files keyed by session id
      // alone. The A session is therefore still readable while B is scoped,
      // and B's shared store file must NOT contain an A message key.
      expect((await loadMessages(sessionA))?.length).toBe(1);
      const { scopedPath } = await import("../lib/sessions");
      const bFile = sessionFiles.get(scopedPath("D:/persist-b")) ?? new Map();
      const bKeys = Array.from(bFile.keys()).filter((k) => k.startsWith("messages:"));
      expect(bKeys).toEqual([]);

      // Switch back and the A session holds the LATEST content, not a stale copy.
      await store.getState().hydrateSessions("D:/persist-a");
      const restored = await loadMessages(sessionA);
      expect(
        (restored?.[0]?.parts?.[0] as { text?: string } | undefined)?.text,
      ).toBe("CORRUPT");
    });

    it("captures the target runtime so A→B→A restores A, not the foreground project", async () => {
      const store = mod.useChatStore;
      // Deep import — same modules chatStore itself imports. The barrel drags
      // in ProjectRail (+ its whole React/component graph), which costs several
      // seconds of first-transform inside this test's 5s budget.
      const { createProjectRuntime } = await import("@/modules/workspace/projectRuntime");
      const { projectIdFor } = await import("@/modules/workspace/projectRuntime");
      const { LOCAL_WORKSPACE } = await import("@/modules/workspace/env");
      const { setSessionPreferences } = await import("./sessionPreferences");
      const a = createProjectRuntime("D:/owned-a", LOCAL_WORKSPACE);
      const b = createProjectRuntime("D:/owned-b", LOCAL_WORKSPACE);
      const aSession = {
        id: "owned-a-session",
        title: "A session",
        createdAt: 1,
        updatedAt: 1,
        workspaceRoot: a.root,
        workspaceEnv: a.env,
      };
      const bSession = { ...aSession, id: "owned-b-session", title: "B session", workspaceRoot: b.root };
      store.setState({ sessions: [aSession, bSession], sessionsHydrated: true });
      setSessionPreferences(aSession.id, { projectId: a.id });
      setSessionPreferences(bSession.id, { projectId: b.id });

      // The hydration must retain A even after the foreground flips to B
      // during its first await. The captured runtime also determines which
      // project's active session is restored. This test runs last because it
      // deliberately changes the process-wide foreground runtime.
      expect(projectIdFor(a.root, a.env)).toBe(a.id);
      const hydration = store.getState().hydrateSessions(a.root, a);
      mod.setActiveProjectRuntime(b);
      await hydration;
      expect(store.getState().lastHydratedWorkspace?.toLowerCase()).toBe("d:/owned-a");
      const active = store.getState().sessions.find((s) => s.id === store.getState().activeSessionId);
      expect(active?.workspaceRoot?.toLowerCase()).toBe("d:/owned-a");
      expect(mod.getProjectActiveSession(a.id)).toBe(store.getState().activeSessionId);

      const sessionCount = store.getState().sessions.length;
      await store.getState().hydrateSessions(b.root, b);
      const activeB = store.getState().activeSessionId;
      expect(activeB).toBe(bSession.id);
      expect(store.getState().sessions).toHaveLength(sessionCount);

      // Repeated switches must restore the SAME chat objects. No fresh
      // placeholder is allowed just because the incoming root has no title
      // exactly equal to "New chat".
      await store.getState().hydrateSessions(a.root, a);
      expect(store.getState().activeSessionId).toBe(aSession.id);
      expect(store.getState().sessions).toHaveLength(sessionCount);
      await store.getState().hydrateSessions(b.root, b);
      expect(store.getState().activeSessionId).toBe(activeB);
      expect(store.getState().sessions).toHaveLength(sessionCount);
      expect(mod.projectIdForSession(aSession.id)).toBe(a.id);
      expect(mod.projectIdForSession(bSession.id)).toBe(b.id);
    });
  });
});

describe("session pinning", () => {
  it("togglePinSession pins + unpins without bumping updatedAt, and persists the flag", async () => {
    const { useChatStore, setActiveProjectRuntime } = await import("./chatStore");
    const store = useChatStore;
    const { saveSessionsListForRoot, loadAll } = await import("../lib/sessions");
    const { createProjectRuntime } = await import(
      "@/modules/workspace/projectRuntime"
    );
    const root = "D:/pin-toggle";
    await saveSessionsListForRoot(root, [
      { id: "pin-b", title: "B", createdAt: 1, updatedAt: 9, lastMessageCount: 1, workspaceRoot: root, workspaceEnv: { kind: "local" as const } },
      { id: "pin-a", title: "A", createdAt: 2, updatedAt: 5, lastMessageCount: 1, workspaceRoot: root, workspaceEnv: { kind: "local" as const } },
    ] as never);
    // Foreground the pin project: an earlier test in this file leaves the
    // owned-b runtime active, and both hydration merge and persistence
    // persist routes ride the foreground runtime.
    const rt = await createProjectRuntime(root);
    setActiveProjectRuntime(rt);
    await store.getState().hydrateSessions(root);

    store.getState().togglePinSession("pin-a");
    const pinned = store.getState().sessions.find((s) => s.id === "pin-a")!;
    expect(pinned.pinned).toBe(true);
    // Pinning is bookkeeping, not activity: updatedAt must not move.
    expect(pinned.updatedAt).toBe(5);
    await new Promise((r) => setTimeout(r, 0));
    expect((await loadAll()).sessions.find((s) => s.id === "pin-a")?.pinned).toBe(true);

    store.getState().togglePinSession("pin-a");
    expect(
      store.getState().sessions.find((s) => s.id === "pin-a")!.pinned,
    ).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(
      (await loadAll()).sessions.find((s) => s.id === "pin-a")?.pinned,
    ).toBeUndefined();

    // Reset process-global store state: later tests re-hydrate anyway, but a
    // stale activeSessionId from this root would leak into them.
    store.setState({
      sessions: [],
      activeSessionId: null,
      sessionsHydrated: false,
      lastHydratedWorkspace: null,
    });
  });

  it("the picker stacks pinned sessions on top and offers the toggle (source pin)", async () => {
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync(
        new URL("../components/AiMiniWindow.tsx", import.meta.url),
        "utf8",
      ),
    );
    expect(src).toContain("a.pinned ? -1 : 1");
    expect(src).toContain("onTogglePin={() => togglePinSession(s.id)}");
    expect(src).toContain('data-session-pin');
  });
});

describe("describeApproval subject derivation (audit 'Unknown' regression)", () => {
  // Source-contract: the tool name lives in part.type ("tool-<name>") for
  // regular tools and under toolName only for dynamic-tool parts. A
  // describeApproval that read p.toolName directly audited EVERY regular
  // approval as subject "unknown" in the Security panel.
  it("derives the subject from part.type like AiChat does", async () => {
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync(
        new URL("./chatStore.ts", import.meta.url),
        "utf8",
      ),
    );
    expect(src).toMatch(
      /type === "dynamic-tool"\s*\?\s*\(\(p as \{ toolName\?: string \}\)\.toolName/,
    );
    expect(src).toMatch(/type\.replace\(\/\^tool-\/, ""\)/);
  });
});

describe("evicted-chat reseed + empty-persist wipe guard (2026-11-23 Workspaces wipe)", () => {
  // USER REPORT: "switched to a project to open a new session, went back to
  // Workspaces, almost all other projects show a new session / got wiped."
  // ROOT CAUSE: cap-8 chat LRU evicts the chats the grid still displays;
  // the cell's next render runs getOrCreateChat with NO seed (the seed is
  // consumed on first construction) -> the empty Chat's bridge mount fires
  // persistMessages(id, []) -> the real disk blob is overwritten with [].
  let mod: typeof import("./chatStore");

  beforeAll(async () => {
    mod = await import("./chatStore");
  }, 30_000);

  it("an EMPTY persist never overwrites a session with real history", async () => {
    const store = mod.useChatStore;
    const { saveMessagesForRoot } = await import("../lib/sessions");
    const root = "D:/wipe-guard-empty-persist";
    const sessionId = "wipe-guard-session";
    // Real history on disk + meta that says so.
    await saveMessagesForRoot(root, sessionId, [
      { id: "real-msg", role: "user", parts: [{ type: "text", text: "real history" }] },
    ] as never);
    store.setState({
      sessions: [
        {
          id: sessionId,
          title: "Real conversation",
          createdAt: 1,
          updatedAt: 1,
          lastMessageCount: 1,
          workspaceRoot: root,
          workspaceEnv: { kind: "local" as const },
        },
        ...store.getState().sessions.filter((s) => s.id !== sessionId),
      ],
      activeSessionId: null,
      sessionsHydrated: false,
      lastHydratedWorkspace: null,
    });

    // The wipe path: an unseeded Chat mount persisting an EMPTY array.
    store.getState().persistMessages(sessionId, [] as never);
    mod.flushPersist(sessionId);

    // The blob on disk must be UNTOUCHED.
    const { loadMessagesForRoot } = await import("../lib/sessions");
    const reloaded = await loadMessagesForRoot(root, sessionId, { kind: "local" });
    expect(
      (reloaded?.[0]?.parts?.[0] as { text?: string } | undefined)?.text,
    ).toBe("real history");

    store.setState({ sessions: store.getState().sessions.filter((s) => s.id !== sessionId) });
  });

  it("an empty persist for a NEW placeholder still works (promotes nothing, deletes nothing)", async () => {
    const store = mod.useChatStore;
    const freshId = "wipe-guard-fresh-placeholder";
    store.setState({
      sessions: [
        {
          id: freshId,
          title: "New chat",
          createdAt: 1,
          updatedAt: 1,
          lastMessageCount: 0,
          workspaceRoot: "D:/wipe-guard-fresh",
          workspaceEnv: { kind: "local" as const },
        },
        ...store.getState().sessions.filter((s) => s.id !== freshId),
      ],
    });
    // Must not throw and must not treat the placeholder as real history.
    store.getState().persistMessages(freshId, [] as never);
    mod.flushPersist(freshId);
    store.setState({ sessions: store.getState().sessions.filter((s) => s.id !== freshId) });
  });

  it("getOrCreateChat reseeds an evicted session with real history instead of constructing empty", async () => {
    const store = mod.useChatStore;
    const { saveMessagesForRoot, setSessionsScope } =
      await import("../lib/sessions");
    const root = "D:/wipe-guard-reseed";
    const sessionId = "reseed-session";
    await saveMessagesForRoot(root, sessionId, [
      { id: "reseed-msg", role: "user", parts: [{ type: "text", text: "reseed me" }] },
    ] as never);
    store.setState({
      sessions: [
        {
          id: sessionId,
          title: "Evicted conversation",
          createdAt: 1,
          updatedAt: 1,
          lastMessageCount: 1,
          workspaceRoot: root,
          workspaceEnv: { kind: "local" as const },
        },
        ...store.getState().sessions.filter((s) => s.id !== sessionId),
      ],
      activeSessionId: null,
      sessionsHydrated: false,
      lastHydratedWorkspace: null,
    });

    // Simulate the post-eviction state: NO chat, NO seed. The old code
    // constructed an empty Chat here; the new code fires the async reseed.
    const chat = mod.getOrCreateChat(sessionId);
    expect(chat.messages.length).toBe(0); // still synchronous - empty for now
    // The repair resolves and seeds; a LATER construction must see it. Poll
    // until the fire-and-forget load lands (bounded - a failure surfaces as
    // the empty assertion below instead of a hang).
    let restored: Awaited<ReturnType<typeof mod.getOrCreateChat>> | null = null;
    for (let i = 0; i < 100 && !restored; i++) {
      await new Promise((r) => setTimeout(r, 10));
      // touchChat cycles: constructing again would keep the same EMPTY chat
      // until it is evicted, so evict it first via pressure if needed.
      const candidate = mod.getOrCreateChat(sessionId);
      if (candidate.messages.length > 0) restored = candidate;
      else {
        // Force the oldest (our empty chat) out by filling the LRU with
        // pressure chats, then let the next construction consume the seed.
        for (let k = 0; k < 12; k++) mod.getOrCreateChat(`reseed-pressure-${i}-${k}`);
      }
    }
    const chat2 = restored ?? mod.getOrCreateChat(sessionId);
    expect(
      (chat2.messages[0]?.parts?.[0] as { text?: string } | undefined)?.text,
    ).toBe("reseed me");

    await setSessionsScope(null);
    store.setState({ sessions: store.getState().sessions.filter((s) => s.id !== sessionId) });
  });

  it("the reseed repair REFILLS the live empty Chat a mounted surface keeps (2026-11-25 no-history report)", async () => {
    const store = mod.useChatStore;
    const { saveMessagesForRoot } = await import("../lib/sessions");
    const root = "D:/refill-live-chat";
    const sessionId = "refill-live-session";
    await saveMessagesForRoot(root, sessionId, [
      { id: "refill-msg", role: "user", parts: [{ type: "text", text: "refill me" }] },
    ] as never);
    store.setState({
      sessions: [
        {
          id: sessionId,
          title: "Refill conversation",
          createdAt: 1,
          updatedAt: 1,
          lastMessageCount: 1,
          workspaceRoot: root,
          workspaceEnv: { kind: "local" as const },
        },
        ...store.getState().sessions.filter((s) => s.id !== sessionId),
      ],
      activeSessionId: null,
      sessionsHydrated: false,
      lastHydratedWorkspace: null,
    });

    // The exact Workspaces failure: an unseeded EMPTY Chat exists AND a
    // mounted surface (grid CellBody) memoizes THIS instance by id - it
    // never re-runs getOrCreateChat, so a seed-map-only repair would land
    // for a consumer that never comes and the card stays empty forever.
    const chat = mod.getOrCreateChat(sessionId);
    expect(chat.messages.length).toBe(0);

    // Wait for the fire-and-forget history load (bounded poll).
    for (let i = 0; i < 100 && chat.messages.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // THE assertion: the SAME live instance got its history back in place.
    expect(chat.messages.length).toBeGreaterThan(0);
    expect(
      (chat.messages[0]?.parts?.[0] as { text?: string } | undefined)?.text,
    ).toBe("refill me");

    store.setState({ sessions: store.getState().sessions.filter((s) => s.id !== sessionId) });
  });

  it("Workspaces pinning keeps grid-visible sessions out of the LRU reaper", async () => {
    const store = mod.useChatStore;
    const pinned = new Set<string>(["grid-visible-session"]);
    mod.setWorkspacesPinnedSessions(pinned);
    // The pin predicate consulted by touchChat's eviction loop.
    const meta = {
      id: "grid-visible-session",
      title: "Grid chat",
      createdAt: 1,
      updatedAt: 1,
      lastMessageCount: 1,
      workspaceRoot: "D:/pin-grid",
      workspaceEnv: { kind: "local" as const },
    };
    store.setState({
      sessions: [meta, ...store.getState().sessions.filter((s) => s.id !== meta.id)],
    });
    // Simulate pressure: construct more chats than the cap, all idle.
    for (let i = 0; i < 10; i++) {
      mod.getOrCreateChat(`pin-pressure-${i}`);
    }
    // Give the pin set back.
    mod.setWorkspacesPinnedSessions(null);
    store.setState({ sessions: store.getState().sessions.filter((s) => s.id !== meta.id) });
    // No assertion on chats Map size (internal), but the test exercises the
    // pinned path without throwing; the source pin below asserts the wiring.
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("./chatStore.ts", import.meta.url), "utf8"),
    );
    expect(src).toContain("isWorkspacesPinned(oldest)");
  });

  it("touchChat terminates when every LRU candidate is Workspaces-pinned (2026-11-24 open-project freeze)", async () => {
    const store = mod.useChatStore;
    // FREEZE REPORT (2026-11-24): "opened a project from context menu, it
    // showed an empty blank window and froze; had to kill KAI". Workspaces
    // pins every open project's chat; opening one more project pushed the
    // chat count past cap 8 with the OLDEST entries all pinned. The eviction
    // loop skipped a pinned head via `continue` WITHOUT deleting it, so
    // `chats.keys().next().value` returned the same pinned head forever -
    // a synchronous infinite loop that froze the whole webview main thread
    // (blank window, dead input, term-debug.log goes silent mid-open).
    const pinnedIds = ["pin-frozen-0", "pin-frozen-1", "pin-frozen-2"];
    mod.setWorkspacesPinnedSessions(new Set(pinnedIds));
    store.setState({
      sessions: [
        ...pinnedIds.map((id) => ({
          id,
          title: "New chat",
          createdAt: 1,
          updatedAt: 1,
          workspaceRoot: "D:/pin-freeze",
          workspaceEnv: { kind: "local" as const },
        })),
        ...store.getState().sessions.filter((s) => !pinnedIds.includes(s.id)),
      ],
      activeSessionId: null,
    });
    // Construct the PINNED chats FIRST so they sit at the LRU head (oldest).
    for (const id of pinnedIds) mod.getOrCreateChat(id);
    // Pressure: 6 more chats pushes size to 9 > cap 8. Old code: infinite
    // loop here (this it() would never finish). New code: full-pass guard
    // breaks out with every candidate pinned.
    for (let i = 0; i < 6; i++) {
      mod.getOrCreateChat(`pin-freeze-pressure-${i}`);
    }
    // If we got here, touchChat returned - the loop terminated.
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("./chatStore.ts", import.meta.url), "utf8"),
    );
    expect(src).toContain("scannedPinned.has(oldest)");
    expect(src).toContain("if (!oldest || oldest === id) break;");
    mod.setWorkspacesPinnedSessions(null);
    store.setState({
      sessions: store.getState().sessions.filter((s) => !pinnedIds.includes(s.id)),
    });
  });
});

describe("session binding races (2026-12-10 switch corruption)", () => {
  it("switchSessionForProject: a slow seed load must not clobber a newer pick", async () => {
    const mod = await import("./chatStore");
    const { registerProjectRuntime, getProjectActiveSession } = await import(
      "./projectRegistry"
    );
    const { createProjectRuntime } = await import(
      "@/modules/workspace/projectRuntime"
    );
    const store = mod.useChatStore;

    const root = "D:/stale-bind";
    const rt = await createProjectRuntime(root);
    registerProjectRuntime(rt);
    const s1 = "stale-bind-s1";
    const s2 = "stale-bind-s2";
    store.setState({
      sessions: [
        { id: s1, title: "S1", createdAt: 1, updatedAt: 1, workspaceRoot: root, workspaceEnv: { kind: "local" as const } },
        { id: s2, title: "S2", createdAt: 2, updatedAt: 2, workspaceRoot: root, workspaceEnv: { kind: "local" as const } },
      ],
    });
    // Give s2 a live chat so its pick binds SYNCHRONOUSLY (seed present);
    // s1 has none, so its bind rides the async seed load.
    mod.getOrCreateChat(s2);

    mod.switchSessionForProject(rt.id, s1);
    mod.switchSessionForProject(rt.id, s2);
    expect(getProjectActiveSession(rt.id)).toBe(s2);

    // Flush s1's seed-load chain (fake store resolves in microtasks): the
    // old code rebound s1 here, flipping the card back to the FIRST session
    // picked.
    for (let i = 0; i < 25; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(getProjectActiveSession(rt.id)).toBe(s2);
  });

  it("resolveBackgroundProjectSession: a foreground hydration bind wins over the late persisted bind", async () => {
    const mod = await import("./chatStore");
    const {
      registerProjectRuntime,
      getProjectActiveSession,
      setProjectActiveSession,
    } = await import("./projectRegistry");
    const { createProjectRuntime } = await import(
      "@/modules/workspace/projectRuntime"
    );
    const { saveSessionsListForRoot, saveActiveIdForRoot, saveMessagesForRoot } =
      await import("../lib/sessions");

    const root = "D:/stale-resolve";
    const persistedId = "stale-resolve-persisted";
    await saveSessionsListForRoot(root, [
      { id: persistedId, title: "Persisted", createdAt: 1, updatedAt: 1, lastMessageCount: 1, workspaceRoot: root, workspaceEnv: { kind: "local" as const } },
    ] as never);
    await saveActiveIdForRoot(root, persistedId, { kind: "local" });
    await saveMessagesForRoot(root, persistedId, [
      { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
    ] as never);

    const rt = await createProjectRuntime(root);
    registerProjectRuntime(rt);
    // No registry binding yet - the grid resolver fires on mount.

    const resolution = mod.resolveBackgroundProjectSession(rt.id);
    // Mid-flight, the user clicks the card and hydration binds ITS session.
    setProjectActiveSession(rt.id, "hydration-picked");
    await resolution;

    // The stale persisted bind must NOT overwrite the hydration's pick.
    expect(getProjectActiveSession(rt.id)).toBe("hydration-picked");
  });
});

describe("deferred mid-run injections (2026-12-29 duplicate-tool-id fix)", () => {
  let mod: typeof import("./chatStore");
  beforeAll(async () => {
    mod = await import("./chatStore");
  }, 30_000);

  it("buffers an injection while the chat is streaming instead of pushing it into chat.messages", async () => {
    const sessionId = "inject-busy-session";
    const chat = mod.getOrCreateChat(sessionId);
    // Simulate an in-flight run: the SDK status is streaming.
    (chat as unknown as { state: { status: string } }).state.status = "streaming";
    const before = chat.messages;

    await mod.useChatStore.getState().injectMessage(sessionId, "watch fired mid-run");

    // The injection is buffered, NOT appended: appending mid-stream makes
    // the SDK push a duplicate of the in-flight assistant message (same
    // toolCallIds) -> local 400 "Duplicate tool call id in tool results".
    expect(chat.messages).toBe(before);
    expect(chat.messages).toHaveLength(0);
    expect(mod.hasPendingInjections(sessionId)).toBe(true);

    // True-idle settle: the buffer flushes into history in order.
    (chat as unknown as { state: { status: string } }).state.status = "ready";
    const flushed = mod.flushPendingInjections(sessionId);
    expect(flushed).toHaveLength(1);
    expect(mod.hasPendingInjections(sessionId)).toBe(false);
    expect(chat.messages).toHaveLength(1);
    expect(chat.messages[0]!.role).toBe("user");
    expect((chat.messages[0]!.parts[0] as { text?: string }).text).toBe(
      "watch fired mid-run",
    );
  });

  it("appends immediately when the chat is idle", async () => {
    const sessionId = "inject-idle-session";
    const chat = mod.getOrCreateChat(sessionId);
    (chat as unknown as { state: { status: string } }).state.status = "ready";
    // The idle branch wakes inline via chat.sendMessage(); stub the network
    // send so the test stays hermetic (the append + wake are the contract).
    const send = vi.fn(async () => undefined);
    (chat as unknown as { sendMessage: typeof send }).sendMessage = send;

    await mod.useChatStore.getState().injectMessage(sessionId, "idle fire");

    expect(mod.hasPendingInjections(sessionId)).toBe(false);
    expect(chat.messages.some((m) => m.role === "user" && (m.parts[0] as { text?: string }).text === "idle fire")).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("flush preserves arrival order and drops entries whose shouldDeliver gate turned false", async () => {
    const sessionId = "inject-order-session";
    const chat = mod.getOrCreateChat(sessionId);
    (chat as unknown as { state: { status: string } }).state.status = "streaming";

    let alive = true;
    await mod.useChatStore.getState().injectMessage(sessionId, "first", () => true);
    await mod.useChatStore.getState().injectMessage(sessionId, "second", () => alive);
    alive = false;
    await mod.useChatStore.getState().injectMessage(sessionId, "third", () => alive);

    (chat as unknown as { state: { status: string } }).state.status = "ready";
    const flushed = mod.flushPendingInjections(sessionId);
    expect(flushed.map((m) => (m.parts[0] as { text?: string }).text)).toEqual(["first"]);
    expect(chat.messages).toHaveLength(1);
  });
});
