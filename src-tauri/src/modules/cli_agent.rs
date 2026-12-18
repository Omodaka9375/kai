//! CLI agent process bridge — spawns an external agent CLI (Claude Code,
//! Codex app-server) as a long-lived child with line-oriented stdio, so the
//! webview can drive a subscription-authenticated agent while answers to its
//! approval requests still land on KAI's normal approval cards.
//!
//! The webview cannot spawn processes, so this module owns the child:
//!   - `cli_agent_spawn(provider, cwd, args, on_event)` → id. stdout/stderr are
//!     read line-by-line on background threads and pushed as `CliAgentEvent`s
//!     over a Tauri Channel (stdout and stderr are protocol streams, NOT a
//!     TTY; no PTY is created).
//!   - `cli_agent_write(id, line)` — one JSON line to the child's stdin (the
//!     NDJSON / JSON-RPC protocol message: user turn, control_response, ...).
//!   - `cli_agent_kill(id)` — stop the child (and its whole tree).
//!
//! SUBSCRIPTION SAFETY: the child is spawned with the provider API-key env
//! vars REMOVED (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`,
//! `OPENAI_API_KEY`, `CODEX_API_KEY` — see `SCRUBBED_ENV`). A CLI that sees
//! its API-key variable bills the API instead of the user's subscription; the
//! user's CLI login is the only credential these providers are allowed to use.
//!
//! Process-tree cleanup mirrors `shell::job` (Windows Job Object with
//! KILL_ON_JOB_CLOSE) and `shell::kill_child_tree` (Unix process group), so a
//! closed KAI does not orphan CLI children.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;

use serde::Serialize;
use tauri::ipc::Channel;

use crate::modules::lock::{rwlock_read, rwlock_write};

/// Environment variables stripped from the child. Each of these makes the
/// CLI bill the provider API instead of the subscription login.
pub const SCRUBBED_ENV: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    // Alternate-provider switches a subscription user should not inherit.
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

/// Hard cap on one protocol line (JSONL lines can carry tool output / images).
const MAX_LINE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Serialize)]
pub struct CliAgentEvent {
    /// "stdout" | "stderr" | "exit"
    pub kind: String,
    /// One line of protocol output (empty for `exit`).
    pub line: String,
    /// Exit code for `kind == "exit"` (None when killed by a signal).
    pub code: Option<i32>,
    /// True when `line` exceeded the per-line cap and was cut.
    pub truncated: bool,
}

impl CliAgentEvent {
    fn line(kind: &str, line: String, truncated: bool) -> Self {
        Self { kind: kind.to_string(), line, code: None, truncated }
    }
    fn exit(code: Option<i32>) -> Self {
        Self { kind: "exit".to_string(), line: String::new(), code, truncated: false }
    }
}

struct CliChild {
    pid: u32,
    stdin: Mutex<Option<ChildStdin>>,
    /// Windows: kill-on-close Job holding the child AND its descendants.
    #[cfg(windows)]
    _job: Option<crate::modules::shell::job::KillJob>,
}

#[derive(Default)]
pub struct CliAgentState {
    children: RwLock<HashMap<u32, Arc<CliChild>>>,
    next_id: AtomicU32,
}

/// Program name for a provider id. Unknown providers are refused.
fn program_for(provider: &str) -> Result<&'static str, String> {
    match provider {
        "claude-cli" => Ok("claude"),
        "codex-cli" => Ok("codex"),
        other => Err(format!("unknown CLI provider: {other}")),
    }
}

/// True when an env var must not be inherited by a CLI child (see SCRUBBED_ENV).
pub fn is_scrubbed_env_key(name: &str) -> bool {
    SCRUBBED_ENV.iter().any(|k| k.eq_ignore_ascii_case(name))
}

