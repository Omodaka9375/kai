import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * ARCHITECTURE GUARD — one LazyStore per store file, never per call.
 *
 * Real past mistake (2026-12-05, freeze round 3): the cross-scope session
 * helpers (`loadMessagesForRoot`, `saveSessionsListForRoot`, …) each
 * constructed `new LazyStore(path)` PER CALL. LazyStore re-reads and
 * JSON.parses the WHOLE store file at construction — with several Workspaces
 * projects streaming, that was a multi-MB read+parse on the webview main
 * thread on every ~300ms persist flush per project. The fix (cd71afe) caches
 * one instance per path in `scopedStore()`; this gate makes the regression
 * impossible instead of relying on reviewers remembering the freeze.
 *
 * If this fails: you re-introduced a per-call store. Route the call through
 * `scopedStore(path)` (cached) or the module `store` (active scope). The
 * migration routine is the ONLY allowed one-shot constructor — it runs once
 * per boot on a cold path.
 */

const SESSIONS_TS = fileURLToPath(
  new URL("./sessions.ts", import.meta.url),
);

/** Helpers that run on the per-flush / per-step hot path. */
const HOT_PATH_FNS = [
  "loadAllForRoot",
  "loadMessagesForRoot",
  "saveSessionsListForRoot",
  "saveActiveIdForRoot",
  "saveMessagesForRoot",
  "writePreparedMessages",
];

/** The single hot-path constructor. Everything else is cold or cached. */
const ALLOWED_SITES = [
  /let store = new LazyStore\(STORE_PATH/,
  /s = new LazyStore\(path, \{ defaults: \{\}, autoSave: 200 \}\);/,
  /store = new LazyStore\(path, \{ defaults: \{\}, autoSave: 200 \}\);/,
  /const legacy = new LazyStore\(STORE_PATH/,
  /const backup = new LazyStore\(BACKUP_STORE_PATH/,
  /const target = new LazyStore\(`kai-sessions-\$\{key\}\.json`/,
];

function functionSlice(lines: string[], fnName: string): string {
  const start = lines.findIndex((l) =>
    new RegExp(`^(?:export )?(?:async )?function ${fnName}\\b`).test(l),
  );
  if (start === -1) return "";
  let end = start + 1;
  while (end < lines.length && !/^}\s*$/.test(lines[end]!)) end++;
  return lines.slice(start, end + 1).join("\n");
}

describe("store-per-path guard — LazyStore is constructed once per file", () => {
  const source = readFileSync(SESSIONS_TS, "utf8");

  it("keeps the per-path cache as the only cross-scope constructor", () => {
    expect(
      source.includes("const scopedStoreCache = new Map<string, LazyStore>();"),
      "scopedStoreCache went missing — the per-path cache IS the fix; restore it",
    ).toBe(true);

    const violations: string[] = [];
    source.split("\n").forEach((line, i) => {
      if (!line.includes("new LazyStore(")) return;
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      if (ALLOWED_SITES.some((re) => re.test(line))) return;
      violations.push(`${i + 1}: ${line.trim()}`);
    });
    expect(
      violations,
      `new LazyStore( found outside the allow-list (module init, scopedStore, ` +
        `setSessionsScope, one-time migration) — LazyStore re-parses the WHOLE ` +
        `file at construction; per-call construction on a hot path was the ` +
        `2026-12-05 Workspaces freeze. Use scopedStore(path) or the module store. ` +
        `Violations: ${violations.join(" | ")}`,
    ).toEqual([]);
  });

  it("no per-flush / per-step helper constructs a store", () => {
    const lines = source.split("\n");
    for (const fn of HOT_PATH_FNS) {
      const slice = functionSlice(lines, fn);
      expect(slice, `function ${fn} not found in sessions.ts — renamed? update this guard`).toBeTruthy();
      expect(
        slice.includes("new LazyStore("),
        `${fn} constructs a LazyStore — that is the exact 2026-12-05 freeze ` +
          `(multi-MB re-parse per 300ms flush). Use scopedStore(path) instead.`,
      ).toBe(false);
    }
  });
});
