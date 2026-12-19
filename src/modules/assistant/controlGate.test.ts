import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Telegram control gate (2026-12-19) — the consent boundary that replaces
 * the desktop approval card for kai_control on the headless assistant path.
 *
 * Pinned invariants:
 *  1. Read actions are open (monitoring) — everything in
 *     CONTROL_MUTATING_ACTIONS is NOT.
 *  2. chat.send / chat.stop only for a session of a BOUND project (matched
 *     by recorded session id OR by workspaceRoot, case/separator-normalized).
 *  3. approval.respond only for a pending approval of a bound session and
 *     never for the desktop-only carve-outs (look_at_screen, bash_run).
 *  4. Everything else mutating (project.*, session.create/delete/rename/
 *     activate, tab.*, settings.set, group.*) is refused.
 *  5. Wiring: kai_control is selectable in the execute tier (not in
 *     GROUP_ALLOWED_TOOLS), the gate wraps it in index.ts, and the wrapper
 *     returns the tool's failure shape instead of calling execute.
 */

const auditAppendMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/modules/ai/lib/audit", () => ({
  auditAppend: auditAppendMock,
  AUDIT_KINDS: { assistantExec: "assistant.exec" },
}));

// Prefs mock: the impure path reads loadAssistantPrefs().boundProjects.
const prefsMock = vi.hoisted(() => ({
  allowed: [] as string[],
  bound: {} as Record<string, { root: string; name: string; sessionId: string | null }>,
}));
vi.mock("./prefs", () => ({
  loadAssistantPrefs: async () => ({
    allowedTools: prefsMock.allowed,
    boundProjects: prefsMock.bound,
  }),
}));

import { CONTROL_MUTATING_ACTIONS } from "@/modules/control/catalog";
import {
  checkAssistantControlAction,
  gateAssistantControlAction,
  isBoundSession,
  isReadOnlyControlAction,
  withAssistantControlGate,
  type BoundProjectMap,
} from "./controlGate";
import {
  GROUP_ALLOWED_TOOLS,
  TOOL_CATALOG,
  toolsInTier,
} from "./toolCatalog";

const here = new URL(".", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, here), "utf8");

const BOUND: BoundProjectMap = {
  "local:d:/code/alpha": { root: "D:/Code/alpha", name: "alpha", sessionId: "s-alpha" },
  "local:/home/u/beta": { root: "/home/u/beta", name: "beta", sessionId: null },
};

describe("gateAssistantControlAction — read vs mutating", () => {
  it("every non-mutating catalog action is allowed with no bindings", () => {
    const reads = [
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
    ];
    for (const action of reads) {
      expect(isReadOnlyControlAction(action), action).toBe(true);
      expect(gateAssistantControlAction({ action, bound: {} }).ok, action).toBe(true);
    }
  });

  it("every CONTROL_MUTATING_ACTIONS entry is NOT a read action", () => {
    for (const action of CONTROL_MUTATING_ACTIONS) {
      expect(isReadOnlyControlAction(action), action).toBe(false);
    }
  });
});

