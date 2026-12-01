import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * SWARM CHATS (2026-12-01) — project-scoped multi-persona groups.
 *
 * A swarm chat is a group chat carrying `swarm: { projectId, root }`:
 *  - Persona members are INSTANCES of registered personas ("3x Coder" =
 *    persona:coder, persona:coder#2, persona:coder#3) with distinct names.
 *  - Instances run against the HOST PROJECT's workspace (trust-aware sandbox)
 *    instead of a read-only scratch dir — the workspace grant.
 *  - Plain-persona panel joins are refused for swarms: the workspace grant
 *    must come from the creation card or an approved agent invite.
 *  - The host project's own agent joins as lead; single membership applies.
 *
 * These tests pin the STORE contract; the tool surface (create_group swarm
 * mode) is pinned in createGroupTool.test.ts additions.
 */

vi.mock("@tauri-apps/plugin-store", () => {
  class FakeLazyStore {
    async get() {
      return null;
    }
    async set() {}
    async save() {}
  }
  return { LazyStore: FakeLazyStore };
});

const injectMessageMock = vi.fn();
vi.mock("./chatStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chatStore")>();
  return {
    ...actual,
    useChatStore: {
      getState: () => ({ injectMessage: injectMessageMock }),
    },
    getSessionAgentMeta: () => ({ status: "idle" }),
    getProjectActiveSession: (id: string) => `active-${id}`,
    isProjectOpen: () => true,
  };
});

import {
  __resetGroupChatsForTest,
  addPersonaParticipants,
  addSwarmMembers,
  createGroupChat,
  createSwarmChat,
  endGroupChat,
  getGroup,
  liveGroupForProject,
  removeParticipant,
} from "./groupChatStore";
import {
  personaBaseAgentId,
  buildSwarmToolContext,
} from "../lib/personaWorkspace";

beforeEach(() => {
  __resetGroupChatsForTest();
  injectMessageMock.mockReset();
});

describe("createSwarmChat", () => {
  it("creates a swarm with the host as lead and named persona instances", async () => {
    const g = await createSwarmChat(
      { projectId: "p-own", sessionId: "s-own", root: "/proj", name: "KAI" },
      [
        { personaId: "builtin:coder", count: 3 },
        { personaId: "builtin:reviewer", count: 1 },
      ],
    );
    expect(g).not.toBeNull();
    const live = getGroup(g!.id)!;
    // Host + 3 coder instances + 1 reviewer instance.
    expect(live.participants).toHaveLength(5);
    expect(live.swarm).toEqual({ projectId: "p-own", root: "/proj" });
    const names = live.participants.map((p) => p.name);
    expect(names).toContain("Coder 1");
    expect(names).toContain("Coder 2");
    expect(names).toContain("Coder 3");
    expect(names).toContain("Code Reviewer 1");
    // Instance ids: base, #2, #3 for the coder; reviewer base only.
    const ids = live.participants.map((p) => p.projectId).sort();
    expect(ids).toContain("persona:builtin:coder");
    expect(ids).toContain("persona:builtin:coder#2");
    expect(ids).toContain("persona:builtin:coder#3");
    expect(ids).toContain("persona:builtin:reviewer");
    // Single membership: the host is live in the swarm.
    expect(liveGroupForProject("p-own")?.id).toBe(g!.id);
  });

  it("repeated calls to addSwarmMembers spawn fresh instances with sequential names", async () => {
    const g = await createSwarmChat(
      { projectId: "p-own", sessionId: "s-own", root: "/proj", name: "KAI" },
      [{ personaId: "builtin:coder", count: 1 }],
    );
    const added = await addSwarmMembers(g!.id, ["builtin:coder", "builtin:coder"]);
    expect(added).toEqual(["Coder 2", "Coder 3"]);
    expect(getGroup(g!.id)!.participants).toHaveLength(4);
  });

  it("refuses creation when the host is already in a live group", async () => {
    await createGroupChat(
      { projectId: "p-own", sessionId: "s-1", root: "/proj", name: "KAI" },
      [{ projectId: "p-other", root: "/other", name: "Other" }],
    );
    const g = await createSwarmChat(
      { projectId: "p-own", sessionId: "s-1", root: "/proj", name: "KAI" },
      [{ personaId: "builtin:coder" }],
    );
    expect(g).toBeNull();
  });

  it("refuses when no member is a valid persona", async () => {
    const g = await createSwarmChat(
      { projectId: "p-own", sessionId: "s-own", root: "/proj", name: "KAI" },
      [{ personaId: "no-such-persona" }],
    );
    expect(g).toBeNull();
  });

  it("plain persona joins are refused for swarms (workspace grant is creation-card only)", async () => {
    const g = await createSwarmChat(
      { projectId: "p-own", sessionId: "s-own", root: "/proj", name: "KAI" },
      [{ personaId: "builtin:coder", count: 1 }],
    );
    const before = getGroup(g!.id)!.participants.length;
    await addPersonaParticipants(g!.id, ["builtin:reviewer"]);
    expect(getGroup(g!.id)!.participants).toHaveLength(before);
  });

  it("removing an instance keeps the others; removing the last one ends nothing prematurely", async () => {
    const g = await createSwarmChat(
      { projectId: "p-own", sessionId: "s-own", root: "/proj", name: "KAI" },
      [{ personaId: "builtin:coder", count: 2 }],
    );
    await removeParticipant(g!.id, "persona:builtin:coder#2");
    const after = getGroup(g!.id)!;
    expect(after.participants.map((p) => p.projectId)).toContain("persona:builtin:coder");
    expect(after.participants.map((p) => p.projectId)).not.toContain("persona:builtin:coder#2");
    expect(after.endedAt).toBeNull();
    // Ending the swarm frees the host for membership elsewhere.
    await endGroupChat(g!.id);
    expect(liveGroupForProject("p-own")).toBeNull();
  });
});

