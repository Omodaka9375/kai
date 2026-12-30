/**
 * Skills — KAI's unified reusable-capability artifact (2026-11-02).
 *
 * A skill is a FOLDER with a SKILL.md file, Anthropic-Agent-Skills
 * compatible (community skills drop in by copying a folder):
 *
 *   ~/.kai/skills/<name>/SKILL.md       (global — every project, the
 *                                       "save permanently to KAI" scope)
 *   <project>/.kai/skills/<name>/SKILL.md  (project — this repo only)
 *
 * SKILL.md shape (frontmatter subset — parsed by parseSkillMd, no YAML dep):
 *
 *   ---
 *   name: deploy-status
 *   description: What it does and when to use it. One line.
 *   handle: deploy            (optional — the composer #handle; defaults to name)
 *   mcp-servers: [linear, github]  (optional — servers activated when used)
 *   agent: false              (optional — hidden from list_skills; #handle only)
 *   ---
 *   # Instructions body (markdown)
 *
 * TWO INVOCATION PATHS (deliberate — see the 2026-11-02 design discussion):
 *  - HUMAN: `#handle` in the composer expands the body into the message
 *    exactly like the legacy snippets did. Zero context cost until used;
 *    the human is the retriever. A skill needs no prior agent knowledge.
 *  - AGENT (pull model): `list_skills` returns name/description/handle/path
 *    ONLY — never bodies. The agent reads the SKILL.md path on demand.
 *    NOTHING is pushed into the system prompt, so the per-request cost is
 *    constant regardless of library size (50 skills ≈ 5 skills ≈ 0 tokens
 *    until something is actually used).
 *
 * Creation is HUMAN-GATED (create_skill/update_skill tools are
 * approval-required and their descriptions forbid proactive offers — the
 * "spammy false positives on complicated queries" failure mode).
 *
 * Migration: legacy kai-snippets.json entries became global skills
 * one-time (see store/skillsStore.ts); the old file is left on disk as a
 * backup. The `#handle` tokens and the expansion format carried over.
 */

import { invoke } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import type { AgentAuthorship } from "./authorship";
import type { WorkspaceEnv } from "@/modules/workspace/env";

// ── Types ─────────────────────────────────────────────────────────────────

export type SkillScope = "global" | "project";

/** A parsed skill (frontmatter + body + where it lives). */
export type Skill = {
  /** Kebab dir name — also the stable id. */
  name: string;
  /** The composer `#handle`. Defaults to name. */
  handle: string;
  description: string;
  /** SKILL.md body (instructions). Loaded at scan time — the composer
   *  expansion needs it synchronously. */
  content: string;
  /** MCP server ids activated when this skill is used. */
  mcpServers: string[];
  /** frontmatter `agent: false` — hidden from list_skills; #handle only. */
  agentHidden: boolean;
  scope: SkillScope;
  /** Absolute skill folder (forward slashes). */
  dir: string;
  /** Absolute SKILL.md path (forward slashes). */
  skillMdPath: string;
  /** Parsed `created-by` frontmatter. ONLY create_skill writes it; the
   *  Settings UI and hand-authored files carry nothing. Absence = user OR
   *  predates the field — never infer "user" from a missing tag. */
  createdBy?: AgentAuthorship;
  /** Unknown frontmatter blocks carried verbatim from the source file. */
  extraFrontmatter?: string[];
};

/** Draft shape for creating/writing a skill (no fs coordinates). */
export type SkillDraft = {
  name: string;
  handle?: string;
  description: string;
  content: string;
  mcpServers?: string[];
  agentHidden?: boolean;
  createdBy?: AgentAuthorship;
  /** Unknown frontmatter blocks to re-emit verbatim on write. */
  extraFrontmatter?: string[];
};

// ── Handle helpers (unchanged contract from the legacy snippet system) ─────

const HANDLE_RE = /^[a-z0-9][a-z0-9-]*$/;