describe("gateAssistantControlAction — bound-project chat actions", () => {
  const bound = BOUND;

  it("chat.send allowed for the binding's recorded session id", () => {
    expect(
      gateAssistantControlAction({
        action: "chat.send",
        args: { sessionId: "s-alpha", text: "hi" },
        bound,
      }),
    ).toEqual({ ok: true });
  });

  it("chat.send denied for an unbound session", () => {
    const r = gateAssistantControlAction({
      action: "chat.send",
      args: { sessionId: "s-stranger", text: "hi" },
      bound,
    });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain("not a bound project");
  });

  it("chat.send denied when no project is bound at all", () => {
    const r = gateAssistantControlAction({
      action: "chat.send",
      args: { sessionId: "s-alpha", text: "hi" },
      bound: {},
    });
    expect(r.ok).toBe(false);
  });

  it("chat.send allowed for another session of a bound project (root match, case/separator-insensitive)", () => {
    // The desktop may have switched sessions since the binding was stored.
    const sessionRoot = (id: string) =>
      id === "s-alpha-2" ? "d:\\code\\ALPHA\\" : null;
    expect(
      gateAssistantControlAction({
        action: "chat.send",
        args: { sessionId: "s-alpha-2", text: "hi" },
        bound,
        sessionRoot,
      }),
    ).toEqual({ ok: true });
  });

  it("chat.stop follows the same bound rule", () => {
    expect(
      gateAssistantControlAction({
        action: "chat.stop",
        args: { sessionId: "s-alpha" },
        bound,
      }).ok,
    ).toBe(true);
    expect(
      gateAssistantControlAction({
        action: "chat.stop",
        args: { sessionId: "s-nope" },
        bound,
      }).ok,
    ).toBe(false);
  });

  it("chat.send / chat.stop require a sessionId", () => {
    for (const action of ["chat.send", "chat.stop"]) {
      const r = gateAssistantControlAction({ action, args: {}, bound });
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.reason).toContain("sessionId");
    }
  });

  it("isBoundSession matches a binding with no sessionId by root only", () => {
    const sessionRoot = (id: string) => (id === "s-beta" ? "/home/u/beta" : null);
    expect(isBoundSession("s-beta", bound, sessionRoot)).toBe(true);
    expect(isBoundSession("s-other", bound, () => "/home/u/other")).toBe(false);
    expect(isBoundSession("", bound)).toBe(false);
  });
});

describe("gateAssistantControlAction — approval.respond", () => {
  const bound = BOUND;

  it("allowed for a pending approval of a bound session", () => {
    expect(
      gateAssistantControlAction({
        action: "approval.respond",
        args: { approvalId: "a1", approved: true },
        bound,
        pending: [{ id: "a1", sessionId: "s-alpha", desktopOnly: false }],
      }),
    ).toEqual({ ok: true });
  });

  it("refused for the desktop-only carve-outs (look_at_screen / bash_run)", () => {
    const r = gateAssistantControlAction({
      action: "approval.respond",
      args: { approvalId: "a2", approved: true },
      bound,
      pending: [{ id: "a2", sessionId: "s-alpha", desktopOnly: true }],
    });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain("desktop");
  });

  it("refused for an unknown / already-answered approval id", () => {
    const r = gateAssistantControlAction({
      action: "approval.respond",
      args: { approvalId: "ghost", approved: true },
      bound,
      pending: [],
    });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain("no pending approval");
  });

  it("refused without an approvalId", () => {
    const r = gateAssistantControlAction({
      action: "approval.respond",
      args: { approved: true },
      bound,
      pending: [],
    });
    expect(r.ok).toBe(false);
  });
});

describe("gateAssistantControlAction — desktop reconfiguration is refused", () => {
  it("project / session / tab / settings / group mutations are denied even when a project is bound", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["project.open", { root: "C:/evil" }],
      ["project.close", { projectId: "local:d:/code/alpha" }],
      ["project.activate", { projectId: "local:d:/code/alpha" }],
      ["session.create", {}],
      ["session.delete", { sessionId: "s-alpha" }],
      ["session.rename", { sessionId: "s-alpha", title: "x" }],
      ["session.activate", { sessionId: "s-alpha" }],
      ["tab.close", { tabId: 1 }],
      ["tab.activate", { tabId: 1 }],
      ["settings.set", { key: "theme", value: "dark" }],
      ["group.send", { groupId: "g", text: "hi" }],
      ["group.end", { groupId: "g" }],
    ];
    for (const [action, args] of cases) {
      const r = gateAssistantControlAction({ action, args, bound: BOUND });
      expect(r.ok, `${action} must be refused from Telegram`).toBe(false);
    }
    // group.list is a READ (monitoring) — allowed.
    expect(gateAssistantControlAction({ action: "group.list", bound: BOUND }).ok).toBe(true);
  });
});

