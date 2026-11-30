import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * ARCHITECTURE-BREAKDOWN.md drift gate (2026-11-30) - same principle as
 * kaiMdDriftGate.test.ts, applied to the root-level architecture snapshot:
 * a stale enumeration is worse than none, because an agent consulting it
 * trusts the WHOLE list. Three mechanical gates:
 *
 *  1. PATH CLAIMS: every backtick token that looks like a repo path resolves
 *     to a real tracked file (same resolution rules as the KAI.md gate).
 *
 *  2. ENUMERATIONS: the doc's module lists must MATCH the actual directory
 *     trees - src/modules (React), src-tauri/src/modules (Rust), and the AI
 *     module's subdirectories. A module added/removed/renamed without
 *     updating the doc fails here.
 *
 *  3. FACT PINS: counts the doc asserts in prose (provider count in
 *     config/providers.ts) must match the live source.
 *
 * Out of scope (same reasoning as the KAI.md gate): line counts ("~1073"),
 * file counts inside a dir, and behavioral prose - only mechanically
 * checkable facts are gated.
 *
 * LOCAL-ONLY DOC: ARCHITECTURE-BREAKDOWN.md is gitignored (a local working
 * doc, .gitignore commit 8091b8a). On a clean checkout (CI) the file does
 * not exist - every gate below skips INSTEAD of failing (2026-11-30 CI
 * breakage: 6 ENOENT failures). The gate still runs wherever the doc is
 * present, which is the only place it can drift.
 */

const here = dirname(fileURLToPath(import.meta.url));
// src/lib -> repo root is two up.
const repoRoot = resolve(here, "..", "..");
const DOC = "ARCHITECTURE-BREAKDOWN.md";
/** Gitignored local doc: present on dev machines, absent on CI. */
const DOC_PRESENT = existsSync(join(repoRoot, DOC));
const gated = describe.skipIf(!DOC_PRESENT);

function readDoc(): string {
  return readFileSync(join(repoRoot, DOC), "utf8");
}

/** Walk a directory tree collecting relative paths (bounded, skips VCS +
 *  build output + gitignored local content - same rule as the KAI.md gate:
 *  a claim resolving against an ignored local file would pass locally and
 *  fail on clean CI). */
function walk(dir: string, acc: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith(".") || name === "node_modules" || name === "target" || name === "dist") continue;
    const abs = join(dir, name);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(abs, acc);
    else acc.push(abs.slice(repoRoot.length + 1).split(sep).join("/"));
  }
}

const allFiles: string[] = [];
walk(repoRoot, allFiles);
const basenames = new Set(allFiles.map((p) => p.split("/").pop()!));

/** Tokens that are prose, code snippets, or store names - not path claims.
 *  (Shared concept with the KAI.md gate's allowlist; this doc has its own.) */
const NON_PATH_TOKENS = new Set([
  "app.kai.terminal",
  "kai-sessions.json",
  "kai-session-preferences.json",
  "kai-open-projects.json",
  "kai-workspace-trust.json",
  "kai-groups.json",
  "kai-snippets.json",
  "capsule.bin",
  "meta.json",
  "receipts.jsonl",
  "chunks.bin",
  "facts.json",
  "weights.bin",
  "secrets.json",
  "reflex_tools.json",
  "SKILL.md",
  "Info.plist",
  "tauri.conf.json",
  "Cargo.lock",
  "globals.css",
  "streamText",
  "generateText",
  "cn()",
  "x.y.z",
]);

const PATH_TOKEN_RE = /^(?:[a-zA-Z0-9_@~-]+\/)*[a-zA-Z0-9_@~.<>+-]+$/;

/** Code extension => a slash-less basename is a path claim too
 *  (`agent.ts`, `session.rs`, `zshrc.zsh`). */
const CODE_EXT_RE = /\.(?:ts|tsx|rs|js|jsx|json|toml|md|css|bash|zsh|fish|ps1|plist)$/i;

function isPathClaim(tok: string): boolean {
  if (NON_PATH_TOKENS.has(tok)) return false;
  if (!PATH_TOKEN_RE.test(tok)) return false;
  const clean = tok.replace(/\/+$/, "");
  if (tok.endsWith("/")) return true; // directory claim
  if (clean.includes("/")) return true; // slashed path claim
  return CODE_EXT_RE.test(clean); // bare filename claim
}

