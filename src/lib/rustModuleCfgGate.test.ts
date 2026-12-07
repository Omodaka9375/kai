import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * LINT GUARD — no Rust module may be whole-gated by an inner `#![cfg(...)]`.
 *
 * Real past mistake (hit THREE times, worst instance 797e824 / 2026-09-17):
 * `wsl.rs` carried an inner `#![cfg(windows)]`, stripping the whole module on
 * non-Windows, while `generate_handler!` in lib.rs registered its commands
 * unconditionally → `E0433: could not find sandbox_wsl_setup` on the Linux CI
 * build, which a Windows dev box can never see (the cfg arm isn't compiled
 * here at all). Earlier occurrences of the same class: cfg-gated imports
 * (de4b55a) and Windows-only helpers flagged dead-code on Linux.
 *
 * The fix is architectural and now mandatory: modules COMPILE EVERYWHERE and
 * gate their INTERNALS (functions, imports, impl blocks) with item-level
 * `#[cfg(...)]`. That way name resolution is checked on every platform even
 * when the bodies are cfg'd out. The only acceptable Windows-only modules are
 * leaf modules like `pty::job` / `shell::job` whose parent gates the `mod`
 * item AND every reference — those use OUTER `#[cfg(...)] mod x;`, not inner
 * `#![cfg(...)]`, and are matched by neither pattern this gate bans.
 *
 * If this fails: remove the inner `#![cfg(...)]`, gate the contents instead
 * (item-level `#[cfg(...)]` / `#[cfg_attr(not(windows), allow(dead_code))]`
 * on helpers used only from gated code), and check every
 * `generate_handler!` entry and un-gated caller.
 */

const SRC = fileURLToPath(new URL("../../src-tauri/src", import.meta.url));

function rsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...rsFiles(p));
    else if (entry.name.endsWith(".rs")) out.push(p);
  }
  return out;
}

describe("rust module cfg gate — no whole-module inner #![cfg(...)]", () => {
  const files = rsFiles(SRC);

  it("scanned a real codebase (guard against a broken walk)", () => {
    expect(files.length).toBeGreaterThan(30);
  });

  it("no .rs file under src-tauri/src uses an inner #![cfg(...)] attribute", () => {
    const violations: { file: string; line: number; text: string }[] = [];
    for (const f of files) {
      readFileSync(f, "utf8").split("\n").forEach((l, i) => {
        if (/^\s*#!\[cfg\(/.test(l)) {
          violations.push({ file: f, line: i + 1, text: l.trim() });
        }
      });
    }
    const pretty = violations
      .map((v) => `${v.file}:${v.line}: ${v.text}`)
      .join("\n");
    expect(
      violations,
      `Inner #![cfg(...)] found — this is the wsl.rs E0433 trap (Linux CI: ` +
        `cannot find function, name-checked only on Windows). The module must ` +
        `compile everywhere: drop the inner gate, gate the internals with ` +
        `item-level #[cfg(...)] instead. Violations:\n${pretty}`,
    ).toEqual([]);
  });
});