describe("checkAssistantControlAction — impure path, fail closed", () => {
  afterEach(() => {
    prefsMock.bound = {};
  });

  it("reads pass without touching prefs", async () => {
    prefsMock.bound = {};
    expect(await checkAssistantControlAction("project.list", null)).toEqual({ ok: true });
  });

  it("mutating with zero bindings gives the bind hint", async () => {
    prefsMock.bound = {};
    const r = await checkAssistantControlAction("chat.send", { sessionId: "s", text: "x" });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain("bound");
  });

  it("chat.send for the bound session id passes through the impure path", async () => {
    prefsMock.bound = {
      "local:d:/code/alpha": { root: "D:/Code/alpha", name: "alpha", sessionId: "s-alpha" },
    };
    const r = await checkAssistantControlAction("chat.send", {
      sessionId: "s-alpha",
      text: "hello",
    });
    expect(r).toEqual({ ok: true });
  });
});

describe("withAssistantControlGate — wrapper contract", () => {
  beforeEach(() => {
    auditAppendMock.mockClear();
  });

  it("refused call returns the tool failure shape and never runs execute", async () => {
    prefsMock.bound = {
      "local:d:/code/alpha": { root: "D:/Code/alpha", name: "alpha", sessionId: "s-alpha" },
    };
    try {
      const execute = vi.fn(async (_input: unknown) => ({ ok: true, data: "should-not-run" }));
    const toolDef = {
      description: "Observe and control the KAI app itself",
      needsApproval: true,
      execute,
    };
    const wrapped = withAssistantControlGate(toolDef) as typeof toolDef;
    // needsApproval is stripped by the caller; wrapper itself keeps fields.
    expect(wrapped).not.toBe(toolDef);
    const out = await wrapped.execute({ action: "settings.set", args: { key: "theme", value: "dark" } });
    expect(out).toEqual({
      ok: false,
      error: expect.stringContaining("not available from Telegram"),
    });
    expect(execute).not.toHaveBeenCalled();
    expect(auditAppendMock).toHaveBeenCalledWith(
      "assistant.exec",
      "telegram-control-denied",
      expect.stringContaining("settings.set"),
      "",
    );
    } finally {
      prefsMock.bound = {};
    }
  });

  it("read action runs execute unchanged and adds the TELEGRAM RULES line once", async () => {
    const execute = vi.fn(async () => ({ ok: true, data: { projects: [] } }));
    const wrapped = withAssistantControlGate({
      description: "base description",
      execute,
    }) as { description: string; execute: (i: unknown) => Promise<unknown> };
    expect(wrapped.description).toContain("TELEGRAM RULES");
    expect(wrapped.description).toContain("bound");
    const out = await wrapped.execute({ action: "project.list" });
    expect(out).toEqual({ ok: true, data: { projects: [] } });
    expect(execute).toHaveBeenCalledTimes(1);
    // Re-wrapping must not duplicate the rules block.
    const again = withAssistantControlGate(wrapped) as { description: string };
    expect(again.description.split("TELEGRAM RULES").length - 1).toBe(1);
  });
});

describe("wiring pins (source)", () => {
  const index = read("./index.ts");
  const catalog = read("./toolCatalog.ts");

  it("kai_control is selectable in the execute tier and never granted to group members", () => {
    expect(toolsInTier("execute")).toContain("kai_control");
    expect(TOOL_CATALOG.find((t) => t.name === "kai_control")?.tier).toBe("execute");
    expect(GROUP_ALLOWED_TOOLS).not.toContain("kai_control");
    // execute tier is not in the fresh-install default.
    expect(catalog).toContain('t.tier === "read"');
  });

  it("index.ts wraps kai_control with the gate BEFORE the approval strip", () => {
    const idx = index.indexOf('if (id === "kai_control")');
    expect(idx).toBeGreaterThan(-1);
    const block = index.slice(idx, idx + 500);
    expect(block).toContain("withAssistantControlGate({");
    expect(block).toContain("needsApproval: undefined");
    // The generic strip branch must come AFTER the kai_control branch.
    const stripIdx = index.indexOf("if ((tool as { needsApproval?: boolean }).needsApproval === true)");
    expect(stripIdx).toBeGreaterThan(idx);
  });

  it("the capability summary advertises kai_control only when granted", () => {
    expect(index).toContain('if (allowed.has("kai_control"))');
  });
});
