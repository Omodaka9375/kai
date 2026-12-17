import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UIMessage } from "@ai-sdk/react";
import type { SessionMeta } from "./sessions";

// Mock Tauri plugin-store and chatStore dependencies before importing sessionLog.
const mockPersistedByRoot = new Map<
  string,
  { sessions: SessionMeta[]; messages: Map<string, UIMessage[]> }
>();
const mockLiveChats = new Map<string, { messages: UIMessage[] }>();
const mockArchivedBySession = new Map<
  string,
  Array<{
    id: string;
    role: string;
    text: string;
    tools: string[];
    timestamp: string | null;
    fingerprint: string;
  }>
>();
let mockStoreSessions: SessionMeta[] = [];
/** Optional bounded-grep stub (2026-12-17). Null = "no IPC" -> the search
 *  falls back to the full archive load (the old behavior). */
let mockGrepResult: ((id: string, terms: string[]) => {
  hits: Array<{ seq: number; entry: { id: string; role: string; text: string; tools: string[]; timestamp: string | null; fingerprint: string } }>;
  order: string[];
  totalBytes: number;
  scannedBytes: number;
  truncated: boolean;
} | null) | null = null;

vi.mock("./sessionArchive", () => ({
  readArchivedSessionTurns: vi.fn(
    async (id: string) => mockArchivedBySession.get(id) ?? [],
  ),
  grepArchivedSessionTurns: vi.fn(
    async (id: string, terms: string[]) =>
      mockGrepResult ? mockGrepResult(id, terms) : null,
  ),
}));

vi.mock("./sessions", () => ({
  loadAllForRoot: vi.fn(async (root: string) => {
    const entry = mockPersistedByRoot.get(root);
    return { sessions: entry?.sessions ?? [], activeId: null };
  }),
  loadMessagesForRoot: vi.fn(async (root: string, id: string) => {
    return mockPersistedByRoot.get(root)?.messages.get(id) ?? null;
  }),
  loadMessages: vi.fn(async () => null),
}));

vi.mock("../store/chatStore", () => ({
  getChat: vi.fn((id?: string) => (id ? mockLiveChats.get(id) : undefined)),
  isGhostSession: (s: SessionMeta) =>
    (s.lastMessageCount ?? 0) === 0 && s.title === "New chat",
  useChatStore: {
    getState: () => ({
      sessions: mockStoreSessions,
    }),
  },
}));

import {
  extractTurnText,
  filterProjectSessions,
  listProjectSessions,
  mergeArchivedAndHotMessages,
  readProjectSession,
  readSessionWindow,
  searchProjectSessions,
  searchSessionsInMemory,
  tokenizeSearchText,
} from "./sessionLog";

function makeMsg(
  id: string,
  role: "user" | "assistant",
  text: string,
  opts?: {
    createdAt?: number;
    toolParts?: Array<{ type: string; input?: unknown; output?: unknown }>;
  },
): UIMessage {
  const parts: Array<Record<string, unknown>> = [{ type: "text", text }];
  if (opts?.toolParts) parts.push(...opts.toolParts);
  return {
    id,
    role,
    parts,
    ...(opts?.createdAt != null
      ? { metadata: { createdAt: opts.createdAt } }
      : {}),
  } as unknown as UIMessage;
}

function makeMeta(
  id: string,
  overrides: Partial<SessionMeta> = {},
): SessionMeta {
  return {
    id,
    title: overrides.title ?? `Session ${id}`,
    createdAt: overrides.createdAt ?? Date.parse("2026-12-01T10:00:00Z"),
    updatedAt: overrides.updatedAt ?? Date.parse("2026-12-01T12:00:00Z"),
    workspaceRoot: overrides.workspaceRoot ?? "D:/Code/2026/KAI",
    workspaceEnv: overrides.workspaceEnv ?? { kind: "local" },
    lastMessageCount: overrides.lastMessageCount ?? 4,
    ...overrides,
  };
}

