//! Remote host access - SSH + Tailscale (T3 parity, 2026-12-28).
//!
//! KAI is a single-process desktop app: there is deliberately no remote
//! server to drive (unlike T3's client/server split). The meaningful
//! parity subset here is NATIVE remote-host tooling:
//!   - `ssh_list_hosts`  - SSH config host discovery (~/.ssh/config)
//!   - `ssh_check`       - connectivity probe (BatchMode, never prompts)
//!   - `ssh_exec`        - one-shot remote command (agent tool gates it
//!     behind an approval card; never a shell locally)
//!   - `tailscale_status` - `tailscale status --json` device discovery so
//!     tailnet machines are reachable by MagicDNS name
//!
//! SECURITY: ssh invocations are argv-spliced (no local shell), the host
//! token is validated (`is_safe_ssh_host`), and BatchMode + ConnectTimeout
//! guarantee the child can never sit on an interactive password prompt.
//! Captured output is capped before it crosses the IPC boundary.

use serde::Serialize;
use std::io::Read;
use std::sync::mpsc;
use std::time::{Duration, Instant};

const OUTPUT_CAP: usize = 256 * 1024;

/// All command payloads serialize camelCase (TS contract: `latencyMs`,
/// `exitCode`, `dnsName`, ...). Missing `rename_all` leaves them snake_case
/// and every TS field reads undefined.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHost {
    /// Config Host alias (what the user types after `ssh`).
    pub name: String,
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshCheckResult {
    pub ok: bool,
    pub latency_ms: Option<u128>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub timed_out: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscalePeer {
    pub hostname: String,
    pub dns_name: Option<String>,
    pub ips: Vec<String>,
    pub online: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleStatus {
    pub self_hostname: String,
    pub peers: Vec<TailscalePeer>,
}

/// True for SSH destination tokens safe to pass as ONE argv element.
/// `user@host` and plain aliases are fine; anything that could break out of
/// the token (whitespace, quotes, dashes at the start, control bytes,
/// shell metacharacters) is rejected.
pub(crate) fn is_safe_ssh_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 255 {
        return false;
    }
    if host.starts_with('-') || host.starts_with('.') {
        return false;
    }
    host.chars().all(|c| {
        c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '@' | ':' | '[' | ']' | '/')
    })
}

pub(crate) fn validate_ssh_host(host: &str) -> Result<(), String> {
    if is_safe_ssh_host(host) {
        Ok(())
    } else {
        Err(format!("unsafe SSH host: {host}"))
    }
}

/// Parse an OpenSSH client config into host entries. Handles `Host` blocks
/// with `HostName`/`User`/`Port` keywords; wildcard and negated patterns
/// (`*`, `?`, `!`) are skipped. `Include` directives are NOT followed.
pub(crate) fn parse_ssh_config(text: &str) -> Vec<SshHost> {
    let mut hosts: Vec<SshHost> = Vec::new();
    let mut current: Option<SshHost> = None;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let keyword = parts.next().unwrap_or_default().to_ascii_lowercase();
        let value = parts.next().unwrap_or_default().to_string();
        match keyword.as_str() {
            "host" => {
                if let Some(entry) = current.take() {
                    hosts.push(entry);
                }
                // Multiple patterns per Host line; take the first
                // non-wildcard, non-negated one as the display alias.
                let alias = line
                    .split_whitespace()
                    .skip(1)
                    .find(|p| !p.contains('*') && !p.contains('?') && !p.starts_with('!'));
                if let Some(alias) = alias {
                    current = Some(SshHost {
                        name: alias.to_string(),
                        hostname: None,
                        user: None,
                        port: None,
                    });
                }
            }
            "hostname" | "user" | "port" => {
                if let Some(entry) = current.as_mut() {
                    match keyword.as_str() {
                        "hostname" => entry.hostname = Some(value),
                        "user" => entry.user = Some(value),
                        "port" => entry.port = value.parse::<u16>().ok(),
                        _ => unreachable!(),
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(entry) = current.take() {
        hosts.push(entry);
    }
    hosts
}

fn ssh_config_path() -> Option<std::path::PathBuf> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))?;
    let mut p = std::path::PathBuf::from(home);
    p.push(".ssh");
    p.push("config");
    p.exists().then_some(p)
}

#[tauri::command]
pub async fn ssh_list_hosts() -> Result<Vec<SshHost>, String> {
    let path = ssh_config_path().ok_or("No ~/.ssh/config found")?;
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("Cannot read SSH config: {e}"))?;
    Ok(parse_ssh_config(&text))
}

