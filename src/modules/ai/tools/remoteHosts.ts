import { tool } from "ai";
import { z } from "zod";

/** Remote host agent tools (T3 parity, 2026-12-28). T3's remote access
 *  drives a remote SERVER; KAI is a single desktop app, so the parity
 *  subset is native SSH/Tailscale tooling:
 *   - ssh_list_hosts / ssh_check / tailscale_status are read-only probes
 *     (auto-execute).
 *   - ssh_exec runs ONE command on a remote host - approval-gated, like
 *     bash_run. The host token is validated Rust-side (argv-spliced ssh
 *     invocation, BatchMode, never prompts).
 *  Use these when the user asks about SSH hosts, tailnet machines, or to
 *  run something on a remote box. */
export function buildRemoteHostTools() {
  return {
    ssh_list_hosts: tool({
      needsApproval: false,
      description: "List SSH hosts configured in ~/.ssh/config (aliases with their HostName/User/Port where set).",
      inputSchema: z.object({}),
      execute: async () => {
        const { sshListHosts } = await import("@/modules/workspace/remote");
        try {
          return await sshListHosts();
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    ssh_check: tool({
      needsApproval: false,
      description: "Probe SSH connectivity to a host (alias from ~/.ssh/config, or user@host). BatchMode - never prompts; reports ok, latency, or the ssh error.",
      inputSchema: z.object({ host: z.string().min(1) }),
      execute: async (args) => {
        const { sshCheck } = await import("@/modules/workspace/remote");
        try {
          return await sshCheck(args.host);
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    ssh_exec: tool({
      needsApproval: true,
      description:
        "Run ONE shell command on a remote SSH host and capture stdout/stderr (BatchMode, output capped at 256KB, default 120s timeout - pass timeoutSecs up to 600 for long jobs). Approval-gated like bash_run. NOT interactive: no PTY, prompts fail. For a full remote shell open a terminal tab and ssh manually.",
      inputSchema: z.object({
        host: z.string().min(1),
        command: z.string().min(1),
        timeoutSecs: z.number().int().min(1).max(600).optional(),
      }),
      execute: async (args) => {
        const { sshExec } = await import("@/modules/workspace/remote");
        try {
          return await sshExec(args.host, args.command, args.timeoutSecs);
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    tailscale_status: tool({
      needsApproval: false,
      description:
        "Read the local Tailscale daemon's status: this machine's hostname and every tailnet peer (hostname, MagicDNS name, Tailscale IPs, online flag). Requires the tailscale CLI on PATH. Use peer hostnames/dns names as ssh hosts when the user mentions their tailnet.",
      inputSchema: z.object({}),
      execute: async () => {
        const { tailscaleStatus } = await import("@/modules/workspace/remote");
        try {
          return await tailscaleStatus();
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
  };
}