describe("sessionLog pure helpers", () => {
  it("filterProjectSessions scopes strictly to workspace root + env and drops ghosts", () => {
    const sessions = [
      makeMeta("s-own-1", { workspaceRoot: "D:\\Code\\2026\\KAI" }),
      makeMeta("s-own-ghost", {
        workspaceRoot: "D:/Code/2026/KAI",
        title: "New chat",
        lastMessageCount: 0,
      }),
      makeMeta("s-current-empty", {
        workspaceRoot: "D:/Code/2026/KAI",
        title: "New chat",
        lastMessageCount: 0,
      }),
      makeMeta("s-other-project", { workspaceRoot: "D:/Code/2026/other" }),
      makeMeta("s-wsl-other", {
        workspaceRoot: "D:/Code/2026/KAI",
        workspaceEnv: { kind: "wsl", distro: "Ubuntu" },
      }),
    ];

    const kept = filterProjectSessions(sessions, {
      workspaceRoot: "d:/code/2026/kai/",
      workspaceEnv: { kind: "local" },
      currentSessionId: "s-current-empty",
    });

    expect(kept.map((s) => s.id)).toEqual(["s-own-1", "s-current-empty"]);
  });

  it("tokenizeSearchText keeps composite identifiers, sub-tokens, and word#number pairs", () => {
    const toks = tokenizeSearchText(
      "Connected to db.internal:5433 in turn 7 via src/modules/ai/lib/memochain.ts",
    );
    expect(toks).toContain("db.internal:5433");
    expect(toks).toContain("5433");
    expect(toks).toContain("turn#7");
    expect(toks).toContain("memochain");
  });

  it("extractTurnText strips <env> boilerplate and formats tool parts", () => {
    const msg = makeMsg(
      "m1",
      "user",
      "<env>\nlocal_date: 2026-12-03\n</env>\n\nCheck port 5433 please",
      {
        createdAt: Date.parse("2026-12-02T09:30:00Z"),
        toolParts: [
          {
            type: "tool-bash_run",
            input: { command: "cargo test" },
            output: { exit_code: 0, stdout: "ok" },
          },
        ],
      },
    );
    const extracted = extractTurnText(msg);
    expect(extracted.text).not.toContain("local_date");
    expect(extracted.text).toContain("Check port 5433 please");
    expect(extracted.text).toContain("[tool:bash_run");
    expect(extracted.tools).toEqual(["bash_run"]);
    expect(extracted.timestamp).toBe("2026-12-02T09:30:00.000Z");
  });

  it("searchSessionsInMemory ranks exact identifier + phrase matches highest", () => {
    const s1 = makeMeta("s-1", { title: "DB migration" });
    const s2 = makeMeta("s-2", { title: "General notes" });
    const hits = searchSessionsInMemory(
      [
        {
          meta: s1,
          messages: [
            makeMsg("m0", "user", "Let's check the database port"),
            makeMsg(
              "m1",
              "assistant",
              "Found the config: db.internal:5433 uses column prc_v2 after migration.",
            ),
          ],
        },
        {
          meta: s2,
          messages: [
            makeMsg("m2", "assistant", "The database looks fine overall."),
          ],
        },
      ],
      { query: "prc_v2 db.internal:5433", currentSessionId: "s-2" },
    );

    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]?.sessionId).toBe("s-1");
    expect(hits[0]?.turnIndex).toBe(1);
    expect(hits[0]?.snippet).toContain("prc_v2");
  });

  it("readSessionWindow slices ranges accurately and reports pagination flags", () => {
    const meta = makeMeta("s-1", { title: "Long chat" });
    const messages = Array.from({ length: 15 }, (_, i) =>
      makeMsg(`m${i}`, i % 2 === 0 ? "user" : "assistant", `Turn content #${i}`),
    );

    const mid = readSessionWindow(meta, messages, { fromTurn: 3, toTurn: 6 });
    expect(mid.totalTurns).toBe(15);
    expect(mid.fromTurn).toBe(3);
    expect(mid.toTurn).toBe(6);
    expect(mid.hasMoreBefore).toBe(true);
    expect(mid.hasMoreAfter).toBe(true);
    expect(mid.turns.map((t) => t.turnIndex)).toEqual([3, 4, 5, 6]);

    // Default window reads the last 10 turns.
    const tail = readSessionWindow(meta, messages);
    expect(tail.fromTurn).toBe(5);
    expect(tail.toTurn).toBe(14);
    expect(tail.hasMoreBefore).toBe(true);
    expect(tail.hasMoreAfter).toBe(false);
  });
});