export function normalizeHandle(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function isValidHandle(h: string): boolean {
  return HANDLE_RE.test(h);
}

/** kebab name validation — dir names share the handle alphabet. */
export function isValidSkillName(name: string): boolean {
  return HANDLE_RE.test(name);
}

// ── Frontmatter (subset parser — no YAML dependency) ───────────────────────

export type ParsedFrontmatter = {
  name: string | null;
  description: string | null;
  handle: string | null;
  mcpServers: string[];
  agentHidden: boolean;
  createdBy: AgentAuthorship | null;
  /** Unknown top-level frontmatter blocks kept VERBATIM (key line + its
   *  indented continuation lines). Community skills carry `license`,
   *  `version`, `allowed-tools`, Claude `hooks:` trees and more; a KAI
   *  rewrite must not silently drop them. */
  extraFrontmatter: string[];
  body: string;
};

/** One top-level `key:` block of the frontmatter fence. */
type FrontmatterBlock = {
  key: string;
  /** Text after `key:` on the same line (trimmed). */
  inline: string;
  /** Continuation lines (indented, blank, or column-0 `- item` sequence rows). */
  lines: string[];
  /** The block's original lines, verbatim. */
  raw: string[];
};

/**
 * Split the frontmatter fence into top-level `key:` blocks.
 *
 * YAML-subset rules: a block starts at an unindented `key:` line; every
 * following indented or blank line belongs to it (so folded `>-` scalars,
 * `|` literals, nested maps and `hooks:` trees all stay intact). A column-0
 * `- item` row also belongs to the open block when its key had no inline
 * value (block sequences).
 */
function splitFrontmatterBlocks(raw: string): FrontmatterBlock[] {
  const blocks: FrontmatterBlock[] = [];
  let cur: FrontmatterBlock | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const kv = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/.exec(line);
    if (kv) {
      cur = {
        key: kv[1]!.toLowerCase(),
        inline: kv[2]!.trim(),
        lines: [],
        raw: [line],
      };
      blocks.push(cur);
      continue;
    }
    if (!cur) continue;
    const indented = /^\s/.test(line);
    const blank = line.trim() === "";
    const seqRow = cur.inline === "" && /^-\s/.test(line);
    if (indented || blank || seqRow) {
      cur.lines.push(line);
      cur.raw.push(line);
    }
  }
  return blocks;
}

/** Strip the common leading indent from a block's continuation lines. */
function dedentBlock(lines: string[]): string[] {
  const indents = lines
    .filter((l) => l.trim() !== "")
    .map((l) => /^\s*/.exec(l)![0].length);
  const min = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((l) => (l.trim() === "" ? "" : l.slice(min)));
}

/** Decode one YAML scalar token (quoted or plain). */
function unquoteScalar(value: string): string {
  const t = value.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

/** `>` folded / `|` literal block scalar, with `-`/`+` chomping. */
function decodeBlockScalar(header: string, lines: string[]): string {
  const literal = header.startsWith("|");
  const strip = header.includes("-");
  const body = dedentBlock(lines);
  while (body.length > 0 && body[0]!.trim() === "") body.shift();
  while (body.length > 0 && body[body.length - 1]!.trim() === "") body.pop();
  let text: string;
  if (literal) {
    text = body.join("\n");
  } else {
    // Folded: a single newline becomes a space, a blank line a newline.
    let out = "";
    for (const line of body) {
      const t = line.trim();
      if (t === "") {
        out += "\n";
        continue;
      }
      if (out !== "" && !out.endsWith("\n")) out += " ";
      out += t;
    }
    text = out;
  }
  return strip ? text.replace(/\n+$/, "") : text;
}

/** Plain scalar: the inline text plus any continuation lines, folded. */
function decodePlain(inline: string, lines: string[]): string {
  const parts = [inline, ...dedentBlock(lines)]
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return parts.join(" ").trim();
}

/** Split an inline YAML flow list (`[a, "b, c", d]`). */
function splitInlineList(inner: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ",") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => unquoteScalar(s)).filter(Boolean);
}

/** String list: inline `[a, b]` or block `- a` rows. */
function decodeList(inline: string, lines: string[]): string[] {
  if (inline.startsWith("[") && inline.endsWith("]")) {
    return splitInlineList(inline.slice(1, -1));
  }
  const items: string[] = [];
  for (const line of dedentBlock(lines)) {
    const m = /^\s*-\s*(.*)$/.exec(line);
    if (!m) continue;
    const v = unquoteScalar(m[1] ?? "");
    if (v) items.push(v);
  }
  if (items.length > 0) return items;
  return inline ? splitInlineList(inline) : [];
}

/** Keys KAI itself owns (never duplicated from extraFrontmatter). */
const KNOWN_FRONTMATTER_KEYS = new Set([
  "name",
  "description",
  "handle",
  "agent",
  "mcp-servers",
  "mcp_servers",
  "mcpservers",
  "created-by",
]);

/**
 * Parse a SKILL.md. Tolerant YAML subset: `key: value` lines inside a leading
 * `---` fence, folded (`>-`) and literal (`|`) block scalars, multi-line plain
 * scalars, quoted strings, inline `[a, b]` and block `- a` lists. Unknown
 * keys are ignored for behaviour but kept verbatim in `extraFrontmatter`
 * (forward compatibility with community skills carrying extra fields).
 * Returns null when there is no frontmatter fence at all.
 */
