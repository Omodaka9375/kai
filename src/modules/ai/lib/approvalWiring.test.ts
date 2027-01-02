import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Source-contract tests for the approval pipeline (same style as
 * fenceCoverage.test.ts): the denial latch only protects the agent if EVERY
 * path that resolves an approval routes through it. A refactor that calls
 * addToolApprovalResponse directly re-opens the race this guards against —
 * so pin the wiring.
 */

const src = (rel: string): string =>
  readFileSync(resolve(__dirname, rel), "utf8");

describe("approval responses flow through the denial latch", () => {
  const bridge = src("../components/AgentRunBridge.tsx");

  it("NO OS notification popups — the rail's awaiting-dot is the only attention signal", () => {
    // 2026-10-29: the agent pipeline no longer fires OS popups at all.
    // Running/awaiting/idle are live in the project rail dot; "needs
    // your input" pulses violet there. Any re-introduction of popups
    // must be a scoped, deliberate decision — pin the absence.
    expect(bridge).not.toContain("notifyBackgroundAgent");
  });

  it("Allow/Ask cycling updates the session mode consumed by the bridge", () => {
    const store = src("../store/chatStore.ts");
    const toggle = store.slice(
      store.indexOf("cycleAutoApprove: () => {"),
      store.indexOf("autoApprovedIds:", store.indexOf("cycleAutoApprove: () => {")),
    );
    expect(toggle).toContain("get().setAutoApprove(next)");
    expect(toggle).not.toContain("set({ autoApprove: next })");
    // 2026-11-25 TRUST GATE: the presentation field routes through the
    // effective (trust-gated) mode so the shield toggle paints Ask on an
    // untrusted project even when the stored mode is Allow.
    expect(store).toContain("autoApprove: nextActiveId ? effectiveSessionAutoApprove(nextActiveId) : \"off\"");
  });

  it("AgentRunBridge imports the latch", () => {
    expect(bridge).toMatch(/from "\.\.\/lib\/approvalLatch"/);
  });

  it("every approval response flows through the latch-guarded respond()", () => {
    // The bridge must have NO direct SDK applier call: respond() goes through
    // applyApprovalResponseToChat (which delegates to the SDK for the normal
    // last-message case and handles stranded parts itself — ai@6.0.168's
    // addToolApprovalResponse only rewrites the LAST message, so a part
    // stranded under a ride-along message made every response a silent
    // no-op). The deferred auto-approve and allowlist paths call
    // respond(id, true) instead of applying responses directly.
    const sdkCalls = bridge.match(/addToolApprovalResponse\(/g) ?? [];
    expect(sdkCalls.length).toBe(0);
    // TWO call sites, both INSIDE the single latch-guarded respond()
    // closure (2027-01-02): the captured Chat, then - when that instance
    // was LRU-evicted and re-created by another surface - the live
    // instance resolved via getOrCreateChat. Still one choke point.
    const helperCalls = bridge.match(/applyApprovalResponseToChat\(/g) ?? [];
    expect(helperCalls.length).toBe(2);
    expect(bridge).toMatch(/if \(respond\(id, true\)\) \{/);
    // No persistent per-command grants: compound shell commands cannot
    // create an invisible bypass around per-call review.
    expect(bridge).not.toContain("isCommandAllowed");
    // 2026-11-16 fix: the Ask-mode gate is grant-aware now (an ALWAYS-ALLOW
    // granted tool responds in Ask mode too) — pin the grant-aware shape.
    expect(bridge).toContain(
      'if (autoApprove !== "all") {\n          if (!granted) continue;',
    );
    expect(bridge).toContain(
      "else if (STANDING_AUTHORITY_TOOLS.has(toolName) && !granted)",
    );
    // The SDK applier lives in exactly ONE place: the helper's normal path
    // (./approvalResponses, extracted 2026-11-10; chatStore re-exports it).
    const helper = src("../store/approvalResponses.ts");
    const sdkInHelper = helper.match(/addToolApprovalResponse\(/g) ?? [];
    expect(sdkInHelper.length).toBe(1);
    // And no second applier appeared anywhere in the store layer.
    const store = src("../store/chatStore.ts");
    const sdkInStore = store.match(/addToolApprovalResponse\(/g) ?? [];
    expect(sdkInStore.length).toBe(0);
  });

  it("respond() checks the latch at CALL time (both directions)", () => {
    expect(bridge).toMatch(/if \(!approved\) noteApprovalDenied\(id\);/);
    // `return false` (not bare `return`): respond reports whether the
    // response APPLIED so the auto-approve effect latches only real ones
    // (2026-11-20 card-stall fix). The latch check itself is unchanged.
    expect(bridge).toMatch(/else if \(isApprovalDenied\(id\)\) return false;/);
  });

  it("the stale-approval reaper latches reaped ids as denials", () => {
    const store = src("../store/chatStore.ts");
    const reaper = store.slice(
      store.indexOf("function releaseStaleApprovalsOnly"),
      store.indexOf("function stripIncompleteToolMessages"),
    );
    expect(reaper).toContain("noteApprovalDenied");
  });

  it("the store responders are latch-guarded too (diff-tab path)", () => {
    const store = src("../store/chatStore.ts");
    // Anchor on the implementation arrow (unique — the interface uses a
    // bare `=> void;` signature without the destructured body). Carries an
    // optional denial `reason` since 2026-11-17 (the model needs to see WHY
    // it was denied; a bare execution-denied made it improvise).
    const anchor = "respondToApproval: (approvalId, approved, reason) => {";
    const start = store.indexOf(anchor);
    expect(start).toBeGreaterThan(-1);
    const respond = store.slice(start, start + 600);
    expect(respond).toContain("noteApprovalDenied");
    expect(respond).toContain("isApprovalDenied");
  });

  it("denials carry a reason the model can act on (2026-11-17)", () => {
    const helper = src("../store/approvalResponses.ts");
    // The helper applies the default deny reason whenever none was given,
    // and forwards it into the SDK applier + the stranded-part rewrite.
    expect(helper).toContain("DEFAULT_DENY_REASON");
    expect(helper).toMatch(
      /const effectiveReason = !approved \? \(reason \?\? DEFAULT_DENY_REASON\) : undefined;/,
    );
    expect(helper).toMatch(
      /addToolApprovalResponse\(\{ id: approvalId, approved, reason: effectiveReason \}\)/,
    );
    expect(helper).toMatch(
      /approval: \{ id: approvalId, approved, reason: effectiveReason \}/,
    );
    // Persona denials (group chat) carry the same default reason.
    const group = src("../store/groupChatStore.ts");
    expect(group).toContain("DEFAULT_DENY_REASON_PERSONA");
  });

});