function pathClaimResolves(tok: string): boolean {
  const clean = tok.replace(/\/+$/, "");
  if (existsSync(join(repoRoot, clean))) return true;
  if (basenames.has(clean)) return true;
  // Suffix match (module-relative shorthand, same as the KAI.md gate).
  const needle = "/" + clean;
  if (allFiles.some((f) => f.endsWith(needle))) return true;
  return false;
}

gated("ARCHITECTURE-BREAKDOWN.md path claims resolve to real files", () => {
  it("every path-shaped backtick token points at something that exists", () => {
    const doc = readDoc();
    const tokens = [...doc.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
    const claims = [...new Set(tokens.filter(isPathClaim))];
    expect(claims.length).toBeGreaterThan(20); // sanity: the doc DOES make path claims
    const broken = claims.filter((t) => !pathClaimResolves(t));
    expect(
      broken,
      `${DOC} references paths that do not exist:\n  ${broken.join("\n  ")}`,
    ).toEqual([]);
  });
});

/** Actual directory listing helper (names only). */
function dirNames(...segments: string[]): string[] {
  const abs = join(repoRoot, ...segments);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((n) => !n.startsWith("."))
    .filter((n) => statSync(join(abs, n)).isDirectory());
}

gated("ARCHITECTURE-BREAKDOWN.md enumerations match the real trees", () => {
  it("the React modules list covers every src/modules directory", () => {
    const doc = readDoc();
    const actual = dirNames("src", "modules");
    // The doc enumerates them in section 1.2 headers - match by bold name.
    const missing = actual.filter((m) => !doc.includes(`**${m}/**`) && !doc.includes(`**${m}** `));
    expect(
      missing,
      `src/modules has directories the doc does not enumerate:\n  ${missing.join("\n  ")}`,
    ).toEqual([]);
    // Phantom-proof: the doc must not name React modules that do not exist.
    const docReactModules = [...doc.matchAll(/^\*\*([a-z-]+)\/\*\*$/gm)].map((m) => m[1]!);
    const phantom = docReactModules.filter((m) => !actual.includes(m));
    expect(
      phantom,
      `doc names React modules that do not exist in src/modules:\n  ${phantom.join("\n  ")}`,
    ).toEqual([]);
  });

  it("the Rust modules list covers every src-tauri/src/modules directory", () => {
    const doc = readDoc();
    const actual = dirNames("src-tauri", "src", "modules");
    const missing = actual.filter((m) => !doc.includes(`modules/${m}/`) && !doc.includes(`\`${m}\``));
    expect(
      missing,
      `Rust module directories the doc does not enumerate:\n  ${missing.join("\n  ")}`,
    ).toEqual([]);
    const phantom = actual.filter((m) => !doc.includes(m));
    expect(
      phantom,
      `Rust modules missing from the doc entirely:\n  ${phantom.join("\n  ")}`,
    ).toEqual([]);
  });

  it("the AI subsystem tree matches src/modules/ai subdirectories", () => {
    const doc = readDoc();
    const actual = dirNames("src", "modules", "ai");
    const missing = actual.filter((m) => !doc.includes(`${m}/`));
    expect(
      missing,
      `src/modules/ai has subdirectories the doc's tree does not list:\n  ${missing.join("\n  ")}`,
    ).toEqual([]);
  });
});

gated("ARCHITECTURE-BREAKDOWN.md fact pins match the live source", () => {
  it("the provider count matches config/providers.ts", () => {
    const doc = readDoc();
    const providersSrc = readFileSync(
      join(repoRoot, "src", "modules", "ai", "config", "providers.ts"),
      "utf8",
    );
    const live = (providersSrc.match(/^\s+id: "/gm) ?? []).length;
    const docCount = doc.match(/(\d+) providers \((\d+) chat/);
    expect(docCount, "doc must state 'N providers (M chat ...)'").not.toBeNull();
    expect(Number(docCount![1]!)).toBe(live);
    expect(Number(docCount![2]!)).toBe(live - 2); // minus voice-only + search-only
  });

  it("the doc carries a snapshot date (staleness is visible, not silent)", () => {
    const doc = readDoc();
    expect(doc).toMatch(/Snapshot: \d{4}-\d{2}-\d{2}/);
  });
});