fn ssh_binary() -> Result<std::path::PathBuf, String> {
    if cfg!(windows) {
        let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let candidate = std::path::PathBuf::from(system_root).join("System32\\OpenSSH\\ssh.exe");
        if candidate.exists() {
            return Ok(candidate);
        }
        return Ok(std::path::PathBuf::from("ssh.exe"));
    }
    for candidate in ["/usr/bin/ssh", "/bin/ssh", "/usr/local/bin/ssh"] {
        let path = std::path::PathBuf::from(candidate);
        if path.exists() {
            return Ok(path);
        }
    }
    Ok(std::path::PathBuf::from("ssh"))
}

fn run_ssh_with_timeout(
    host: &str,
    command: Option<&str>,
    connect_timeout_secs: u32,
    overall_timeout_secs: u64,
) -> Result<SshExecResult, String> {
    validate_ssh_host(host)?;
    let ssh = ssh_binary()?;
    let mut cmd = std::process::Command::new(&ssh);
    // CREATE_NO_WINDOW (2026-12-29): KAI is a GUI app (windows_subsystem
    // = "windows"), so a console child spawned without this flag gets a
    // fresh console window flashed for every ssh_check / ssh_exec — the
    // "cmd/pwsh windows while running SSH" report. Matches every other
    // Windows spawn in the codebase.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.arg("-o")
        .arg("BatchMode=yes")
        .arg("-o")
        .arg(format!("ConnectTimeout={connect_timeout_secs}"));
    // Host-key policy (2026-12-28 review nit): an unapproved probe
    // (ssh_check, command == None) must NOT silently write a first-seen key
    // into known_hosts - a spoofed first answer would be trusted forever.
    // Only the approval-gated exec path (ssh_exec) accepts a new key.
    cmd.arg("-o").arg(if command.is_some() {
        "StrictHostKeyChecking=accept-new"
    } else {
        "StrictHostKeyChecking=yes"
    });
    cmd.arg(host);
    if let Some(command) = command {
        cmd.arg(command);
    } else {
        cmd.arg("true");
    }
    // stdin null: ssh in BatchMode never reads stdin, but a child inheriting
    // the GUI process's console stdin can wedge on some Windows setups.
    cmd.stdin(std::process::Stdio::null());
    let mut child = cmd
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("Cannot start ssh: {e}"))?;

    // Dual reader threads (2026-12-30 review): a single reader reading
    // stdout to EOF before touching stderr deadlocks on a chatty stderr
    // (both pipes fill, ssh blocks on write, we block on read). Each pipe
    // gets its own thread and its own bounded read.
    // Cap-then-drain: `take(OUTPUT_CAP)` DROPS the pipe handle at the cap -
    // ssh gets EPIPE, dies, and a truncation is reported as a command
    // failure. Instead read up to the cap, then keep draining to EOF in
    // 8 KB chunks (discarding) so the child never sees a broken pipe.
    fn read_capped<R: Read>(mut r: R, tx: mpsc::Sender<Vec<u8>>) {
        let mut kept = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match r.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if kept.len() < OUTPUT_CAP {
                        let room = OUTPUT_CAP - kept.len();
                        kept.extend_from_slice(&buf[..n.min(room)]);
                    }
                    // Past the cap: drain, discard.
                }
                Err(_) => break,
            }
        }
        let _ = tx.send(kept);
    }

    // Separate channels per pipe: arrival order is not deterministic, so
    // stdout/stderr must not share one channel.
    let (out_tx, out_rx) = mpsc::channel();
    let (err_tx, err_rx) = mpsc::channel();
    let stdout_handle = child.stdout.take();
    let stderr_handle = child.stderr.take();
    if let Some(s) = stdout_handle {
        std::thread::spawn(move || read_capped(s, out_tx));
    }
    if let Some(s) = stderr_handle {
        std::thread::spawn(move || read_capped(s, err_tx));
    }

    let start = Instant::now();
    let timed_out = loop {
        match child.try_wait() {
            Ok(Some(_)) => break false,
            Ok(None) => {
                if start.elapsed() >= Duration::from_secs(overall_timeout_secs) {
                    break true;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                return Err(format!("ssh wait failed: {e}"));
            }
        }
    };
    if timed_out {
        let _ = child.kill();
    }
    let status = child.wait().ok();
    // recv_timeout, not recv: a killed child can leave a reader thread
    // blocked if its pipe never reaches EOF (Windows console children).
    let out = out_rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
    let err = err_rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
    let exit_code = status
        .and_then(|s| s.code())
        .unwrap_or(if timed_out { -1 } else { 0 });
    Ok(SshExecResult {
        stdout: String::from_utf8_lossy(&out).to_string(),
        stderr: String::from_utf8_lossy(&err).to_string(),
        exit_code,
        timed_out,
    })
}