describe("personaBaseAgentId (instance parsing)", () => {
  it("strips the persona prefix and the instance suffix", () => {
    expect(personaBaseAgentId("persona:builtin:coder")).toBe("builtin:coder");
    expect(personaBaseAgentId("persona:builtin:coder#3")).toBe("builtin:coder");
    expect(personaBaseAgentId("builtin:coder")).toBe("builtin:coder");
  });
});

describe("buildSwarmToolContext (workspace grant)", () => {
  it("roots the context at the project with the config-resolving sandbox override", async () => {
    const ctx = buildSwarmToolContext("/proj", "p-own", "persona:builtin:coder#2");
    expect(ctx.getCwd()).toBe("/proj");
    expect(ctx.getWorkspaceRoot()).toBe("/proj");
    expect(ctx.getRealWorkspaceRoot!()).toBe("/proj");
    expect(ctx.projectId).toBe("p-own");
    const override = await ctx.getSandboxOverrideAsync!();
    // mode "off" is the SENTINEL: effectiveSandbox resolves the project's
    // own stored config for this root instead of disabling the sandbox.
    expect(override).toEqual({ root: "/proj", mode: "off" });
  });
});

describe("source pins — swarm trust boundary", () => {
  it("runPersonaReply branches on g.swarm for the workspace context", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("./groupChatStore.ts", import.meta.url),
      "utf8",
    );
    expect(src).toContain("const swarm = g.swarm ?? null;");
    expect(src).toContain("buildSwarmToolContext(");
    expect(src).toContain("swarmSandboxMode(");
    // addPersonaParticipants refuses swarms.
    expect(src).toMatch(/if \(g\.swarm\) return;/);
  });

  it("member prompt carries the isolated-copy rules + fail-open shared-tree fallback (2026-12-01)", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("./groupChatStore.ts", import.meta.url),
      "utf8",
    );
    // Isolated member prompt: private copy, no git commits, lead applies.
    expect(src).toContain("PRIVATE ISOLATED COPY of the project");
    expect(src).toContain("NEVER run git commit or any state-changing git command");
    expect(src).toContain("Report the files you changed in your reply");
    // Fail-open fallback keeps the shared-tree discipline when the copy
    // cannot be created (shadow cap / IO error).
    expect(src).toContain("SHARED-WORKSPACE RULES (no isolation available)");
    expect(src).toContain("Stay inside the files your task names");
    expect(src).toContain("Never edit a file another member is working on");
    // The isolated copy is created lazily per instance, fail-open.
    expect(src).toContain("native.shadowInstanceCreate(swarm.root, p.sessionId)");
  });

  it("coordinator preamble teaches file-ownership partitioning + lead-only commits for swarms", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("./groupChatStore.ts", import.meta.url),
      "utf8",
    );
    // The lead-side rules ride ONLY the swarm branch of the preamble.
    expect(src).toContain("PARTITION BY FILE OWNERSHIP, not by topic");
    expect(src).toContain("Members do NOT commit.");
    expect(src).toContain("Parallelize research, serialize writes");
    // And they are inside the g.swarm conditional of coordinatorPreamble.
    const i = src.indexOf("...(g.swarm");
    const j = src.indexOf("PARTITION BY FILE OWNERSHIP");
    const k = src.indexOf("function coordinatorPreamble");
    const end = src.indexOf("].join(\"\\n\");", k);
    expect(i).toBeGreaterThan(k);
    expect(j).toBeGreaterThan(i);
    expect(j).toBeLessThan(end);
  });
});
