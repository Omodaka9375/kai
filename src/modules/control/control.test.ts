/**
 * Control plane drift + behavior tests:
 *  1. Catalog pin: every CONTROL_ACTIONS entry has a registry handler and
 *     vice versa - the two lists cannot drift (unknown action = agent
 *     error at runtime; missing handler = silent hole).
 *  2. Rust pin: the Rust side registers exactly the three commands the
 *     TS side invokes (source-scan, same pattern as codeMode.test.ts).
 *  3. Read-only pin: P0 catalog carries NO mutating action name.
 */

import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CONTROL_ACTIONS } from "./catalog";
import {
  __controlHandlersForTest,
  __resetControlBridgeForTest,
} from "./controlBridge";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

afterEach(() => {
  __resetControlBridgeForTest();
});

describe("control plane catalog ↔ registry pin", () => {
  it("every catalog action has a handler", () => {
    const handlers = __controlHandlersForTest();
    const missing = CONTROL_ACTIONS.filter(
      (a: string) => !handlers[a],
    );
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

  it("the Rust side registers the three control commands", () => {
    const lib = readFileSync(
      join(repoRoot, "src-tauri", "src", "lib.rs"),
      "utf8",
    );
    for (const cmd of [
      "modules::control::control_call",
      "modules::control::control_respond",
      "modules::control::control_capabilities",
    ]) {
      expect(lib).toContain(cmd);
    }
  });

  it("the agent tool invokes control_call", () => {
    const tool = readFileSync(
      join(repoRoot, "src", "modules", "ai", "tools", "control.ts"),
      "utf8",
    );
    expect(tool).toContain('invoke("control_call"');
  });

  it("P0 catalog is read-only (no mutating action names)", () => {
    const mutating = CONTROL_ACTIONS.filter((a: string) =>
      /^(open|close|create|delete|activate|set|update|rename|send|stop|respond)\./.test(a),
    );
    expect(
      mutating,
      `P0 must be read-only; mutating actions present: ${mutating.join(", ")}`,
    ).toEqual([]);
  });

  it("the agent tool declares needsApproval EXPLICITLY (drift-gate contract)", () => {
    const tool = readFileSync(
      join(repoRoot, "src", "modules", "ai", "tools", "control.ts"),
      "utf8",
    );
    expect(tool).toMatch(/needsApproval:\s*(true|false)/);
  });
});