/// Resolve `program` on PATH. On Windows an npm-style `.cmd`/`.bat` shim
/// cannot be exec'd directly by CreateProcess — such matches run via
/// `cmd.exe /C` instead. Returns `(path, use_cmd_shim)`.
fn resolve_program(program: &str) -> Option<(PathBuf, bool)> {
    let exts: &[&str] = if cfg!(windows) { &["exe", "cmd", "bat"] } else { &[""] };
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    for dir in dirs {
        for ext in exts {
            let candidate = if ext.is_empty() {
                dir.join(program)
            } else {
                dir.join(format!("{program}.{ext}"))
            };
            if candidate.is_file() {
                let shim = cfg!(windows)
                    && candidate
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
                return Some((candidate, shim));
            }
        }
    }
    None
}

fn build_command(provider: &str, cwd: Option<&str>, args: &[String]) -> Result<Command, String> {
    let program = program_for(provider)?;
    build_command_for_program(program, cwd, args)
}

fn build_command_for_program(program: &str, cwd: Option<&str>, args: &[String]) -> Result<Command, String> {
    let (path, use_cmd_shim) = resolve_program(program).ok_or_else(|| {
        format!("{program} is not installed or not on PATH — install the {program} CLI and sign in first")
    })?;
    let mut cmd = if use_cmd_shim {
        let mut c = Command::new("cmd.exe");
        c.arg("/C").arg(&path);
        c
    } else {
        Command::new(&path)
    };
    cmd.args(args);
    if let Some(dir) = cwd.filter(|d| !d.is_empty()) {
        cmd.current_dir(dir);
    }
    for key in SCRUBBED_ENV {
        cmd.env_remove(key);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        // Updater auto-restart gives children a machine-only PATH; merge the
        // registry PATH back in (same fix as one-shot shells).
        cmd.env("PATH", crate::modules::startup_env::merged_windows_path());
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0); // own process group so kill reaps the tree
    }
    Ok(cmd)
}

fn read_stream<R: BufRead>(mut reader: R, kind: &'static str, channel: Channel<CliAgentEvent>) {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        buf.clear();
        let read = {
            let mut limited = Read::take(&mut reader, (MAX_LINE_BYTES + 1) as u64);
            limited.read_until(b'\n', &mut buf)
        };
        match read {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let truncated = buf.len() > MAX_LINE_BYTES;
        if truncated {
            buf.truncate(MAX_LINE_BYTES);
        }
        while matches!(buf.last(), Some(b'\n') | Some(b'\r')) {
            buf.pop();
        }
        let line = String::from_utf8_lossy(&buf).into_owned();
        let _ = channel.send(CliAgentEvent::line(kind, line, truncated));
    }
}

fn monitor(mut child: Child, channel: Channel<CliAgentEvent>) {
    let status = child.wait();
    let code = status.ok().and_then(|s| s.code());
    let _ = channel.send(CliAgentEvent::exit(code));
}

/// Spawn a CLI agent process. `args` are the provider-specific protocol
/// flags (e.g. Claude: `--output-format stream-json --input-format stream-json
/// --verbose --permission-prompt-tool stdio`). Returns a handle id.
#[tauri::command]
pub fn cli_agent_spawn(
    state: tauri::State<CliAgentState>,
    provider: String,
    cwd: Option<String>,
    args: Vec<String>,
    on_event: Channel<CliAgentEvent>,
) -> Result<u32, String> {
    let mut cmd = build_command(&provider, cwd.as_deref(), &args)?;
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to start {provider}: {e}"))?;
    let pid = child.id();

    #[cfg(windows)]
    let job = match crate::modules::shell::job::KillJob::assign(pid) {
        Ok(j) => Some(j),
        Err(e) => {
            log::warn!("cli_agent: job-object setup failed for pid={pid}: {e}");
            None
        }
    };

    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    // Kill the child if a stream/setup half fails after spawn.
    if stdout.is_none() || stderr.is_none() {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
        return Err("spawned CLI child has no stdio pipes".to_string());
    }

    if let Some(out) = stdout {
        let ch = on_event.clone();
        thread::Builder::new()
            .name(format!("kai-cli-out-{pid}"))
            .spawn(move || read_stream(BufReader::new(out), "stdout", ch))
            .map_err(|e| format!("spawn stdout reader: {e}"))?;
    }
    if let Some(err) = stderr {
        let ch = on_event.clone();
        thread::Builder::new()
            .name(format!("kai-cli-err-{pid}"))
            .spawn(move || read_stream(BufReader::new(err), "stderr", ch))
            .map_err(|e| format!("spawn stderr reader: {e}"))?;
    }
    {
        let ch = on_event;
        thread::Builder::new()
            .name(format!("kai-cli-wait-{pid}"))
            .spawn(move || monitor(child, ch))
            .map_err(|e| format!("spawn wait thread: {e}"))?;
    }

    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let entry = Arc::new(CliChild {
        pid,
        stdin: Mutex::new(stdin),
        #[cfg(windows)]
        _job: job,
    });
    rwlock_write(&state.children).insert(id, entry);
    Ok(id)
}