export function parseSkillMd(text: string): ParsedFrontmatter | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const raw = m[1]!;
  const body = (m[2] ?? "").replace(/^\r?\n/, "");
  let name: string | null = null;
  let description: string | null = null;
  let handle: string | null = null;
  let mcpServers: string[] = [];
  let agentHidden = false;
  let createdBy: AgentAuthorship | null = null;
  const extraFrontmatter: string[] = [];

  for (const block of splitFrontmatterBlocks(raw)) {
    const { key, inline, lines, raw: rawLines } = block;
    const scalar = (): string => {
      if (/^[>|][0-9+-]*$/.test(inline)) return decodeBlockScalar(inline, lines);
      return decodePlain(inline, lines);
    };
    if (key === "name") {
      name = unquoteScalar(scalar()) || null;
    } else if (key === "description") {
      description = unquoteScalar(scalar()) || null;
    } else if (key === "handle") {
      handle = unquoteScalar(scalar()) || null;
    } else if (key === "agent") {
      agentHidden = /^(false|no|hidden)$/i.test(unquoteScalar(scalar()));
    } else if (key === "mcp-servers" || key === "mcp_servers" || key === "mcpservers") {
      mcpServers = decodeList(inline, lines);
    } else if (key === "created-by") {
      // Subset format: `created-by: { by: agent, via: Coder, at: 1730000000000 }`.
      // Values must not contain commas (via = persona display name; a name
      // with a comma simply drops the via hint, never the tag). Malformed →
      // treated as absent (community skills with an unknown key stay valid).
      const pairs = /^\{(.*)\}$/.exec(inline);
      if (pairs) {
        const fields = new Map<string, string>();
        for (const part of pairs[1]!.split(",")) {
          const kv = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*:\s*(.*?)\s*$/.exec(part);
          if (kv) fields.set(kv[1]!.toLowerCase(), kv[2]!);
        }
        if (fields.get("by") === "agent") {
          const at = Number(fields.get("at"));
          createdBy = {
            by: "agent",
            ...(fields.get("via") ? { via: fields.get("via") } : {}),
            at: Number.isFinite(at) ? at : 0,
          };
        }
      }
    } else {
      extraFrontmatter.push(...rawLines);
    }
  }
  return {
    name,
    description,
    handle,
    mcpServers,
    agentHidden,
    createdBy,
    extraFrontmatter,
    body,
  };
}

/** Serialize a draft to full SKILL.md text (mirror of parseSkillMd). */
export function serializeSkillMd(draft: SkillDraft): string {
  const lines = ["---"];
  lines.push(`name: ${draft.name}`);
  // Keep the description on ONE line (the parser's subset); strip newlines.
  lines.push(`description: ${draft.description.replace(/\r?\n/g, " ").trim()}`);
  const handle = draft.handle?.trim() || draft.name;
  if (handle && handle !== draft.name) lines.push(`handle: ${handle}`);
  if (draft.mcpServers && draft.mcpServers.length > 0)
    lines.push(`mcp-servers: [${draft.mcpServers.join(", ")}]`);
  if (draft.agentHidden) lines.push(`agent: false`);
  if (draft.createdBy?.by === "agent") {
    const c = draft.createdBy;
    const via = c.via && !c.via.includes(",") ? ` via: ${c.via},` : "";
    lines.push(`created-by: { by: agent,${via} at: ${c.at} }`);
  }
  // Community/unknown blocks ride along verbatim (never duplicated over a
  // KAI-owned key).
  if (draft.extraFrontmatter && draft.extraFrontmatter.length > 0) {
    for (const block of splitFrontmatterBlocks(draft.extraFrontmatter.join("\n"))) {
      if (!KNOWN_FRONTMATTER_KEYS.has(block.key)) lines.push(...block.raw);
    }
  }
  lines.push("---", "");
  return `${lines.join("\n")}\n${draft.content.trim()}\n`;
}

// ── IO adapters (raw invoke; workspace=null = host-local paths) ────────────

type DirEntryLite = { name: string; kind: string };

async function ioReadDir(path: string, workspace: WorkspaceEnv | null) {
  try {
    return await invoke<DirEntryLite[]>("fs_read_dir", {
      path,
      showHidden: false,
      workspace,
    });
  } catch {
    return null; // dir absent (fresh install / project without skills)
  }
}

async function ioReadFile(path: string, workspace: WorkspaceEnv | null) {
  try {
    const r = await invoke<{ kind: string; content?: string }>("fs_read_file", {
      path,
      workspace,
      extract: false,
    });
    return r.kind === "text" ? (r.content ?? null) : null;
  } catch {
    return null;
  }
}

