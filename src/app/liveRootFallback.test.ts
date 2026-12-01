import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 2026-12-01 report: "after I start a new conversation in a project the
 * agent doesn't know its cwd - it looks into memory and goes to another
 * completely different project."
 *
 * Reproduced on disk (session s-mx4g54bk, project AIWISH): the session META
 * was correctly stamped D:/Code/2026/AIWISH, but the agent's first assistant
 * turn said "Workspace root is C:/Users/Valsinarb (user home dir, deployed
 * here)" and read the WRONG project memory.
 *
 * Root cause: App.tsx's per-project live handle registered
 * getWorkspaceRoot: () => explorerRoot ?? launchCwd ?? home ?? null.
 * For a project that has not been switched-to this boot (Workspaces grid
 * card / session resumed before activation), explorerRoot and launchCwd are
 * both unresolved, so the project's OWN live handle claimed HOME as the
 * workspace root. The chat's makeChatSync prefers the project live handle
 * over the session-anchor fallback, so a LYING handle defeated the correct
 * session meta and the <env> block's workspace_root came out as the user's
 * home directory.
 *
 * Fix: the fallback chain now includes projectRuntime.root (the root the
 * workspace was MOUNTED with, correct from boot) before home. This test
 * source-pins that chain in both places (findCwd + getWorkspaceRoot).
 */

const appSrc = readFileSync(new URL("../app/App.tsx", import.meta.url), "utf8");

describe("project live handle never claims home as workspace root (2026-12-01 cwd bug)", () => {
  // Also check that useWorkspaceCwd itself is seeded with runtime?.root first
  // (2026-12-01 root cause): before this fix, useWorkspaceCwd received
  // `launchCwd ?? home`, so for a never-activated background workspace
  // `explorerRoot` resolved to NON-NULL `home` (`C:/Users/...`) and
  // short-circuited every `explorerRoot ?? launchCwd ?? projectRuntime.root`
  // chain below it (projectRuntime.root was unreachable dead code).
  it("useWorkspaceCwd is seeded with runtime?.root before launchCwd and home", () => {
    expect(appSrc).toMatch(
      /useWorkspaceCwd\(\s*activeTab,\s*tabs,\s*runtime\?\.root \|\| launchCwd \|\| home,?\s*\)/,
    );
    expect(appSrc).not.toMatch(
      /useWorkspaceCwd\(\s*activeTab,\s*tabs,\s*launchCwd \?\? home,?\s*\)/,
    );
  });

  it("getWorkspaceRoot falls back to the project's OWN root before home", () => {
    const re =
      /getWorkspaceRoot: \(\) => explorerRoot \?\? launchCwd \?\? projectRuntime\.root \?\? home \?\? null/;
    // Exactly the fixed chain, in the live handle registration.
    expect(appSrc).toMatch(re);
    // And the chain must NOT fall to home directly (the bug form).
    expect(appSrc).not.toMatch(
      /getWorkspaceRoot: \(\) => explorerRoot \?\? launchCwd \?\? home \?\? null/,
    );
  });

  it("findCwd (terminal fallback) prefers projectRuntime.root over home", () => {
    const re =
      /return explorerRoot \?\? launchCwd \?\? projectRuntime\.root \?\? home \?\? null;/;
    expect(appSrc).toMatch(re);
    // The bare-home fallback inside the live effect is the bug form.
    expect(appSrc).not.toMatch(/return explorerRoot \?\? launchCwd \?\? home \?\? null;/);
  });

  it("the sandbox confinement root never pins to home for a mounted project (pass 2)", () => {
    // Both setSandboxRoot sites + the refreshEffectiveSandboxCache args use
    // the project's own root before home. A home-pinned sandbox root let
    // background-project fs tools read/write anywhere under C:/Users.
    const fixed = /explorerRoot \?\? launchCwd \?\? projectRuntime\.root \?\? home \?\? null/g;
    const matches = [...appSrc.matchAll(fixed)].length;
    // findCwd + getWorkspaceRoot + 2x sandbox sites in the live effect +
    // 2x in onActivateLive = at least 6 occurrences of the hardened chain.
    expect(matches).toBeGreaterThanOrEqual(6);
    // No sandbox-root write may fall to home directly anymore.
    expect(appSrc).not.toMatch(/setSandboxRoot\(explorerRoot \?\? launchCwd \?\? home/);
  });
});

describe("activation-gate fallbacks prefer the project root over home (pass 2)", () => {
  const gateSrc = readFileSync(
    new URL("../app/workspaceActivation.tsx", import.meta.url),
    "utf8",
  );

  it("watchdog and resolve-failure pin the project's own root, not home", () => {
    expect(gateSrc).toMatch(/setRoot\(projectRuntime\?\.root \?\? home \?\? ""\);/);
    expect(gateSrc).not.toMatch(/setRoot\(home \?\? ""\);/);
  });

  it("hydrateSessions receives the project root when the cwd chain is unresolved", () => {
    expect(gateSrc).toMatch(
      /explorerRoot \?\? launchCwd \?\? projectRuntime\?\.root \?\? home \?\? null;/,
    );
    expect(gateSrc).not.toMatch(/explorerRoot \?\? launchCwd \?\? home \?\? null;/);
  });
});

describe("useWorkspaceCwd behavior - never returns home when mounted project root is provided", () => {
  it("returns the mounted project root when explicitRoot is undefined and no terminals exist", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const React = await import("react");
    const { useWorkspaceCwd } = await import("@/modules/tabs/lib/useWorkspaceCwd");
    let observedRoot: string | null = null;
    function Probe({ root }: { root: string | null }) {
      const { explorerRoot } = useWorkspaceCwd(undefined, [], root);
      observedRoot = explorerRoot;
      return null;
    }
    // Simulates an unactivated background Workspaces card (AIWISH) after
    // homeDir() has resolved: runtime.root wins over home.
    const runtimeRoot = "D:/Code/2026/AIWISH";
    const launchCwd: string | null = null;
    const home = "C:/Users/Valsinarb";
    renderToStaticMarkup(
      React.createElement(Probe, { root: runtimeRoot || launchCwd || home }),
    );
    expect(observedRoot).toBe("D:/Code/2026/AIWISH");
  });
});