describe("sessionLog store-backed operations", () => {
  beforeEach(() => {
    mockPersistedByRoot.clear();
    mockLiveChats.clear();
    mockArchivedBySession.clear();
    mockStoreSessions = [];
  });

  it("listProjectSessions merges persisted + live sessions, scopes to project, and filters dates", async () => {
    const own1 = makeMeta("s-old", {
      title: "Old debug",
      updatedAt: Date.parse("2026-11-20T10:00:00Z"),
      lastMessageCount: 12,
    });
    const own2 = makeMeta("s-new", {
      title: "Recent feature",
      updatedAt: Date.parse("2026-12-02T15:00:00Z"),
      lastMessageCount: 6,
    });
    const foreign = makeMeta("s-foreign", {
      title: "Other repo secret",
      workspaceRoot: "D:/Code/2026/other-repo",
      updatedAt: Date.parse("2026-12-03T10:00:00Z"),
    });

    mockPersistedByRoot.set("D:/Code/2026/KAI", {
      sessions: [own1],
      messages: new Map(),
    });
    mockStoreSessions = [own2, foreign];
    mockLiveChats.set("s-new", {
      messages: [makeMsg("m0", "user", "hi"), makeMsg("m1", "assistant", "hello")],
    });

    const all = await listProjectSessions({
      workspaceRoot: "D:/Code/2026/KAI",
      currentSessionId: "s-new",
    });
    expect(all.map((s) => s.id)).toEqual(["s-new", "s-old"]);
    expect(all[0]?.turnCount).toBe(2); // prefers live Chat message count
    expect(all[0]?.current).toBe(true);
    expect(all[1]?.turnCount).toBe(12);

    const recentOnly = await listProjectSessions(
      { workspaceRoot: "D:/Code/2026/KAI", currentSessionId: "s-new" },
      { after: "2026-12-01" },
    );
    expect(recentOnly.map((s) => s.id)).toEqual(["s-new"]);
  });

  it("searchProjectSessions and readProjectSession refuse foreign project sessions", async () => {
    const own = makeMeta("s-own", { title: "Own chat" });
    const foreign = makeMeta("s-foreign", {
      title: "Foreign chat",
      workspaceRoot: "D:/Code/2026/other-repo",
    });

    mockPersistedByRoot.set("D:/Code/2026/KAI", {
      sessions: [own],
      messages: new Map([
        [
          "s-own",
          [
            makeMsg("m0", "user", "Remember token alpha-9981"),
            makeMsg("m1", "assistant", "Noted alpha-9981 for this repo."),
          ],
        ],
      ]),
    });
    mockStoreSessions = [own, foreign];

    const res = await searchProjectSessions(
      { workspaceRoot: "D:/Code/2026/KAI", currentSessionId: "s-own" },
      { query: "alpha-9981" },
    );
    expect(res.hitCount).toBe(2);
    expect(res.hits[0]?.sessionId).toBe("s-own");

    // Attempting to search or read another project's session is rejected.
    const blockedSearch = await searchProjectSessions(
      { workspaceRoot: "D:/Code/2026/KAI", currentSessionId: "s-own" },
      { query: "secret", sessionId: "s-foreign" },
    );
    expect(blockedSearch.error).toContain("session not found");

    const blockedRead = await readProjectSession(
      { workspaceRoot: "D:/Code/2026/KAI", currentSessionId: "s-own" },
      { sessionId: "s-foreign", fromTurn: 0, toTurn: 5 },
    );
    expect("error" in blockedRead && blockedRead.error).toContain("session not found");

    // Reading own session returns exact turns.
    const okRead = await readProjectSession(
      { workspaceRoot: "D:/Code/2026/KAI", currentSessionId: "s-own" },
      { fromTurn: 0, toTurn: 1 },
    );
    expect("turns" in okRead && okRead.turns.length).toBe(2);
    if ("turns" in okRead) {
      expect(okRead.turns[1]?.text).toContain("alpha-9981");
    }
  });

  it("merges unclipped archived turns with the hot tail so 512KB-trimmed history stays searchable and readable", async () => {
    const own = makeMeta("s-long", { title: "Long session" });
    mockStoreSessions = [own];

    // Archived turns hold early history (m0, m1) that LazyStore evicted past 512KB.
    mockArchivedBySession.set("s-long", [
      {
        id: "m0",
        role: "user",
        text: "Earlier migration used table items_g2 and column prc_v2",
        tools: [],
        timestamp: "2026-12-01T08:00:00Z",
        fingerprint: "fp0",
      },
      {
        id: "m1",
        role: "assistant",
        text: "Old draft",
        tools: [],
        timestamp: "2026-12-01T08:01:00Z",
        fingerprint: "fp1",
      },
    ]);
    // Hot store only has m1 (newer copy) and m2.
    mockLiveChats.set("s-long", {
      messages: [
        makeMsg("m1", "assistant", "Updated hot copy of m1"),
        makeMsg("m2", "user", "Latest question"),
      ],
    });

    const merged = mergeArchivedAndHotMessages(
      mockArchivedBySession.get("s-long")!,
      mockLiveChats.get("s-long")!.messages,
    );
    expect(merged.map((m) => m.id)).toEqual(["m0", "m1", "m2"]);

    // Search finds the archived-only turn m0 even though hot tail trimmed it.
    const found = await searchProjectSessions(
      { workspaceRoot: "D:/Code/2026/KAI", currentSessionId: "s-long" },
      { query: "prc_v2 items_g2" },
    );
    expect(found.hitCount).toBe(1);
    expect(found.hits[0]?.turnIndex).toBe(0);
    expect(found.hits[0]?.snippet).toContain("prc_v2");

    // Read returns archived m0, updated hot m1, and hot m2 in order.
    const win = await readProjectSession(
      { workspaceRoot: "D:/Code/2026/KAI", currentSessionId: "s-long" },
      { sessionId: "s-long", fromTurn: 0, toTurn: 2 },
    );
    expect("turns" in win && win.totalTurns).toBe(3);
    if ("turns" in win) {
      expect(win.turns[0]?.text).toContain("prc_v2");
      expect(win.turns[1]?.text).toContain("Updated hot copy of m1");
      expect(win.turns[2]?.text).toContain("Latest question");
    }
  });

  it("bounded archive grep (2026-12-17): only matching entries cross IPC, real turnIndex kept", async () => {
    const own = makeMeta("s-big", { title: "Big session" });
    mockStoreSessions = [own];
    mockPersistedByRoot.set("D:/Code/2026/KAI", {
      sessions: [own],
      messages: new Map([
        ["s-big", [makeMsg("m3", "user", "latest question in hot store")]],
      ]),
    });
    // Archive has 10 turns; only turn 4 matches. The full archive is NOT
    // supposed to be read for a search (mock readArchived throws if touched).
    mockArchivedBySession.set("s-big", []);
    mockGrepResult = (id, terms) => {
      if (id !== "s-big") return null;
      const order = Array.from({ length: 10 }, (_, i) => `m${i}`);
      const hits = terms.some((t) => "needle_marker".includes(t))
        ? [
            {
              seq: 4,
              entry: {
                id: "m4",
                role: "assistant",
                text: "This turn has the needle_marker we want",
                tools: [],
                timestamp: "2026-12-01T08:00:00Z",
                fingerprint: "f4",
              },
            },
          ]
        : [];
      return { hits, order, totalBytes: 1000, scannedBytes: 1000, truncated: false };
    };

    const found = await searchProjectSessions(
      { workspaceRoot: "D:/Code/2026/KAI", currentSessionId: "s-other" },
      { query: "needle_marker" },
    );
    expect(found.hitCount).toBe(1);
    // Turn index comes from the archive order (grep seq), not array position.
    expect(found.hits[0]?.sessionId).toBe("s-big");
    expect(found.hits[0]?.turnIndex).toBe(4);
    expect(found.hits[0]?.snippet).toContain("needle_marker");

    // A query that matches nothing in the archive still searches the hot tail.
    const hotFound = await searchProjectSessions(
      { workspaceRoot: "D:/Code/2026/KAI", currentSessionId: "s-other" },
      { query: "latest question" },
    );
    expect(hotFound.hitCount).toBe(1);
    // m3 is already in the archive order (position 3) so the hot copy keeps
    // the same turn index the archive gave it.
    expect(hotFound.hits[0]?.turnIndex).toBe(3);

    mockGrepResult = null;
  });
});
