import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Remote host access - source pins (T3 parity 2026-12-28).
 *  The Rust side has its own unit tests (cargo test modules::remote).
 *  These pins guard the TRUST properties that live on the TS side. */
describe("remote host tooling source pins", () => {
  const rust = readFileSync(
    fileURLToPath(new URL("../../../src-tauri/src/modules/remote.rs", import.meta.url)),
    "utf8",
  );
  const tools = readFileSync(fileURLToPath(new URL("../ai/tools/remoteHosts.ts", import.meta.url)), "utf8");

  it("ssh_exec requires approval (remote command execution is a write)", () => {
    expect(tools).toMatch(/ssh_exec:\s*tool\(\{[\s\S]*?needsApproval:\s*true/);
  });

  it("read-only remote probes auto-execute", () => {
    expect(tools).toMatch(/ssh_list_hosts:\s*tool\(\{[\s\S]*?needsApproval:\s*false/);
    expect(tools).toMatch(/ssh_check:\s*tool\(\{[\s\S]*?needsApproval:\s*false/);
    expect(tools).toMatch(/tailscale_status:\s*tool\(\{[\s\S]*?needsApproval:\s*false/);
  });

  it("Rust never prompts for SSH passwords (BatchMode + timeout)", () => {
    expect(rust).toContain("BatchMode=yes");
    expect(rust).toContain("ConnectTimeout=");
  });

  it("host tokens are validated before they reach ssh argv", () => {
    expect(rust).toContain("validate_ssh_host(host)?");
  });

  it("captured output is capped before crossing IPC", () => {
    expect(rust).toContain("OUTPUT_CAP");
  });
});
