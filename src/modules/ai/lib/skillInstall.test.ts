import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";

/**
 * Skill quick-install contract (2026-12-30).
 *
 * A community skill folder (Anthropic Agent Skills layout) must install
 * unchanged: folded YAML frontmatter, nested references/scripts/assets, and
 * no rewriting of SKILL.md. The archive is untrusted input, so paths,
 * symlinks and sizes are validated before anything touches disk.
 */

const files = new Map<string, Uint8Array>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: { path?: string; bytes?: number[] }) => {
    const p = String(args?.path ?? "");
    if (cmd === "fs_create_dir") return undefined;
    if (cmd === "fs_write_file_bytes") {
      files.set(p, new Uint8Array(args?.bytes ?? []));
      return undefined;
    }
    if (cmd === "fs_read_file") {
      if (!files.has(p)) throw new Error("ENOENT");
      return { kind: "text", content: new TextDecoder().decode(files.get(p)) };
    }
    throw new Error(`unmocked invoke: ${cmd}`);
  }),
}));

const { installSkillsFromZip, resolveSkillArchiveUrl, safeZipPath } = await import(
  "./skillInstall"
);

const ROOT = "C:/kai/skills";

async function zipBytes(entries: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(entries)) zip.file(name, content);
  return zip.generateAsync({ type: "uint8array" });
}

const SKILL_MD = [
  "---",
  "name: design-taste-frontend",
  "description: >-",
  "  Design, build or critique distinctive websites, portfolios and dashboards.",
  "---",
  "",
  "# Taste Skill",
].join("\n");

describe("installSkillsFromZip", () => {
  it("installs a community skill folder unchanged (folded YAML, nested files)", async () => {
    files.clear();
    const bytes = await zipBytes({
      "design-taste-frontend/SKILL.md": SKILL_MD,
      "design-taste-frontend/references/writing.md": "# Writing",
      "design-taste-frontend/scripts/look.mjs": "console.log('hi')",
      "design-taste-frontend/assets/fonts/figtree/OFL.txt": "OFL",
    });
    const result = await installSkillsFromZip(bytes, { root: ROOT, workspace: null });
    expect(result.installed).toEqual([
      {
        name: "design-taste-frontend",
        handle: "design-taste-frontend",
        dir: `${ROOT}/design-taste-frontend`,
        files: 4,
      },
    ]);
    expect(result.skipped).toEqual([]);
    // SKILL.md is byte-identical to the archive (no rewrite).
    expect(new TextDecoder().decode(files.get(`${ROOT}/design-taste-frontend/SKILL.md`))).toBe(
      SKILL_MD,
    );
    expect(files.has(`${ROOT}/design-taste-frontend/scripts/look.mjs`)).toBe(true);
    expect(
      files.has(`${ROOT}/design-taste-frontend/assets/fonts/figtree/OFL.txt`),
    ).toBe(true);
  });

  it("installs several skills from one archive and ignores nested sub-skills", async () => {
    files.clear();
    const bytes = await zipBytes({
      "repo-main/skills/taste-skill/SKILL.md": SKILL_MD,
      "repo-main/skills/taste-skill/subskills/type/SKILL.md": "---\nname: type\ndescription: d\n---\n",
      "repo-main/skills/taste-copywriting/SKILL.md":
        "---\nname: taste-copywriting\ndescription: Write copy.\n---\nbody",
    });
    const result = await installSkillsFromZip(bytes, { root: ROOT, workspace: null });
    expect(result.installed.map((s) => s.name).sort()).toEqual([
      "design-taste-frontend",
      "taste-copywriting",
    ]);
    // The nested sub-skill rides with its parent, not as its own skill.
    expect(files.has(`${ROOT}/design-taste-frontend/subskills/type/SKILL.md`)).toBe(true);
  });

  it("refuses unsafe paths and symlink entries", async () => {
    // Path validation is unit-tested directly (JSZip normalizes `..` on write).
    expect(safeZipPath("../escape/SKILL.md")).toBeNull();
    expect(safeZipPath("/abs/SKILL.md")).toBeNull();
    expect(safeZipPath("C:/win/SKILL.md")).toBeNull();
    expect(safeZipPath(".git/config")).toBeNull();
    expect(safeZipPath("__MACOSX/._SKILL.md")).toBeNull();
    expect(safeZipPath("ok/SKILL.md")).toBe("ok/SKILL.md");

    files.clear();
    const zip = new JSZip();
    zip.file("ok/SKILL.md", SKILL_MD);
    zip.file("ok/link.mjs", "x", { unixPermissions: 0o120777 });
    const bytes = await zip.generateAsync({ type: "uint8array", platform: "UNIX" });
    const result = await installSkillsFromZip(bytes, { root: ROOT, workspace: null });
    expect(result.installed.map((s) => s.name)).toEqual(["design-taste-frontend"]);
    expect(result.skipped.some((s) => s.reason.includes("symlink"))).toBe(true);
    expect(files.has(`${ROOT}/design-taste-frontend/link.mjs`)).toBe(false);
  });

  it("never overwrites an existing skill unless overwrite is set", async () => {
    files.clear();
    const bytes = await zipBytes({ "design-taste-frontend/SKILL.md": SKILL_MD });
    await installSkillsFromZip(bytes, { root: ROOT, workspace: null });
    const second = await installSkillsFromZip(bytes, { root: ROOT, workspace: null });
    expect(second.installed).toEqual([]);
    expect(second.skipped[0]!.reason).toContain("already installed");
    const forced = await installSkillsFromZip(bytes, {
      root: ROOT,
      workspace: null,
      overwrite: true,
    });
    expect(forced.installed).toHaveLength(1);
  });

  it("skips a SKILL.md without name/description frontmatter", async () => {
    files.clear();
    const bytes = await zipBytes({ "bad/SKILL.md": "---\nname: bad\n---\nbody" });
    const result = await installSkillsFromZip(bytes, { root: ROOT, workspace: null });
    expect(result.installed).toEqual([]);
    expect(result.skipped[0]!.reason).toContain("name and description");
  });

  it("throws when the archive has no SKILL.md", async () => {
    const bytes = await zipBytes({ "readme.md": "hi" });
    await expect(
      installSkillsFromZip(bytes, { root: ROOT, workspace: null }),
    ).rejects.toThrow("No SKILL.md");
  });
});

describe("resolveSkillArchiveUrl", () => {
  it("rejects non-https and non-zip URLs", async () => {
    await expect(resolveSkillArchiveUrl("http://example.com/x.zip")).rejects.toThrow(
      "https",
    );
    await expect(resolveSkillArchiveUrl("https://example.com/page")).rejects.toThrow(
      ".zip",
    );
  });

  it("turns a GitHub tree URL into a codeload ZIP URL", async () => {
    await expect(
      resolveSkillArchiveUrl("https://github.com/Leonxlnx/taste-skill/tree/main"),
    ).resolves.toBe("https://codeload.github.com/Leonxlnx/taste-skill/zip/refs/heads/main");
  });

  it("passes a direct .zip URL through", async () => {
    const url =
      "https://github.com/Leonxlnx/taste-skill/releases/download/v2.6.0/design-taste-frontend-2.6.0.zip";
    await expect(resolveSkillArchiveUrl(url)).resolves.toBe(url);
  });
});
