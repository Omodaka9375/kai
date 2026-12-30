/**
 * Skill quick-install — drop an EXISTING skill folder (Anthropic Agent Skills
 * layout) into KAI's skills root without rewriting it.
 *
 * Sources:
 *  - a ZIP archive over https (GitHub release asset, repo ZIP, any .zip URL)
 *  - a GitHub repo URL (`github.com/<owner>/<repo>` or `/tree/<branch>`),
 *    resolved to its codeload ZIP for the default branch
 *
 * The archive is unpacked in memory and written through the normal fs
 * commands. Safety rules:
 *  - paths are validated (no absolute, no `..`, no drive letters, no NUL)
 *  - hidden segments and `__MACOSX` / `node_modules` are skipped
 *  - symlink entries are refused
 *  - size caps per file, in total, and on the archive itself
 *  - an existing skill folder is never overwritten unless `overwrite: true`
 *  - an optional SHA-256 pins the archive bytes
 *
 * A skill is the folder holding a `SKILL.md`; nested `SKILL.md` files inside
 * it (sub-skills, references) are part of that folder and are NOT installed
 * as separate skills.
 */

import JSZip from "jszip";
import { invoke } from "@tauri-apps/api/core";
import type { WorkspaceEnv } from "@/modules/workspace/env";
import { isValidSkillName, parseSkillMd } from "./skills";

export type InstalledSkill = {
  /** Folder name under the skills root. */
  name: string;
  handle: string;
  dir: string;
  files: number;
};

export type SkippedSkill = { source: string; reason: string };

export type SkillInstallResult = {
  installed: InstalledSkill[];
  skipped: SkippedSkill[];
};

export type InstallOpts = {
  /** Skills root to install into (`~/.kai/skills` or `<project>/.kai/skills`). */
  root: string;
  workspace: WorkspaceEnv | null;
  /** Replace an existing skill folder with the same name. Default false. */
  overwrite?: boolean;
};

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 2000;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** Worst-case inflated size across ALL skill folders. Without an archive-
 *  wide cap, MAX_TOTAL_BYTES is per-skill and a 2000-entry archive of 64 MB
 *  skills inflates ~2 GB into memory before any check runs. */
const MAX_ARCHIVE_TOTAL_BYTES = 128 * 1024 * 1024;

const SKIP_SEGMENTS = new Set(["__MACOSX", "node_modules"]);

/** Normalize a ZIP entry path; null when it is unsafe or should be skipped. */
export function safeZipPath(raw: string): string | null {
  const p = raw.replace(/\\/g, "/");
  if (!p || p.includes("\0")) return null;
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return null;
  const parts = p.split("/").filter((s) => s !== "");
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === "." || seg === "..") return null;
    if (SKIP_SEGMENTS.has(seg)) return null;
    if (seg.startsWith(".")) return null; // hidden files/dirs (.git, .env, ...)
  }
  return parts.join("/");
}

function isSymlinkEntry(entry: JSZip.JSZipObject): boolean {
  const raw = entry.unixPermissions;
  const perm =
    typeof raw === "string" ? parseInt(raw, 8) : typeof raw === "number" ? raw : 0;
  return (perm & 0o170000) === 0o120000;
}

async function ioExists(path: string, workspace: WorkspaceEnv | null): Promise<boolean> {
  try {
    await invoke<{ kind: string }>("fs_read_file", {
      path,
      workspace,
      extract: false,
    });
    return true;
  } catch {
    return false;
  }
}

async function ioCreateDir(path: string, workspace: WorkspaceEnv | null): Promise<void> {
  try {
    await invoke<void>("fs_create_dir", { path, workspace });
  } catch {
    // already exists — fine
  }
}

async function ioCanonicalize(
  path: string,
  workspace: WorkspaceEnv | null,
): Promise<string | null> {
  try {
    return await invoke<string>("fs_canonicalize", { path, workspace });
  } catch {
    return null;
  }
}

/**
 * Refuse a target folder that resolves outside the skills root (a pre-placed
 * symlink at `<root>/<name>` would otherwise redirect every write).
 */
async function assertInsideRoot(
  root: string,
  target: string,
  workspace: WorkspaceEnv | null,
): Promise<void> {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const rootN = norm(root);
  const canon = await ioCanonicalize(target, workspace);
  if (!canon) return;
  const c = norm(canon);
  if (c !== norm(target) && !c.startsWith(rootN + "/")) {
    throw new Error(
      `refusing to install into ${JSON.stringify(target)}: it resolves outside the skills root (symlink?)`,
    );
  }
}