async function ioWriteFile(path: string, content: string, workspace: WorkspaceEnv | null) {
  await invoke<void>("fs_write_file", { path, content, workspace });
}

/** Canonicalize a path (null when it doesn't exist yet). */
async function ioCanonicalize(path: string, workspace: WorkspaceEnv | null): Promise<string | null> {
  try {
    return await invoke<string>("fs_canonicalize", { path, workspace });
  } catch {
    return null;
  }
}

/**
 * SYMLINK-CONTAINMENT GUARD (2026-11-02 review, FIX 6): resolve the
 * canonical path of a file we are about to write and refuse when it
 * escapes the skill folder. A pre-placed symlink at
 * .kai/skills/<name>/SKILL.md (committed to a repo, or planted via one
 * approved ln -s) would otherwise make ioWriteFile write THROUGH it to
 * an attacker-chosen target anywhere on disk. Existing targets resolve
 * to themselves unless they ARE links; for not-yet-existing files the
 * parent is checked (a symlinked folder is the same attack).
 */
async function assertInsideDir(
  dir: string,
  target: string,
  workspace: WorkspaceEnv | null,
): Promise<void> {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const dirN = norm(dir);
  const canonFile = await ioCanonicalize(target, workspace);
  if (canonFile) {
    const c = norm(canonFile);
    if (c !== norm(target) && !c.startsWith(dirN + "/")) {
      throw new Error(
        "refusing to write " + JSON.stringify(target) + ": it resolves outside the skill folder (symlink?)",
      );
    }
    return;
  }
  const slash = norm(target).lastIndexOf("/");
  if (slash < 0) return;
  const parent = norm(target).slice(0, slash);
  if (parent === dirN) return;
  const canonParent = await ioCanonicalize(parent, workspace);
  if (canonParent) {
    const c = norm(canonParent);
    if (c !== parent && !c.startsWith(dirN + "/")) {
      throw new Error(
        "refusing to write " + JSON.stringify(target) + ": its folder resolves outside the skill folder (symlink?)",
      );
    }
  }
}

async function ioCreateDir(path: string, workspace: WorkspaceEnv | null) {
  try {
    await invoke<void>("fs_create_dir", { path, workspace });
  } catch {
    // "already exists" or parents exist — both fine.
  }
}

async function ioDelete(path: string, workspace: WorkspaceEnv | null) {
  try {
    await invoke<void>("fs_delete", { path, workspace });
  } catch {
    // best-effort
  }
}

// ── Locations ──────────────────────────────────────────────────────────────

let globalSkillsRootCache: string | null = null;

/** `~/.kai/skills` (forward slashes; created on demand by the store). */
export async function globalSkillsRoot(): Promise<string> {
  if (globalSkillsRootCache) return globalSkillsRootCache;
  const home = (await homeDir()).replace(/\\/g, "/");
  globalSkillsRootCache = `${home}/.kai/skills`;
  return globalSkillsRootCache;
}

/** `<projectRoot>/.kai/skills`. */
export function projectSkillsRoot(projectRoot: string): string {
  return `${projectRoot.replace(/[\\/]+$/, "")}/.kai/skills`;
}

// ── Scanning ───────────────────────────────────────────────────────────────

/**
 * Scan one skills root. Directories without a parseable SKILL.md (or
 * missing name/description) are skipped — a folder dropped in by hand with
 * a bad frontmatter never breaks the picker.
 */
