/**
 * Sandbox fail-closed + readOnly OS-wall pins (2026-12-17 review fixes).
 *
 * The review found: readOnly (the untrusted-project DEFAULT) skipped the OS
 * wall entirely and a missing runner silently fell back to running the raw
 * command unconfined. These tests pin the fixed contract on BOTH layers so a
 * refactor cannot quietly restore the fail-open path.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const here = new URL(".", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, here), "utf8");

describe("sandbox L2 fail-closed contract (Rust + TS)", () => {
  const execRs = read("../../../../src-tauri/src/modules/sandbox/exec.rs");
  const shellModRs = read("../../../../src-tauri/src/modules/shell/mod.rs");
  const sessionRs = read("../../../../src-tauri/src/modules/shell/session.rs");
  const bgRs = read("../../../../src-tauri/src/modules/shell/background.rs");
  const sandboxTs = read("./sandbox.ts");
  const shellTs = read("../tools/shell.ts");
  const watchTs = read("../tools/watch.ts");
  const autoVerifyTs = read("./autoVerify.ts");

  it("try_wrap fails closed (Err) when the runner is missing — no Ok(None) fall-through", () => {
    // The signature returns Result<Command, String> (no Option).
    expect(execRs).toMatch(/pub fn try_wrap\([\s\S]*?\)\s*->\s*Result<Command,\s*String>/);
    // The old silent degrade (a code path returning Ok(None)) is gone — the
    // only remaining mention is the doc comment describing the fix.
    expect(execRs).not.toMatch(/^\s*Ok\(None\)/m);
    expect(execRs).not.toMatch(/->\s*Result<Option<Command>/);
    // Each missing-runner branch returns Err with an actionable message.
    expect(execRs).toMatch(/bwrap.*not installed[\s\S]*?\.to_string\(\)/);
    expect(execRs).toMatch(/sandbox-exec is not present/);
    expect(execRs).toMatch(/kai-sandbox WSL distro is not installed/);
    // A WSL workspace cannot be host-confined -> Err, not a plain run.
    expect(execRs).toMatch(/is_wsl\(\)[\s\S]*?return Err\(/);
  });

  it("the shell layer propagates try_wrap errors instead of swallowing them", () => {
    // No `match try_wrap(...) { Some(..) => .., None => build_oneshot_command }`
    // pattern — every caller `?`s the error out.
    expect(shellModRs).not.toMatch(/match\s+crate::modules::sandbox::exec::try_wrap\(/);
    expect(bgRs).not.toMatch(/match\s+crate::modules::sandbox::exec::try_wrap\(/);
    expect(sessionRs).not.toContain("sandbox_fallback_command");
    // run_blocking_cancellable calls try_wrap with `?` (aborts on Err).
    expect(shellModRs).toMatch(/crate::modules::sandbox::exec::try_wrap\([\s\S]{0,400}?\)\?/);
    // The session path passes the tuple straight into run_blocking_cancellable_pub.
    expect(sessionRs).toContain("sandbox.as_ref().map(|(r, ro)| (r.as_str(), *ro))");
    // background spawn propagates the same way.
    expect(bgRs).toMatch(/let wrapped = crate::modules::sandbox::exec::try_wrap\([\s\S]{0,400}?\)\?/);
  });

  it("BOTH confined modes get an OS profile (readOnly is not skipped)", () => {
    // SandboxSpec carries read_only, and each platform builder branches on it.
    expect(execRs).toMatch(/pub read_only: bool/);
    expect(execRs).toMatch(/fn bwrap_args\(root: &str, read_only: bool\)/);
    expect(execRs).toMatch(/fn seatbelt_profile\(root: &str, read_only: bool\)/);
    // readOnly Linux: whole root ro-bound, then the project re-bound rw AFTER.
    expect(execRs).toMatch(/if read_only \{[\s\S]{0,120}--ro-bind[\s\S]{0,80}"\/"/);
    // readOnly macOS: reads allowed anywhere, writes subpath-confined.
    expect(execRs).toMatch(/if read_only \{[\s\S]{0,200}\(allow file-read\*\)[\s\S]{0,120}\(allow file-write\* \(subpath/);
    // TS no longer returns null for readOnly.
    expect(sandboxTs).toMatch(/export async function sandboxConfinement\(/);
    expect(sandboxTs).toMatch(/return \{ root, readOnly: mode === "readOnly" \}/);
    expect(sandboxTs).not.toContain("mode === \"workspaceOnly\" ? root : null");
  });

  it("the mode flag rides every shell surface (session, background, watch, verify)", () => {
    for (const param of ["sandbox_root: Option<String>", "sandbox_read_only: Option<bool>"]) {
      expect(shellModRs).toContain(param);
    }
    expect(shellTs).toContain("sandboxConfinement");
    expect(shellTs).toContain("confinement?.readOnly ?? null");
    expect(watchTs).toContain("confinement?.readOnly ?? null");
    // autoVerify (no-approval project-sourced command) now confines too,
    // via the TRUST-AWARE helper so untrusted projects get the readOnly default.
    expect(autoVerifyTs).toContain("sandboxConfinementForRoot(root, { projectId })");
    expect(autoVerifyTs).toContain("sandboxRoot,");
    expect(autoVerifyTs).toContain("sandboxReadOnly,");
    // ...and it never runs that script unconfined for an untrusted project.
    expect(autoVerifyTs).toMatch(/!sandboxRoot && projectId && !isWorkspaceTrusted\(projectId\)/);
  });

  it("the untrusted readOnly SEED requires an actual runner (no wall = Ask, not a dead refusal)", () => {
    // 2026-12-17: seeding readOnly where the runner is missing turned every
    // shell command into a refusal under a badge that could not enforce.
    expect(sandboxTs).toMatch(/await sandboxRunnerAvailable\(opts\?\.projectId\)/);
    expect(sandboxTs).toMatch(/\? DEFAULT_UNTRUSTED_SANDBOX_MODE\s*\n?\s*: "off"/);
    expect(sandboxTs).toContain("export async function sandboxRunnerAvailable(");
    // A WSL workspace can never be host-confined -> never seeded readOnly.
    expect(sandboxTs).toContain("projectId.startsWith(\"wsl:\")");
    // The TrustStrip points an untrusted user at the two exits.
    const strip = readFileSync(
      new URL("../components/TrustStrip.tsx", here),
      "utf8",
    );
    expect(strip).toContain("sandboxRunnerAvailable");
    expect(strip).toContain("Trust this project to allow everything");
    expect(strip).toContain("Install sandbox");
    expect(strip).toContain("openSettingsWindow(\"sandbox\")");
    // Linux has no KAI-managed bwrap install: the button is hidden there and
    // the message names the package-manager step instead.
    expect(strip).toContain("IS_LINUX");
    expect(strip).toContain("install bubblewrap with your package manager");
    expect(strip).toContain("noSandbox && !IS_LINUX");
  });
});
