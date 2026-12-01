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
});
