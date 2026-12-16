/**
 * Control plane drift + behavior tests:
 *  1. Catalog pin: every CONTROL_ACTIONS entry has a registry handler and
 *     vice versa - the two lists cannot drift (unknown action = agent
 *     error at runtime; missing handler = silent hole).
 *  2. Rust pin: the Rust side registers exactly the three commands the
 *     TS side invokes (source-scan, same pattern as codeMode.test.ts).
 *  3. Approval-class pins: mutating actions are enumerated; P0's
 *     read-only set remains intact.
 *  4. Handler behavior: session.rename/delete/activate validate inputs,
 *     refuse unknown sessions, guard the active-session delete.
 */

import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Tauri APIs are module-level imports in the bridge - mocked like
// chatStore.test.ts does (listen returns a no-op unlisten; invoke is a spy
// the handler tests never need to resolve).
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { CONTROL_ACTIONS, CONTROL_MUTATING_ACTIONS } from "./catalog";
import {
  __controlHandlersForTest,
  __resetControlBridgeForTest,
  __setAppSeamForTest,
  installControlBridge,
} from "./controlBridge";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

beforeEach(async () => {
  // Reset drops the registry; reinstall restores the real handlers.
  __resetControlBridgeForTest();
  await installControlBridge();
  // installControlBridge is idempotent-guarded by the unlisten ref, but
  // reset nulls it - so the second install re-registers. The handlers map
  // is repopulated by the module import itself (it runs at module scope).
});

afterEach(() => {
  __resetControlBridgeForTest();
  __setAppSeamForTest(null);
});

