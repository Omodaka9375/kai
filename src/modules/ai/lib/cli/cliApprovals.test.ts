import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetCliApprovalsForTests,
  cancelPendingCliApprovals,
  isCliApproval,
  registerCliApproval,
  resolveCliApproval,
} from "./cliApprovals";
import { __resetApprovalLatchForTests } from "../approvalLatch";

/**
 * CLI approval coordinator tests (Phase A4, docs/subscription-oauth.md
 * section 8.3). The invariant under test: a CLI permission request behaves
 * EXACTLY like a BYOK tool approval at the chatStore level — one
 * respondToApproval path, one monotonic deny latch, session-scoped cancel —
 * while the actual answer goes to the CLI protocol instead of the SDK.
 */

const here = new URL(".", import.meta.url);
const chatStoreSource = readFileSync(
  new URL("../../store/chatStore.ts", here),
  "utf8",
);

beforeEach(() => {
  __resetApprovalLatchForTests();
  __resetCliApprovalsForTests();
});

describe("cliApprovals coordinator", () => {
  it("registers a card approval under a caller-supplied id and answers it once", () => {
    const respond = vi.fn();
    const id = registerCliApproval({
      sessionId: "s1",
      approvalId: "card-1",
      label: "Run command",
      detail: "git add -A",
      toolName: "Bash",
      respond,
    });
    expect(id).toBe("card-1");
    expect(isCliApproval("card-1")).toBe(true);

    expect(resolveCliApproval("card-1", true, undefined)).toBe(true);
    expect(respond).toHaveBeenCalledWith(true, undefined);
    // Resolved: second click is a no-op, no double-answer to the CLI.
    expect(isCliApproval("card-1")).toBe(false);
    expect(resolveCliApproval("card-1", true)).toBe(false);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("auto-approved registrations answer the CLI immediately and show no card", () => {
    const respond = vi.fn();
    const id = registerCliApproval({
      sessionId: "s1",
      label: "Run command",
      respond,
      autoApproved: true,
    });
    expect(respond).toHaveBeenCalledWith(true);
    expect(isCliApproval(id)).toBe(false); // never carded
  });

  it("latches a denial: a later approve of the same id cannot re-permit it", () => {
    const respond = vi.fn();
    registerCliApproval({
      sessionId: "s1",
      approvalId: "card-2",
      label: "Edit file",
      respond,
    });
    expect(resolveCliApproval("card-2", false, "User denied this action")).toBe(true);
    expect(respond).toHaveBeenCalledWith(false, "User denied this action");
    // Monotonic: approved:false then approved:true must NOT answer again.
    expect(resolveCliApproval("card-2", true)).toBe(false);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("cancelPending denies only the session's live approvals", () => {
    const a = vi.fn();
    const b = vi.fn();
    registerCliApproval({ sessionId: "s1", approvalId: "a", label: "x", respond: a });
    registerCliApproval({ sessionId: "s2", approvalId: "b", label: "x", respond: b });
    cancelPendingCliApprovals("s1");
    expect(a).toHaveBeenCalledWith(false, expect.stringContaining("stopped"));
    expect(b).not.toHaveBeenCalled();
    expect(isCliApproval("a")).toBe(false);
    expect(isCliApproval("b")).toBe(true);
  });

  it("survives a responder that throws (dead CLI process)", () => {
    const respond = vi.fn(() => {
      throw new Error("stdin closed");
    });
    registerCliApproval({ sessionId: "s1", approvalId: "c", label: "x", respond });
    expect(() => resolveCliApproval("c", false)).not.toThrow();
    expect(isCliApproval("c")).toBe(false);
  });
});

describe("chatStore CLI routing pin", () => {
  it("respondToApproval handles CLI approvals before any SDK responder runs", () => {
    // Order contract: the monotonic latch fires first (same semantics as SDK
    // cards), then the CLI branch answers the protocol and flips the card.
    // BOTH must run before the SDK's addToolApprovalResponse path — CLI ids
    // are foreign to the SDK and would fall into the no-responder hole.
    const i = chatStoreSource.indexOf("respondToApproval: (approvalId, approved, reason) =>");
    expect(i).toBeGreaterThan(-1);
    const body = chatStoreSource.slice(i, i + 2500);
    const latchPos = body.indexOf("noteApprovalDenied(approvalId)");
    const cliPos = body.indexOf("isCliApproval(approvalId)");
    expect(latchPos).toBeGreaterThan(-1);
    expect(cliPos).toBeGreaterThan(latchPos);
    expect(body).toContain("resolveCliApproval(approvalId, approved, reason)");
    expect(body).toContain("applyApprovalResponseToChat");
    expect(body).toContain("findApprovalOwner(approvalId)");
    expect(chatStoreSource).toContain('import { isCliApproval, resolveCliApproval } from "../lib/cli/cliApprovals";');
  });
});