async function ioWriteBytes(
  path: string,
  bytes: Uint8Array,
  workspace: WorkspaceEnv | null,
): Promise<void> {
  await invoke<void>("fs_write_file_bytes", {
    path,
    bytes: Array.from(bytes),
    workspace,
  });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Verify an optional `sha256:<hex>` / `<hex>` pin against the archive bytes. */
async function verifySha256(bytes: Uint8Array, expected: string): Promise<void> {
  const want = expected.trim().replace(/^sha256:/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(want)) {
    throw new Error("Checksum must be a 64-character SHA-256 hex string");
  }
  const got = await sha256Hex(bytes);
  if (got !== want) {
    throw new Error(`Checksum mismatch: expected ${want}, got ${got}`);
  }
}

/** GET a URL through the SSRF-hardened proxy and return the raw bytes. */
async function fetchArchive(url: string): Promise<Uint8Array> {
  const resp = await invoke<{
    status: number;
    headers: Record<string, string>;
    body: number[];
  }>("ai_http_request", {
    url,
    method: "GET",
    headers: {
      "User-Agent": "KAI",
      Accept: "application/zip, application/octet-stream, */*",
    },
    allowPrivateNetwork: false,
    // A human typed this URL — the LAN-only policy constrains model-chosen
    // destinations, not a user-initiated download.
    requireLanOnly: false,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`Download failed (HTTP ${resp.status})`);
  }
  const bytes = new Uint8Array(resp.body);
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error("Archive is larger than the 64 MB limit");
  }
  return bytes;
}

/**
 * Turn a user-supplied URL into a ZIP URL.
 *
 *  - `https://github.com/<owner>/<repo>`       → codeload ZIP of the default branch
 *  - `https://github.com/<owner>/<repo>/tree/<branch>` → codeload ZIP of that branch
 *  - `owner/repo`                              → same as the GitHub repo form
 *  - any other https URL ending in `.zip`      → used as-is
 */
export async function resolveSkillArchiveUrl(input: string): Promise<string> {
  const raw = input.trim();
  if (!raw) throw new Error("Enter a URL");
  let candidate = raw;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    candidate = `https://github.com/${raw}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error("Enter a full https URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("Only https URLs are supported");
  }
  const host = url.hostname.toLowerCase();
  const segs = url.pathname.split("/").filter(Boolean);

  if (host === "github.com" || host === "www.github.com") {
    // A direct archive link (release asset, /archive/refs/... .zip) wins over
    // the repo/tree forms.
    if (url.pathname.toLowerCase().endsWith(".zip")) return url.toString();
    if (segs.length === 2) {
      const owner = segs[0]!;
      const repo = segs[1]!.replace(/\.git$/, "");
      const api = await fetchArchive(
        `https://api.github.com/repos/${owner}/${repo}`,
      );
      let branch = "main";
      try {
        const meta: unknown = JSON.parse(new TextDecoder().decode(api));
        if (
          meta &&
          typeof meta === "object" &&
          typeof (meta as { default_branch?: unknown }).default_branch === "string"
        ) {
          branch = (meta as { default_branch: string }).default_branch;
        }
      } catch {
        // fall through with the default branch name
      }
      return `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${encodeURIComponent(branch)}`;
    }
    if (segs.length >= 4 && segs[2] === "tree") {
      const owner = segs[0]!;
      const repo = segs[1]!.replace(/\.git$/, "");
      const branch = segs.slice(3).join("/");
      return `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${encodeURIComponent(branch)}`;
    }
    throw new Error(
      "Use a repo URL (github.com/owner/repo), a tree URL, or a direct .zip link",
    );
  }

  if (!url.pathname.toLowerCase().endsWith(".zip")) {
    throw new Error("URL must point to a .zip archive");
  }
  return url.toString();
}

/**
 * Install every skill folder found in a ZIP archive.
 *
 * A skill is a directory containing `SKILL.md` (at any depth). Nested
 * `SKILL.md` files inside an already-found skill folder belong to that skill
 * and are copied with it, not installed separately.
 */
