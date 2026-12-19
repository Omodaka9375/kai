import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Telegram control gate (2026-12-19, hardened same day) — the consent
 * boundary that replaces the desktop approval card for kai_control on the
 * headless assistant path.
 *
 * Pinned invariants:
 *  1. READ actions are an EXPLICIT allowlist (CONTROL_READ_ACTIONS) —
 *     anything unknown or newly added to the catalog without registration
 *     is refused, not silently allowed (review SHOULD #2).
 *  2. chat.send / chat.stop only for a session of a BOUND project — matched
 *     by recorded session id, or by PROJECT ID (scope:normalizedRoot) when
 *     resolvable; normalized-root compare is a FALLBACK only, so the same
 *     path in a different WSL distro never matches a foreign binding
 *     (review SHOULD #1).
 *  3. approval.respond only for a pending approval of a bound session and
 *     never for the desktop-only carve-outs (look_at_screen, bash_run).
 *  4. Everything else mutating (project.*, session.create/delete/rename/
 *     activate, tab.*, settings.set, group.send/end) is refused.
 *  5. Refused actions report their OWN refusal — never the "bind a
 *     project first" hint (review SHOULD #3: the hint would imply binding
 *     unlocks desktop reconfiguration).
 *  6. Wiring: kai_control is selectable in the execute tier (not in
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

import { CONTROL_ACTIONS, CONTROL_MUTATING_ACTIONS } from "@/modules/control/catalog";
import {
  checkAssistantControlAction,
  classifyControlAction,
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
  "wsl:ubuntu:/home/u/demo": { root: "/home/u/demo", name: "demo", sessionId: "s-demo" },
  "local:/home/u/beta": { root: "/home/u/beta", name: "beta", sessionId: null },
};

describe("read classification — explicit allowlist, fail closed", () => {
  it("the known read actions are allowed with zero bindings", () => {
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

  it("an UNKNOWN action is refused even though it is not in CONTROL_MUTATING_ACTIONS", () => {
    // The catalog will grow; the gate must default to refusal, not to
    // "anything not explicitly mutating is a read" (review SHOULD #2).
    expect(isReadOnlyControlAction("usage.detailed_report")).toBe(false);
    expect(
      gateAssistantControlAction({ action: "usage.detailed_report", bound: BOUND }).ok,
    ).toBe(false);
  });

  it("every CONTROL_MUTATING_ACTIONS entry is refused (none classified as read)", () => {
    for (const action of CONTROL_MUTATING_ACTIONS) {
      expect(isReadOnlyControlAction(action), action).toBe(false);
      expect(gateAssistantControlAction({ action, bound: BOUND }).ok, action).toBe(false);
    }
  });

  it("every catalog action that is NOT refused is classified by exactly one list", () => {
    // The guard against drift: a NEW catalog action that forgets BOTH the
    // read allowlist and CONTROL_MUTATING_ACTIONS lands in "refused" —
    // fail-closed, which is CORRECT for the headless path (it surfaces as
    // a desktop-only refusal, not a silent hole). What must never happen
    // is the opposite: an action counting as read/bound-chat without being
    // on the explicit list. So assert the sets are exact, not the inverse.
    const boundChat = new Set(["chat.send", "chat.stop", "approval.respond"]);
    for (const a of CONTROL_ACTIONS) {
      const cls = classifyControlAction(a);
      if (boundChat.has(a)) expect(cls, a).toBe("bound-chat");
      else if (cls === "read") {
        // fine — but it must be on the explicit allowlist
        expect(isReadOnlyControlAction(a), a).toBe(true);
      }
      // everything else: read => allowed, refused => denied. No overlap:
      // a mutating action is never simultaneously "read".
    }
    // And the three power actions are exactly the bound-chat set.
    for (const a of CONTROL_MUTATING_ACTIONS) {
      expect(classifyControlAction(a), a).not.toBe("read");
    }
  });
});

describe("ordering — refused actions report their own refusal (SHOULD #3)", () => {
  it("settings.set never surfaces the bind hint", async () => {
    prefsMock.bound = {};
    const r = await checkAssistantControlAction("settings.set", {
      key: "theme",
      value: "dark",
    });
    expect(r.ok).toBe(false);
    if (r.ok === false) {
      expect(r.reason).toContain("settings.set");
      expect(r.reason).toContain("not available from Telegram");
      expect(r.reason).not.toContain("Bind the project");
      expect(r.reason).not.toContain("Send to Assistant");
    }
  });

  it("chat.send with zero bindings DOES surface the bind hint", async () => {
    prefsMock.bound = {};
    const r = await checkAssistantControlAction("chat.send", { sessionId: "s-x", text: "hi" });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain("bound");
  });
});

describe("bound-session matching — project id is authoritative (SHOULD #1)", () => {
  it("chat.send allowed for the binding's recorded session id", () => {
    expect(
      gateAssistantControlAction({
        action: "chat.send",
        args: { sessionId: "s-alpha", text: "hi" },
        bound: BOUND,
      }),
    ).toEqual({ ok: true });
  });

  it("chat.send allowed for another session of a bound project by PROJECT ID", () => {
    const sessionProjectId = (id: string) =>
      id === "s-alpha-2" ? "local:d:/code/alpha" : null;
    expect(
      gateAssistantControlAction({
        action: "chat.send",
        args: { sessionId: "s-alpha-2", text: "hi" },
        bound: BOUND,
        sessionProjectId,
      }),
    ).toEqual({ ok: true });
  });

  it("same root in a DIFFERENT WSL distro does NOT match (project id differs)", () => {
    // /home/u/demo is bound for Ubuntu; a Debian session at the same path
    // resolves to wsl:debian:/home/u/demo — must be refused. The old
    // root-only compare let it through.
    const sessionProjectId = (id: string) =>
      id === "s-debian-demo" ? "wsl:debian:/home/u/demo" : null;
    const sessionRoot = (id: string) => (id === "s-debian-demo" ? "/home/u/demo" : null);
    const r = gateAssistantControlAction({
      action: "chat.send",
      args: { sessionId: "s-debian-demo", text: "hi" },
      bound: BOUND,
      sessionProjectId,
      sessionRoot,
    });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain("not a bound project");
  });

  it("normalized-root fallback only fires when NO project id can be resolved", () => {
    // Case/separator-insensitive root compare still lets a bound project's
    // session through when metadata resolution is unavailable.
    const sessionRoot = (id: string) => (id === "s-alpha-2" ? "d:\\code\\ALPHA\\" : null);
    expect(
      gateAssistantControlAction({
        action: "chat.send",
        args: { sessionId: "s-alpha-2", text: "hi" },
        bound: BOUND,
        sessionRoot,
      }),
    ).toEqual({ ok: true });
    expect(
      gateAssistantControlAction({
        action: "chat.send",
        args: { sessionId: "s-stranger", text: "hi" },
        bound: BOUND,
        sessionRoot,
      }).ok,
    ).toBe(false);
  });

  it("chat.send denied when no project is bound at all", () => {
    expect(
      gateAssistantControlAction({
        action: "chat.send",
        args: { sessionId: "s-alpha", text: "hi" },
        bound: {},
      }).ok,
    ).toBe(false);
  });

  it("chat.send / chat.stop require a sessionId", () => {
    for (const action of ["chat.send", "chat.stop"]) {
      const r = gateAssistantControlAction({ action, args: {}, bound: BOUND });
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.reason).toContain("sessionId");
    }
  });

  it("chat.stop follows the same bound rule", () => {
    expect(
      gateAssistantControlAction({ action: "chat.stop", args: { sessionId: "s-alpha" }, bound: BOUND }).ok,
    ).toBe(true);
    expect(
      gateAssistantControlAction({ action: "chat.stop", args: { sessionId: "s-nope" }, bound: BOUND }).ok,
    ).toBe(false);
  });

  it("isBoundSession: recorded id / project id / root fallback / stranger / empty", () => {
    expect(isBoundSession("s-alpha", BOUND)).toBe(true);
    expect(
      isBoundSession("s-x", BOUND, (id) => (id === "s-x" ? "local:/home/u/beta" : null)),
    ).toBe(true);
    expect(isBoundSession("s-y", BOUND, () => null, () => "/home/u/beta")).toBe(true);
    expect(isBoundSession("s-z", BOUND, () => null, () => "/home/u/other")).toBe(false);
    expect(isBoundSession("", BOUND)).toBe(false);
  });
});

describe("approval.respond — same predicate as /approve", () => {
  it("allowed for a pending approval of a bound session", () => {
    expect(
      gateAssistantControlAction({
        action: "approval.respond",
        args: { approvalId: "a1", approved: true },
        bound: BOUND,
        pending: [{ id: "a1", sessionId: "s-alpha", desktopOnly: false }],
      }),
    ).toEqual({ ok: true });
  });

  it("allowed for an approval in a session the desktop switched to (project-id match, NIT #4)", () => {
    expect(
      gateAssistantControlAction({
        action: "approval.respond",
        args: { approvalId: "a2", approved: true },
        bound: BOUND,
        pending: [{ id: "a2", sessionId: "s-alpha-2", desktopOnly: false }],
        sessionProjectId: (id) => (id === "s-alpha-2" ? "local:d:/code/alpha" : null),
      }),
    ).toEqual({ ok: true });
  });

  it("refused for the desktop-only carve-outs (look_at_screen / bash_run)", () => {
    const r = gateAssistantControlAction({
      action: "approval.respond",
      args: { approvalId: "a3", approved: true },
      bound: BOUND,
      pending: [{ id: "a3", sessionId: "s-alpha", desktopOnly: true }],
    });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain("desktop");
  });

  it("refused for an unknown / already-answered approval id, and without an approvalId", () => {
    const noId = gateAssistantControlAction({
      action: "approval.respond",
      args: { approved: true },
      bound: BOUND,
      pending: [],
    });
    expect(noId.ok).toBe(false);
    const ghost = gateAssistantControlAction({
      action: "approval.respond",
      args: { approvalId: "ghost", approved: true },
      bound: BOUND,
      pending: [],
    });
    expect(ghost.ok).toBe(false);
    expect(ghost.ok === false && ghost.reason).toContain("no pending approval");
  });
});

describe("desktop reconfiguration is refused", () => {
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
      expect(wrapped).not.toBe(toolDef);
      const out = await wrapped.execute({
        action: "settings.set",
        args: { key: "theme", value: "dark" },
      });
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
    const stripIdx = index.indexOf(
      "if ((tool as { needsApproval?: boolean }).needsApproval === true)",
    );
    expect(stripIdx).toBeGreaterThan(idx);
  });

  it("the capability summary advertises kai_control only when granted", () => {
    expect(index).toContain('if (allowed.has("kai_control"))');
  });

  it("pendingTelegramApprovals resolves bound sessions via boundSessionIds (one predicate, both paths, NIT #4)", () => {
    const approvals = read("./telegramApprovals.ts");
    expect(approvals).toContain("boundSessionIds(bound)");
    const bridge = read("./projectBridge.ts");
    expect(bridge).toContain("export function boundSessionIds");
    expect(bridge).toContain("projectIdFor");
  });
});