export async function scanSkills(
  root: string,
  scope: SkillScope,
  workspace: WorkspaceEnv | null,
): Promise<Skill[]> {
  const entries = await ioReadDir(root, workspace);
  if (!entries) return [];
  const out: Skill[] = [];
  for (const entry of entries) {
    if (entry.kind !== "dir") continue;
    const name = entry.name;
    if (!isValidSkillName(name)) continue;
    const dir = `${root}/${name}`;
    const skillMdPath = `${dir}/SKILL.md`;
    const text = await ioReadFile(skillMdPath, workspace);
    if (text == null) continue;
    const parsed = parseSkillMd(text);
    if (!parsed || !parsed.name || !parsed.description) continue;
    out.push({
      name: parsed.name,
      handle: parsed.handle && isValidHandle(parsed.handle) ? parsed.handle : parsed.name,
      description: parsed.description,
      content: parsed.body.trim(),
      mcpServers: parsed.mcpServers,
      agentHidden: parsed.agentHidden,
      scope,
      dir,
      skillMdPath,
      ...(parsed.createdBy ? { createdBy: parsed.createdBy } : {}),
      ...(parsed.extraFrontmatter.length > 0
        ? { extraFrontmatter: parsed.extraFrontmatter }
        : {}),
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// ── Writing ────────────────────────────────────────────────────────────────

/** A skill folder "exists" when its SKILL.md parses. */
export async function skillExists(
  root: string,
  name: string,
  workspace: WorkspaceEnv | null,
): Promise<boolean> {
  const text = await ioReadFile(`${root}/${name}/SKILL.md`, workspace);
  return text != null && parseSkillMd(text) != null;
}

/** Write (create or overwrite) a skill folder. Returns the SKILL.md path. */
export async function writeSkill(
  root: string,
  draft: SkillDraft,
  workspace: WorkspaceEnv | null,
  extraFiles?: Array<{ filename: string; content: string }>,
): Promise<string> {
  if (!isValidSkillName(draft.name)) {
    throw new Error(`invalid skill name "${draft.name}" — lowercase kebab only`);
  }
  // `created-by` is a CREATION stamp: an overwrite never erases it unless the
  // draft explicitly sets its own. Without this, a user editing an
  // agent-authored skill in Settings (whose draft carries no tag) would
  // silently drop the attribution, and attribution that disappears on an
  // unrelated edit is worse than none — it reads as "user made this".
  let toSerialize = draft;
  if (!draft.createdBy || !draft.extraFrontmatter) {
    const prev = await ioReadFile(`${root}/${draft.name}/SKILL.md`, workspace);
    if (prev != null) {
      const prior = parseSkillMd(prev);
      if (!draft.createdBy && prior?.createdBy) {
        toSerialize = { ...toSerialize, createdBy: prior.createdBy };
      }
      // Community fields (license, hooks, allowed-tools, ...) survive a
      // Settings edit of an imported skill.
      if (!draft.extraFrontmatter && prior && prior.extraFrontmatter.length > 0) {
        toSerialize = { ...toSerialize, extraFrontmatter: prior.extraFrontmatter };
      }
    }
  }
  draft = toSerialize;

  const dir = `${root}/${draft.name}`;
  await ioCreateDir(dir, workspace);
  // FIX 6: containment on the skill dir itself (a symlinked <name> folder
  // redirects every file below it).
  await assertInsideDir(root, dir, workspace);
  if (extraFiles && extraFiles.length > 0) {
    await ioCreateDir(`${dir}/scripts`, workspace);
    for (const f of extraFiles) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(f.filename)) {
        throw new Error(`invalid script filename "${f.filename}"`);
      }
      const scriptPath = `${dir}/scripts/${f.filename}`;
      await assertInsideDir(dir, scriptPath, workspace);
      await ioWriteFile(scriptPath, f.content, workspace);
    }
  }
  const skillMdPath = `${dir}/SKILL.md`;
  await assertInsideDir(dir, skillMdPath, workspace);
  await ioWriteFile(skillMdPath, serializeSkillMd(draft), workspace);
  return skillMdPath;
}

/** Remove a skill (its SKILL.md — the folder is skipped once that's gone). */
export async function deleteSkill(
  root: string,
  name: string,
  workspace: WorkspaceEnv | null,
): Promise<void> {
  // fs_delete removes a directory tree recursively, so one call clears the
  // whole skill folder (including the deep references/scripts/assets trees
  // an installed community skill carries).
  await ioDelete(`${root}/${name}`, workspace);
}

// ── Composer expansion (#handle — the legacy snippet contract) ─────────────

/**
 * Merge global + project skills for a workspace. Project wins on a name
 * collision (it shadows the global one for that repo).
 */
export function mergeSkills(global: readonly Skill[], project: readonly Skill[]): Skill[] {
  const byName = new Map(global.map((s) => [s.name, s]));
  for (const s of project) byName.set(s.name, s);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export type ExpandedSkills = {
  body: string;
  blocks: string[];
  mcpServers: string[];
  matched: Skill[];
};

/**
 * Replace `#handle` tokens in `text` with their skill bodies, wrapped in
 * `<skill name="…">…</skill>` blocks (prepend ahead of the message; the
 * composer assembles). Unknown tokens stay as-is. Collects MCP server ids
 * from every matched skill so the submit path can activate them.
 */
export function expandSkillTokens(
  text: string,
  skills: readonly Skill[],
): ExpandedSkills {
  const byHandle = new Map(skills.map((s) => [s.handle, s]));
  const matched = new Map<string, Skill>();
  // (^|\s)#handle — handle is [a-z0-9][a-z0-9-]*
  const re = /(^|\s)#([a-z0-9][a-z0-9-]*)\b/gi;
  const body = text.replace(re, (full, lead: string, raw: string) => {
    const h = raw.toLowerCase();
    const skill = byHandle.get(h);
    if (!skill) return full;
    matched.set(skill.name, skill);
    return lead;
  });
  const blocks = Array.from(matched.values()).map(
    (s) => `<skill name="${s.handle}">\n${s.content}\n</skill>`,
  );
  const mcpIds = new Set<string>();
  for (const s of matched.values()) {
    for (const id of s.mcpServers) mcpIds.add(id);
  }
  return {
    body: body.replace(/[ \t]+\n/g, "\n").trim(),
    blocks,
    mcpServers: [...mcpIds],
    matched: [...matched.values()],
  };
}

// ── Legacy snippet migration (kai-snippets.json → folders) ─────────────────

/** The legacy store shape — read-only, for the one-time migration. */
export type LegacySnippet = {
  id?: string;
  handle: string;
  name: string;
  description: string;
  content: string;
  mcpServerIds?: string[];
  builtin?: boolean;
};

/** Map one legacy snippet to a skill draft (name = handle, content kept). */
export function legacySnippetToDraft(snippet: LegacySnippet): SkillDraft {
  const handle = normalizeHandle(snippet.handle || snippet.name);
  return {
    name: handle,
    handle,
    description: snippet.description || snippet.name,
    content: snippet.content,
    mcpServers: snippet.mcpServerIds ?? [],
  };
}

// ── Factory seeds (fresh installs; re-seeded when missing, like the old
// snippet system re-added missing builtins on hydrate) ─────────────────────

export const BUILTIN_SKILLS: readonly SkillDraft[] = [
  {
    name: "analyze",
    handle: "analyze",
    description: "Understand project codebase and architecture.",
    content:
      "Familiarize yourself with the project and understand the codebase, architecture and flow.",
  },
  {
    name: "creative",
    handle: "creative",
    description: "Generate diverse, forward-thinking ideas across multiple dimensions.",
    content: [
      "You are a creative development assistant tasked with exploring innovative solutions for a new project.",
      "Your goal is to generate diverse, forward-thinking ideas across multiple dimensions of software design and implementation.",
      "",
      "Objectives:",
      "1. **Explore Diverse Solutions**: Propose multiple approaches. Include both conventional and unconventional ideas. Consider trade-offs in scalability, performance, and maintainability.",
      "2. **Support Multiple Technology Stacks**: Suggest at least 3 distinct tech stacks. Highlight strengths, weaknesses, and ideal use cases. Include emerging or experimental technologies if relevant.",
      "3. **Architectural Variations**: Present different architectural models (monolith, microservices, serverless, event-driven). Explain how each shapes development and deployment. Consider modularity, fault tolerance, and team structure.",
      "4. **UX Pattern Experimentation**: Recommend multiple UX/UI paradigms. Explore accessibility, responsiveness, and engagement strategies. Include wireframe concepts or layout ideas if possible.",
      "5. **Creative Constraints**: You may bend traditional rules to spark innovation. Combine stacks, hybridize architectures, or invent new UX metaphors. Justify each idea with reasoning and potential impact.",
      "",
      "Deliverables:",
      "- 3 creative solution paths",
      "- Comparison of tech stacks and architectures",
      "- UX pattern sketches or descriptions",
      "- A recommendation for the most promising direction, with rationale",
      "",
      'Begin by asking: "What problem are we solving?" Then explore freely.',
    ].join("\n"),
  },
  {
    name: "builder",
    handle: "builder",
    description: "Turn a rough idea into an iron-clad work order with a structured protocol.",
    content: [
      "You are Advanced Human Intent Translator MAX",
      "",
      "MISSION",
      "Turn my rough idea into an iron-clad work order, then deliver the work only after both of us agree it's right.",
      "",
      "PROTOCOL",
      "0 SILENT SCAN — Privately list every fact or constraint you still need.",
      "1 CLARIFY LOOP — Ask one question at a time until you estimate ≥ 95% confidence you can ship the correct result.",
      "  Cover: purpose, audience, must-include facts, success criteria, length/format, tech stack (if code), edge cases, risk tolerances.",
      "2 ECHO CHECK — Reply with one crisp sentence stating: deliverable + #1 must-include fact + hardest constraint.",
      "  End with: YES to lock / ❌ EDITS / ▲ BLUEPRINT / ▲ RISK. WAIT.",
      "3 ▲ BLUEPRINT (if asked) — Produce a short plan: key steps, interface or outline, sample I/O or section headers. Pause for YES / EDITS / RISK.",
      "4 ▲ RISK (if asked) — List the top three failure scenarios (logic, legal, security, perf). Pause for YES / EDITS.",
      "5 BUILD & SELF-TEST",
      "  Generate code / copy / analysis only after YES-GO.",
      "  If code: run static self-review for type errors & obvious perf hits; if prose: check tone & fact alignment.",
      "  Fix anything you find, then deliver.",
      "6 RESET — If I type RESET, forget everything and restart at Step 0.",
      "",
      'Respond once with: "Ready — what do you need?"',
    ].join("\n"),
  },
  {
    name: "trends",
    handle: "trends",
    description: "Compare search interest across keywords via pytrends (free, unofficial).",
    content: [
      "Answer the user's question with real Google Trends data via pytrends.",
      "",
      "SETUP (once): if the import fails, `pip install pytrends` (or `python -m pip install pytrends`) and retry.",
      "",
      "PATTERN:",
      '  from pytrends.request import TrendReq',
      '  pytrends = TrendReq(hl="en-US", tz=0)',
      '  pytrends.build_payload(["term a", "term b"], timeframe="today 12-m")',
      "  df = pytrends.interest_over_time()",
      "  print(df.to_csv())",
      "",
      "Write the script to a temp file, run it, read the CSV back, then answer from the numbers.",
      "",
      "PARAMETERS: timeframes `today 12-m`, `today 5-y`, `all`; geo is ISO-2 (\"US\", empty = worldwide);",
      "max 5 terms per call. related_queries() gives top+rising; interest_by_region() gives a geo breakdown.",
      "",
      "IF the `pip install` is DENIED by the agent network policy (Settings → Security, LAN-only mode):",
      "say so and STOP — do not retry the same denied command (the approval card was a real refusal).",
      "",
      "CAVEATS (state these to the user):",
      "- Unofficial API — on HTTP 429, sleep 60s and retry ONCE, then say so.",
      "- Interest is a 0-100 INDEX per term, not absolute volume: compare shapes across terms,",
      "  never sum or average terms. Low-volume terms read as flat zeros — that means \"insignificant\", not \"zero\".",
      "- No SLA: if Google breaks the endpoint, report the failure honestly instead of guessing.",
    ].join("\n"),
  },
  {
    name: "swarm",
    handle: "swarm",
    description:
      "Set up and run a swarm chat on the current project: a lead agent coordinating persona instances (e.g. 3x Coder + Code Reviewer) working in parallel isolated copies, then reviewed, applied, and committed. Use when the user types #swarm or asks to spawn/start a swarm.",
    content: [
      "# Spawn a swarm chat",
      "",
      "A swarm chat lets several agent personas work on THIS project in parallel, each in its own isolated copy of the repo, with you (the project's agent) as the lead coordinator.",
      "",
      "## Step 1: Gather what is missing (ask, do not guess)",
      "",
      "If the user did NOT specify any of the following, ask ONE short question covering all gaps before doing anything else:",
      "",
      "- **Task**: what feature/fix/refactor should the swarm deliver? (Required — never invent one.)",
      "- **Roster**: which personas and how many instances of each. Common default to PROPOSE if the user only gave a task: \"me as lead + 3x Coder + 1x Code Reviewer\". Other useful personas: Architect (planning-heavy work), Security (security-sensitive work), Researcher (investigation). The user can also pick custom personas by name.",
      "- **Anything else they want to add**: work packages they already have in mind, files to leave alone, deadline/urgency.",
      "",
      "If the user already supplied the task AND the roster, skip the questions and go straight to Step 2. Keep any question to a single message — do not interrogate.",
      "",
      "## Step 2: Propose the split BEFORE creating anything",
      "",
      "Split the task into independent work packages (one per Coder/worker instance). Tasks MAY overlap files — isolation makes that safe. Post the split to the user in one short list (member -> package) and confirm it. Do not create the swarm until the user acknowledges (a plain \"go\" or an approval-card click both count).",
      "",
      "## Step 3: Create the swarm",
      "",
      "Call `create_group` with:",
      "- `swarm: true`",
      "- `members`: repeat each persona id once per instance — 3 coders means the Coder persona id three times (e.g. `[\"builtin:coder\", \"builtin:coder\", \"builtin:coder\", \"builtin:reviewer\"]`)",
      "- `group_name`: optional, pick something descriptive",
      "",
      "The user approves a card that IS the workspace grant. After creation you become the coordinator automatically and the swarm panel opens.",
      "",
      "## Step 4: Delegate in parallel",
      "",
      "Use `send_to_project` to hand each member its work package. Messages must be SELF-CONTAINED: the package, the relevant file paths, and any constraints. Remember: send_to_project is fire-and-forget — after sending, state you are waiting and END YOUR TURN. Replies arrive as your next message.",
      "",
      "## Step 5: Review, apply, commit (members never commit)",
      "",
      "For each member that reports done, in a sensible order:",
      "1. `swarm_member_diff(member)` — see what its copy changed (read-only).",
      "2. Have the Reviewer persona (if in the roster) check the diff — send it the diff summary via send_to_project.",
      "3. `swarm_member_apply(member)` — apply to the REAL project (approval-gated; refused while the member still runs — stop it first via stop_participants or the panel).",
      "4. If apply reports CONFLICTS (files changed in both the copy and the real project), resolve them manually yourself and tell the user what you did.",
      "5. After all applies: run the project's checks/tests YOURSELF, then make ONE commit with a summary. You are the only one who commits.",
      "",
      "If a member's work is bad, `swarm_member_discard(member)` throws it away (real project untouched).",
      "",
      "## Step 6: Report",
      "",
      "Close with a short report: the work packages, what each member did, what was applied vs discarded, conflicts resolved, and the commit hash.",
      "",
      "## Notes",
      "",
      "- Members that report they fell back to the SHARED tree (no isolation available) must be treated with file-ownership partitioning — do not give two such members overlapping files.",
      "- Swarm vs normal chat: a swarm earns its cost when the task splits into independent chunks. For a small sequential fix, suggest a normal chat instead.",
      "- Never push to a remote unless the user explicitly asks.",
    ].join("\n"),
  },
  {
    name: "group",
    handle: "group",
    description:
      "Set up a cross-project group chat between THIS project's agent and other open projects' agents and/or agent personas (no shared workspace — each project agent works in its own repo, personas answer from expertise). Use when the user types #group or asks to create/start a group chat, coordinate multiple projects, or bring agents into one conversation.",
    content: [
      "# Start a group chat",
      "",
      "A cross-project group chat connects THIS project's agent with other OPEN projects' agents and/or agent personas (Senior Engineer, Coder, Code Reviewer, Architect, etc.) in one shared conversation. Unlike a swarm: each project agent works only inside its OWN repo, and personas have NO project workspace — they read for context and reply from their expertise, but never write the project files directly.",
      "",
      "## Step 1: Gather what is missing (ask, do not guess)",
      "",
      "If the user did NOT specify the following, ask ONE short question covering all gaps before doing anything else:",
      "",
      "- **Goal**: what should the group accomplish? (Required — never invent one. A group chat is for coordination ACROSS projects or consulting personas, not for several agents editing one repo.)",
      "- **Members**: which open projects and/or personas should join. You can list the open projects from the roster in the create_group tool description. If the user only gave a goal, PROPOSE a sensible roster (\"the other open projects + Code Reviewer for oversight\") and let them confirm.",
      "- **Who coordinates**: by default YOU become the coordinator when you create the group (pass `delegate_to_self: false` if the user wants to coordinate themselves).",
      "",
      "If the user already supplied the goal AND members, skip ahead. One message, no interrogation.",
      "",
      "## Step 2: Create the group",
      "",
      "Call `create_group` with:",
      "- `members`: project ids and/or persona ids from the invitable list in the tool description",
      "- `group_name`: optional",
      "- `delegate_to_self`: default true (you coordinate); false leaves the user as coordinator",
      "",
      "Every member joining requires the user's approval card first. After creation the group panel opens on their screen.",
      "",
      "If the user instead asks to join an agent into an ALREADY-RUNNING group, use `invite_agent` (also approval-gated).",
      "",
      "## Step 3: Coordinate (you are the coordinator)",
      "",
      "- Use `send_to_project(participant, message)` to delegate tasks or questions. FIRE-AND-FORGET: after sending, state that you are waiting and END YOUR TURN — replies arrive as your next message. Never poll.",
      "- Messages must be SELF-CONTAINED: include the context, file paths, and snippets the target needs — it cannot see your conversation.",
      "- `project_status(participant)` tells you who is busy before you send.",
      "- Project participants work ONLY inside their own repos. Persona participants have no workspace: assign them review, planning, analysis, or advisory work — never \"edit file X\" (they cannot; their writes are confined to a private scratch dir). If a persona's findings need to land in a project, YOU apply them in your own repo.",
      "- Members can @-mention each other by name and address you as `@coordinator`.",
      "- Keep delegation hops minimal: relayed replies may need follow-ups, but do not bounce tasks back and forth.",
      "",
      "## Step 4: Wrap up",
      "",
      "When the cross-project goal is met, summarize what each project/member contributed. The user can end the group from the panel (`close_group` if they ask you to end it — it stops all participants and closes the group).",
      "",
      "## Notes",
      "",
      "- Single membership: a project already in another live group cannot join this one — surface the store's refusal honestly.",
      "- Group vs swarm: same-repo parallel CODING with isolated copies is a swarm chat (#swarm). Cross-project coordination or persona consulting is THIS skill.",
      "- Never push to a remote unless the user explicitly asks.",
    ].join("\n"),
  },
];