#[tauri::command]
pub async fn ssh_check(host: String) -> Result<SshCheckResult, String> {
    let start = Instant::now();
    // spawn_blocking: run_ssh_with_timeout parks on std threads reading
    // pipes - running it inline parks a tokio IPC worker (the same class of
    // bug as the 2026-12-28 boot stall).
    let result = tokio::task::spawn_blocking(move || run_ssh_with_timeout(&host, None, 5, 20))
        .await
        .map_err(|e| format!("ssh worker: {e}"))??;
    let latency_ms = if result.timed_out {
        None
    } else if result.exit_code == 0 {
        Some(start.elapsed().as_millis())
    } else {
        None
    };
    Ok(SshCheckResult {
        ok: !result.timed_out && result.exit_code == 0,
        latency_ms,
        error: if result.exit_code == 0 && !result.timed_out {
            None
        } else if result.timed_out {
            Some("timed out".into())
        } else {
            let text = result.stderr.trim();
            (!text.is_empty()).then(|| text.chars().take(200).collect())
        },
    })
}

#[tauri::command]
pub async fn ssh_exec(
    host: String,
    command: String,
    timeout_secs: Option<u64>,
) -> Result<SshExecResult, String> {
    let overall = timeout_secs.unwrap_or(120).clamp(1, 600);
    if command.trim().is_empty() {
        return Err("Empty command".into());
    }
    tokio::task::spawn_blocking(move || run_ssh_with_timeout(&host, Some(&command), 10, overall))
        .await
        .map_err(|e| format!("ssh worker: {e}"))?
}

/// Parse the subset of `tailscale status --json` KAI cares about.
pub(crate) fn parse_tailscale_status(text: &str) -> Result<TailscaleStatus, String> {
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("tailscale status JSON: {e}"))?;
    let self_hostname = value
        .get("Self")
        .and_then(|s| s.get("HostName"))
        .and_then(|h| h.as_str())
        .unwrap_or("")
        .to_string();
    let mut peers = Vec::new();
    if let Some(peer_map) = value.get("Peer").and_then(|p| p.as_object()) {
        for peer in peer_map.values() {
            let hostname = peer
                .get("HostName")
                .and_then(|h| h.as_str())
                .unwrap_or("")
                .to_string();
            if hostname.is_empty() {
                continue;
            }
            let dns_name = peer
                .get("DNSName")
                .and_then(|d| d.as_str())
                .map(|d| d.trim_end_matches('.').to_string())
                .filter(|d| !d.is_empty());
            let ips = peer
                .get("TailscaleIPs")
                .and_then(|i| i.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|ip| ip.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let online = peer.get("Online").and_then(|o| o.as_bool()).unwrap_or(false);
            peers.push(TailscalePeer {
                hostname,
                dns_name,
                ips,
                online,
            });
        }
    }
    peers.sort_by(|a, b| a.hostname.cmp(&b.hostname));
    Ok(TailscaleStatus {
        self_hostname,
        peers,
    })
}

