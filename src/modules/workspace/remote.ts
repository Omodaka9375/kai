/** Remote host access wrappers (SSH + Tailscale, T3 parity 2026-12-28).
 *  Thin invoke wrappers over the Rust `remote` module. The agent-facing
 *  tools live in ai/tools/remoteHosts.ts; the UI probe (status bar) reads
 *  these lazily. */
import { invoke } from "@tauri-apps/api/core";

export interface SshHost {
  name: string;
  hostname?: string;
  user?: string;
  port?: number;
}

export interface SshCheckResult {
  ok: boolean;
  latencyMs?: number | null;
  error?: string | null;
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

export interface TailscalePeer {
  hostname: string;
  dnsName?: string | null;
  ips: string[];
  online: boolean;
}

export interface TailscaleStatus {
  selfHostname: string;
  peers: TailscalePeer[];
}

export function sshListHosts(): Promise<SshHost[]> {
  return invoke<SshHost[]>("ssh_list_hosts");
}

export function sshCheck(host: string): Promise<SshCheckResult> {
  return invoke<SshCheckResult>("ssh_check", { host });
}

export function sshExec(host: string, command: string, timeoutSecs?: number): Promise<SshExecResult> {
  return invoke<SshExecResult>("ssh_exec", { host, command, timeoutSecs: timeoutSecs ?? null });
}

export function tailscaleStatus(): Promise<TailscaleStatus> {
  return invoke<TailscaleStatus>("tailscale_status");
}