export async function installSkillsFromZip(
  bytes: Uint8Array,
  opts: InstallOpts,
): Promise<SkillInstallResult> {
  const zip = await JSZip.loadAsync(bytes);
  const result: SkillInstallResult = { installed: [], skipped: [] };

  // 1. Collect safe file entries.
  const files = new Map<string, JSZip.JSZipObject>();
  for (const [rawName, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const path = safeZipPath(rawName);
    if (!path) {
      if (!rawName.endsWith("/")) {
        result.skipped.push({ source: rawName, reason: "unsafe or hidden path" });
      }
      continue;
    }
    if (isSymlinkEntry(entry)) {
      result.skipped.push({ source: path, reason: "symlink entry refused" });
      continue;
    }
    files.set(path, entry);
  }
  if (files.size > MAX_FILES) {
    throw new Error(`Archive has too many files (max ${MAX_FILES})`);
  }
  // Pre-inflate bomb guard: declared uncompressed sizes (per entry and
  // summed) bound the memory `async("uint8array")` can spend. Declared
  // sizes can lie small (caught post-inflate by MAX_FILE_BYTES) but never
  // large.
  let declaredTotal = 0;
  for (const entry of files.values()) {
    // JSZip exposes the declared uncompressed size on the private _data
    // object only (verified: the public JSZipObject has no such field).
    const declared =
      ((entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize) ?? 0;
    if (declared > MAX_FILE_BYTES) {
      throw new Error(`Archive entry declares more than ${MAX_FILE_BYTES} bytes uncompressed`);
    }
    declaredTotal += declared;
  }
  if (declaredTotal > MAX_ARCHIVE_TOTAL_BYTES) {
    throw new Error("Archive inflates beyond the 128 MB limit");
  }

  // 2. Find skill folders (folders holding a SKILL.md).
  const candidates: Array<{ dir: string; mdPath: string }> = [];
  for (const path of files.keys()) {
    if (path === "SKILL.md") {
      candidates.push({ dir: "", mdPath: path });
    } else if (path.endsWith("/SKILL.md")) {
      candidates.push({ dir: path.slice(0, -"/SKILL.md".length), mdPath: path });
    }
  }
  const roots = candidates.filter(
    (c) =>
      !candidates.some(
        (other) =>
          other.dir !== c.dir && other.dir !== "" && c.dir.startsWith(`${other.dir}/`),
      ),
  );
  if (roots.length === 0) {
    throw new Error("No SKILL.md found in the archive");
  }

  // 3. Install each root.
  for (const root of roots) {
    const source = root.dir || "SKILL.md";
    const mdEntry = files.get(root.mdPath);
    if (!mdEntry) {
      result.skipped.push({ source, reason: "SKILL.md missing" });
      continue;
    }
    const text = await mdEntry.async("string");
    const parsed = parseSkillMd(text);
    if (!parsed || !parsed.name || !parsed.description) {
      result.skipped.push({
        source,
        reason: "SKILL.md needs frontmatter with name and description",
      });
      continue;
    }
    const folderName = root.dir ? root.dir.split("/").pop()! : parsed.name;
    const name = isValidSkillName(parsed.name) ? parsed.name : folderName;
    if (!isValidSkillName(name)) {
      result.skipped.push({
        source,
        reason: `invalid skill name "${name}" (lowercase kebab only)`,
      });
      continue;
    }

    const target = `${opts.root}/${name}`;
    if (!opts.overwrite && (await ioExists(`${target}/SKILL.md`, opts.workspace))) {
      result.skipped.push({ source, reason: `"${name}" is already installed` });
      continue;
    }

    // Files belonging to this skill folder.
    const members = [...files.entries()].filter(([path]) =>
      root.dir === "" ? true : path.startsWith(`${root.dir}/`),
    );
    let total = 0;
    const writes: Array<{ path: string; bytes: Uint8Array }> = [];
    let bad: string | null = null;
    for (const [path, entry] of members) {
      const rel = root.dir === "" ? path : path.slice(root.dir.length + 1);
      const content = await entry.async("uint8array");
      if (content.byteLength > MAX_FILE_BYTES) {
        bad = `file too large: ${rel}`;
        break;
      }
      total += content.byteLength;
      if (total > MAX_TOTAL_BYTES) {
        bad = "skill folder is larger than the 64 MB limit";
        break;
      }
      writes.push({ path: `${target}/${rel}`, bytes: content });
    }
    if (bad) {
      result.skipped.push({ source, reason: bad });
      continue;
    }

    // overwrite = REPLACE, not merge: leaving stale files behind keeps a
    // removed script alive after an upgrade. Delete the existing folder
    // BEFORE writing (the pre-existing symlink guard runs first).
    if (opts.overwrite && (await ioExists(`${target}/SKILL.md`, opts.workspace))) {
      try {
        await invoke<void>("fs_delete", { path: target, workspace: opts.workspace });
      } catch {
        // fs_delete refuses or fails: fall through and merge-overwrite.
      }
    }

    await ioCreateDir(target, opts.workspace);
    await assertInsideRoot(opts.root, target, opts.workspace);
    // Nested-dir symlink guard: assertInsideRoot covers the skill folder
    // itself, but a pre-placed symlink at `<root>/<name>/scripts` would
    // redirect every file write below it. Check each created directory too.
    const dirs = new Set<string>();
    for (const w of writes) {
      const slash = w.path.lastIndexOf("/");
      if (slash > 0) dirs.add(w.path.slice(0, slash));
    }
    for (const d of dirs) {
      await ioCreateDir(d, opts.workspace);
      await assertInsideRoot(opts.root, d, opts.workspace);
    }
    for (const w of writes) await ioWriteBytes(w.path, w.bytes, opts.workspace);

    result.installed.push({
      name,
      handle: parsed.handle || name,
      dir: target,
      files: writes.length,
    });
  }

  return result;
}

/** Download a ZIP (or resolve a GitHub repo URL) and install its skills. */
export async function installSkillsFromUrl(
  url: string,
  opts: InstallOpts & { sha256?: string },
): Promise<SkillInstallResult> {
  const archiveUrl = await resolveSkillArchiveUrl(url);
  const bytes = await fetchArchive(archiveUrl);
  if (opts.sha256?.trim()) await verifySha256(bytes, opts.sha256);
  return installSkillsFromZip(bytes, opts);
}