fn tailscale_binary() -> std::path::PathBuf {
    if cfg!(windows) {
        let candidate = std::path::PathBuf::from("C:\\Program Files\\Tailscale\\tailscale.exe");
        if candidate.exists() {
            return candidate;
        }
        return std::path::PathBuf::from("tailscale.exe");
    }
    for candidate in ["/usr/local/bin/tailscale", "/usr/bin/tailscale", "/opt/homebrew/bin/tailscale"] {
        let path = std::path::PathBuf::from(candidate);
        if path.exists() {
            return path;
        }
    }
    std::path::PathBuf::from("tailscale")
}

#[tauri::command]
pub async fn tailscale_status() -> Result<TailscaleStatus, String> {
    let exe = tailscale_binary();
    // spawn_blocking: .output() parks the thread on the child's pipes.
    let out = tokio::task::spawn_blocking(move || {
        let mut cmd = std::process::Command::new(exe);
        cmd.args(["status", "--json"]);
        // Same no-console-window guard as the ssh spawn above.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.output()
    })
    .await
    .map_err(|e| format!("tailscale worker: {e}"))?
    .map_err(|_| "tailscale CLI not found on PATH".to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("tailscale status failed: {}", err.trim()));
    }
    parse_tailscale_status(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unsafe_hosts() {
        assert!(is_safe_ssh_host("myserver"));
        assert!(is_safe_ssh_host("user@example.com"));
        assert!(is_safe_ssh_host("100.101.102.103"));
        assert!(!is_safe_ssh_host(""));
        assert!(!is_safe_ssh_host("-oProxyCommand=evil"));
        assert!(!is_safe_ssh_host("a b"));
        assert!(!is_safe_ssh_host("a;b"));
        assert!(!is_safe_ssh_host("a\nb"));
        assert!(!is_safe_ssh_host("`id`"));
    }

    #[test]
    fn parses_ssh_config_blocks() {
        let text = "\n\
            # a comment\n\
            Host web box\n\
              HostName 192.168.1.10\n\
              User deploy\n\
              Port 2222\n\
            \n\
            Host *\n\
              Compression yes\n\
            \n\
            Host laptop\n\
              HostName laptop.tailnet.ts.net\n\
            ";
        let hosts = parse_ssh_config(text);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].name, "web");
        assert_eq!(hosts[0].hostname.as_deref(), Some("192.168.1.10"));
        assert_eq!(hosts[0].user.as_deref(), Some("deploy"));
        assert_eq!(hosts[0].port, Some(2222));
        // The `Host *` block is skipped entirely.
        assert_eq!(hosts[1].name, "laptop");
        assert_eq!(hosts[1].hostname.as_deref(), Some("laptop.tailnet.ts.net"));
        assert!(hosts[1].user.is_none());
    }

    #[test]
    fn parses_tailscale_status_json() {
        let text = r#"{
            "Self": { "HostName": "boxy" },
            "Peer": {
                "key1": { "HostName": "laptop", "DNSName": "laptop.tailnet.ts.net.", "TailscaleIPs": ["100.64.0.1"], "Online": true },
                "key2": { "HostName": "nas", "DNSName": "", "TailscaleIPs": ["100.64.0.2"], "Online": false },
                "key3": { "TailscaleIPs": [], "Online": true }
            }
        }"#;
        let status = parse_tailscale_status(text).unwrap();
        assert_eq!(status.self_hostname, "boxy");
        assert_eq!(status.peers.len(), 2); // key3 has no HostName -> dropped
        assert_eq!(status.peers[0].hostname, "laptop");
        assert_eq!(status.peers[0].dns_name.as_deref(), Some("laptop.tailnet.ts.net"));
        assert!(status.peers[0].online);
        assert!(!status.peers[1].online);
        assert_eq!(status.peers[1].ips, vec!["100.64.0.2".to_string()]);
    }

    #[test]
    fn tailscale_json_must_be_valid() {
        assert!(parse_tailscale_status("not json").is_err());
    }
}