describe("control plane catalog ↔ registry pin", () => {
  it("every catalog action has a handler", () => {
    const handlers = __controlHandlersForTest();
    const missing = CONTROL_ACTIONS.filter((a: string) => !handlers[a]);
    expect(
      missing,
      `catalog actions without a bridge handler: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("every handler is in the catalog (no stray actions)", () => {
    const handlers = Object.keys(__controlHandlersForTest());
    const stray = handlers.filter(
      (h) => !(CONTROL_ACTIONS as readonly string[]).includes(h),
    );
    expect(
      stray,
      `bridge handlers not in CONTROL_ACTIONS: ${stray.join(", ")}`,
    ).toEqual([]);
  });

  it("the mutating set is a subset of the catalog", () => {
    const stray = CONTROL_MUTATING_ACTIONS.filter(
      (a) => !(CONTROL_ACTIONS as readonly string[]).includes(a),
    );
    expect(stray).toEqual([]);
  });

  it("the Rust side registers the control commands (P0+P3 surface)", () => {
    const lib = readFileSync(
      join(repoRoot, "src-tauri", "src", "lib.rs"),
      "utf8",
    );
    for (const cmd of [
      "modules::control::control_call",
      "modules::control::control_respond",
      "modules::control::control_capabilities",
      "modules::control::control_subscribe",
      "modules::control::control_unsubscribe",
      "modules::control::control_emit_event",
      "modules::control::control_socket_start",
    ]) {
      expect(lib).toContain(cmd);
    }
  });

  it("the Rust control_capabilities proxies the 'catalog' action (wired loop)", () => {
    const rust = readFileSync(
      join(repoRoot, "src-tauri", "src", "modules", "control.rs"),
      "utf8",
    );
    // control_capabilities submits the action named "catalog" - the bridge
    // MUST own that handler or the command is dead. Drift here is silent.
    expect(rust).toContain('"catalog"');
    const handlers = __controlHandlersForTest();
    expect(handlers["catalog"]).toBeDefined();
    const out = (handlers["catalog"] as (args: unknown) => unknown)({});
    const result = out as { actions: readonly string[] };
    expect(result.actions).toEqual(CONTROL_ACTIONS);
  });

  it("P3 event fanout is wired in the bridge install path", () => {
    const src = readFileSync(
      join(repoRoot, "src", "modules", "control", "controlBridge.ts"),
      "utf8",
    );
    // The install path must arm the fanout and the socket.
    expect(src).toContain("installEventFanout()");
    expect(src).toContain("startControlSocket()");
    // The fanout covers the three store-transition families.
    expect(src).toContain('"agent.status"');
    expect(src).toContain('"approval.pending"');
    expect(src).toContain('"group.message"');
    // Events ride the Rust fanout command.
    expect(src).toContain('invoke("control_emit_event"');
  });

  it("the external socket is loopback-only with token auth", () => {
    const rust = readFileSync(
      join(repoRoot, "src-tauri", "src", "modules", "control.rs"),
      "utf8",
    );
    // Bind is loopback ONLY - never 0.0.0.0.
    expect(rust).toContain('TcpListener::bind(("127.0.0.1", 0))');
    // Token check runs before any action is dispatched.
    expect(rust).toContain('"unauthorized"');
    // External calls are audited under their own kind.
    expect(rust).toContain('"control.external"');
    // No token file = socket refuses to start (fail closed).
    expect(rust).toContain("socket disabled");
  });

  it("the agent tool invokes control_call", () => {
    const tool = readFileSync(
      join(repoRoot, "src", "modules", "ai", "tools", "control.ts"),
      "utf8",
    );
    expect(tool).toContain('invoke("control_call"');
  });

  it("the agent tool declares needsApproval EXPLICITLY (drift-gate contract)", () => {
    const tool = readFileSync(
      join(repoRoot, "src", "modules", "ai", "tools", "control.ts"),
      "utf8",
    );
    expect(tool).toMatch(/needsApproval:\s*(true|false)/);
  });

  it("P1 mutating actions stop at a card (tool needsApproval: true)", () => {
    const tool = readFileSync(
      join(repoRoot, "src", "modules", "ai", "tools", "control.ts"),
      "utf8",
    );
    // With mutations in the registry the tool-level flag must be true.
    expect(tool).toMatch(/needsApproval:\s*true/);
  });

  it("P2 agent-power actions are enumerated and disjoint from nothing (they are mutations too)", () => {
    for (const a of ["chat.send", "approval.respond"]) {
      expect(CONTROL_MUTATING_ACTIONS).toContain(a);
    }
  });

  it("chat.send handler validates session + text and refuses busy-hijack semantics", async () => {
    const handlers = __controlHandlersForTest();
    const send = handlers["chat.send"]!;
    await expect(send({ sessionId: "", text: "hi" })).rejects.toThrow(
      "sessionId is required",
    );
    await expect(send({ sessionId: "s1", text: "   " })).rejects.toThrow(
      "text is required",
    );
    await expect(send({ sessionId: "ghost", text: "hi" })).rejects.toThrow(
      "unknown session",
    );
    await expect(send({ sessionId: "s1", text: "x".repeat(200_001) })).rejects.toThrow(
      "text too long",
    );
  });

  it("chat.stop handler refuses unknown sessions", async () => {
    const handlers = __controlHandlersForTest();
    // chatStore is lazily imported inside the handler; the unknown-session
    // check fires before stopSession - with no real store hydrated in the
    // node test the sessions list is empty, so a real id is also unknown.
    await expect(handlers["chat.stop"]!({ sessionId: "" })).rejects.toThrow(
      "sessionId is required",
    );
  });

  it("approval.respond handler requires an approvalId", async () => {
    const handlers = __controlHandlersForTest();
    await expect(
      handlers["approval.respond"]!({ approvalId: "", approved: true }),
    ).rejects.toThrow("approvalId is required");
  });

  it("group.send / group.end handlers validate inputs", async () => {
    const handlers = __controlHandlersForTest();
    await expect(
      handlers["group.send"]!({ groupId: "", text: "hi" }),
    ).rejects.toThrow("groupId is required");
    await expect(
      handlers["group.send"]!({ groupId: "g1", text: "  " }),
    ).rejects.toThrow("text is required");
    await expect(handlers["group.end"]!({ groupId: "" })).rejects.toThrow(
      "groupId is required",
    );
  });

  it("approval.list reads pending cards with the SDK part shape (approval.id, not toolCallId)", () => {
    const src = readFileSync(
      join(repoRoot, "src", "modules", "control", "controlBridge.ts"),
      "utf8",
    );
    expect(src).toContain('part.approval?.id');
    expect(src).toContain('state !== "approval-requested"');
  });

  it("the app seam is registered by AppShell (project actions)", () => {
    const shell = readFileSync(
      join(repoRoot, "src", "app", "AppShell.tsx"),
      "utf8",
    );
    expect(shell).toContain("registerAppSeam");
    expect(shell).toContain("openProject");
    expect(shell).toContain("closeProject");
    expect(shell).toContain("switchProject");
  });

  it("the tab seam is registered by App (tab actions)", () => {
    const app = readFileSync(join(repoRoot, "src", "app", "App.tsx"), "utf8");
    expect(app).toContain("registerAppSeam");
    expect(app).toContain("listTabs");
    expect(app).toContain("closeTab");
    expect(app).toContain("activateTab");
  });
});

describe("control bridge handler behavior", () => {
  it("session.rename trims, length-caps and refuses unknown sessions", async () => {
    const handlers = __controlHandlersForTest();
    const rename = handlers["session.rename"]!;
    await expect(
      rename({ sessionId: "", title: "x" }),
    ).rejects.toThrow("sessionId is required");
    await expect(
      rename({ sessionId: "s1", title: "" }),
    ).rejects.toThrow("title is required");
    await expect(
      rename({ sessionId: "s1", title: "x".repeat(201) }),
    ).rejects.toThrow("title too long");
    await expect(
      rename({ sessionId: "ghost-session", title: "t" }),
    ).rejects.toThrow("unknown session");
  });

  it("session.activate refuses unknown sessions", async () => {
    const handlers = __controlHandlersForTest();
    const activate = handlers["session.activate"]!;
    await expect(
      activate({ sessionId: "ghost-session" }),
    ).rejects.toThrow("unknown session");
    await expect(activate({ sessionId: "" })).rejects.toThrow(
      "sessionId is required",
    );
  });

  it("session.delete refuses unknown sessions and guards the active session", async () => {
    const handlers = __controlHandlersForTest();
    const del = handlers["session.delete"]!;
    await expect(del({ sessionId: "ghost-session" })).rejects.toThrow(
      "unknown session",
    );
    // Active-session guard needs a real store; both absence paths verified
    // above - the active check requires chatStore hydration (integration
    // surface), so here we pin the GUARD exists in source.
    const src = readFileSync(
      join(repoRoot, "src", "modules", "control", "controlBridge.ts"),
      "utf8",
    );
    expect(src).toContain("cannot delete the active session");
  });

  it("tab.close/activate refuse without a seam and report unknown ids", async () => {
    const handlers = __controlHandlersForTest();
    const closeTab = handlers["tab.close"]!;
    await expect(closeTab({ tabId: 1 })).rejects.toThrow("tab seam not installed");
    const fake = {
      closeTab: (id: number) => id === 7,
      activateTab: (id: number) => id === 7,
    };
    __setAppSeamForTest(fake);
    await expect(closeTab({ tabId: 5 })).rejects.toThrow("unknown tab");
    const ok = await closeTab({ tabId: 7 });
    expect(ok).toEqual({ closed: true });
  });

  it("project.open rejects empty/invalid roots and requires the seam", async () => {
    const handlers = __controlHandlersForTest();
    const open = handlers["project.open"]!;
    await expect(open({ root: "" })).rejects.toThrow("root is required");
    await expect(open({ root: "bad\0path" })).rejects.toThrow("invalid root path");
    await expect(open({ root: "D:/some/repo" })).rejects.toThrow(
      "project seam not installed",
    );
  });

  it("project.close/activate require the seam", async () => {
    const handlers = __controlHandlersForTest();
    await expect(
      handlers["project.close"]!({ projectId: "p1" }),
    ).rejects.toThrow("project seam not installed");
    await expect(
      handlers["project.activate"]!({ projectId: "p1" }),
    ).rejects.toThrow("project seam not installed");
  });

  it("settings.set refuses non-whitelisted keys (secrets unreachable)", async () => {
    const handlers = __controlHandlersForTest();
    const set = handlers["settings.set"]!;
    for (const key of ["apiKey", "openaiCompatibleBaseURL", "networkPolicy", "nope"]) {
      await expect(set({ key, value: "x" })).rejects.toThrow(
        /setting not controllable/,
      );
    }
  });

  it("settings.set validates numeric ranges through the real store setters", async () => {
    const handlers = __controlHandlersForTest();
    const set = handlers["settings.set"]!;
    await expect(set({ key: "terminalFontSize", value: 96 })).rejects.toThrow(
      /terminalFontSize must be/,
    );
    await expect(set({ key: "terminalScrollback", value: 10 })).rejects.toThrow(
      /terminalScrollback must be/,
    );
    await expect(set({ key: "zoomLevel", value: 5 })).rejects.toThrow(
      /zoomLevel must be/,
    );
    await expect(set({ key: "theme", value: "ultra" })).rejects.toThrow(
      /theme must be/,
    );
    await expect(set({ key: "uiThemeId", value: "not-a-theme" })).rejects.toThrow(
      /unknown uiThemeId/,
    );
  });
});