/// Write one protocol line to the child's stdin (newline appended).
#[tauri::command]
pub fn cli_agent_write(state: tauri::State<CliAgentState>, id: u32, line: String) -> Result<(), String> {
    let child = rwlock_read(&state.children)
        .get(&id)
        .cloned()
        .ok_or_else(|| format!("no CLI agent with id {id}"))?;
    let mut guard = child.stdin.lock().map_err(|_| "stdin lock poisoned".to_string())?;
    let stdin = guard
        .as_mut()
        .ok_or_else(|| format!("CLI agent {id} stdin is closed"))?;
    stdin
        .write_all(line.as_bytes())
        .and_then(|_| stdin.write_all(b"\n"))
        .and_then(|_| stdin.flush())
        .map_err(|e| format!("write to CLI agent {id} failed: {e}"))
}

/// Stop the child and its whole process tree, and forget the handle.
#[tauri::command]
pub fn cli_agent_kill(state: tauri::State<CliAgentState>, id: u32) -> Result<(), String> {
    let Some(child) = rwlock_write(&state.children).remove(&id) else {
        return Ok(());
    };
    // Close stdin first so a well-behaved CLI can exit on its own.
    if let Ok(mut guard) = child.stdin.lock() {
        *guard = None;
    }
    #[cfg(windows)]
    if let Some(job) = child._job.as_ref() {
        job.terminate();
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.pid as libc::pid_t), libc::SIGKILL);
    }
    #[cfg(windows)]
    let _ = child.pid;
    Ok(())
}

/// Kill every live CLI child (app exit / cleanup).
pub fn kill_all(state: &CliAgentState) {
    let ids: Vec<u32> = rwlock_read(&state.children).keys().copied().collect();
    for id in ids {
        let Some(child) = rwlock_write(&state.children).remove(&id) else { continue };
        if let Ok(mut guard) = child.stdin.lock() {
            *guard = None;
        }
        #[cfg(windows)]
        if let Some(job) = child._job.as_ref() {
            job.terminate();
        }
        #[cfg(unix)]
        unsafe {
            libc::kill(-(child.pid as libc::pid_t), libc::SIGKILL);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrubbed_env_covers_every_api_key_var_both_clis_bill_with() {
        for key in [
            "ANTHROPIC_API_KEY",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "OPENAI_API_KEY",
            "CODEX_API_KEY",
        ] {
            assert!(is_scrubbed_env_key(key), "{key} must be scrubbed");
            assert!(is_scrubbed_env_key(&key.to_lowercase()), "case-insensitive");
        }
        assert!(!is_scrubbed_env_key("PATH"));
        assert!(!is_scrubbed_env_key("HOME"));
    }

    #[test]
    fn provider_ids_map_to_their_cli_programs() {
        assert_eq!(program_for("claude-cli").unwrap(), "claude");
        assert_eq!(program_for("codex-cli").unwrap(), "codex");
        assert!(program_for("openai").is_err());
    }

    #[test]
    fn unknown_provider_is_refused_before_spawn() {
        let err = build_command("nope", None, &[]).unwrap_err();
        assert!(err.contains("unknown CLI provider"), "{err}");
    }

    #[test]
    fn missing_program_reports_an_install_hint() {
        // A program that cannot exist on PATH.
        let err = build_command_for_program("kai-definitely-missing-cli-xyz", None, &[]).unwrap_err();
        assert!(err.contains("not installed"), "{err}");
    }
}
