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
    // Google: an API key / service-account creds would make `agy` bill the
    // Vertex/Gemini API instead of the Google subscription login.
    "GOOGLE_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_APPLICATION_CREDENTIALS_JSON",
    // Alternate-provider switches a subscription user should not inherit.
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    // 2026-12-30 review: the new ACP CLIs (opencode/pi/kiro/...) route
    // "auto" models through MANY providers. Any of these keys in the env
    // would make the CLI bill the API instead of the subscription login.
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "OPENROUTER_API_KEY",
    "XAI_API_KEY",
    "DEEPSEEK_API_KEY",
    "GROQ_API_KEY",
    "MISTRAL_API_KEY",
    "CEREBRAS_API_KEY",
    "ZAI_API_KEY",
    "ASSEMBLYAI_API_KEY",
    // Kiro bills via IAM Identity / Builder-ID - AWS creds would switch it
    // to a raw AWS account.
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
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

/// Terminate a child tree. Windows: the Job Object when it was assigned,
/// otherwise a `taskkill /T /F` fallback (a failed Job setup must not make
/// kill a no-op). Unix: the process group.
fn kill_child_tree(child: &CliChild) {
    #[cfg(windows)]
    {
        if let Some(job) = child._job.as_ref() {
            job.terminate();
            return;
        }
        let _ = Command::new("taskkill")
            .args(["/PID", &child.pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.pid as libc::pid_t), libc::SIGKILL);
    }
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
        "antigravity-cli" => Ok("agy"),
        // ACP subscription CLIs (T3 parity 2026-12-28) - same spawn bridge,
        // argv "acp" (Agent Client Protocol over stdio).
        "opencode-cli" => Ok("opencode"),
        "copilot-cli" => Ok("copilot"),
        "kiro-cli" => Ok("kiro-cli"),
        "pi-cli" => Ok("pi"),
        "muse-cli" => Ok("muse"),
        other => Err(format!("unknown CLI provider: {other}")),
    }
}

/// True when an env var must not be inherited by a CLI child (see SCRUBBED_ENV).
pub fn is_scrubbed_env_key(name: &str) -> bool {
    SCRUBBED_ENV.iter().any(|k| k.eq_ignore_ascii_case(name))
}

/// Well-known Unix install locations that a GUI-launched KAI does NOT see
/// on PATH: launchd hands macOS apps a minimal PATH (/usr/bin:/bin:...),
/// so Homebrew (/opt/homebrew/bin, /usr/local/bin), the Claude native
/// installer's ~/.local/bin, npm-global / Volta / mise shims etc. are all
/// invisible to `std::env::var_os("PATH")` — while the Settings probe
/// (`$SHELL -lc "claude --version"`) finds them through the login shell.
/// Searching these dirs (deduped, after PATH) keeps spawn and probe in
/// agreement. Pure (home is a parameter) so it is unit-testable on Windows.
/// `#[cfg_attr(not(unix), allow(dead_code))]` — only `search_dirs` calls it,
/// and only on Unix; tests exercise it everywhere.
#[cfg_attr(not(unix), allow(dead_code))]
fn unix_extra_search_dirs(home: Option<&std::path::Path>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = [
        "/opt/homebrew/bin",            // Homebrew, Apple Silicon
        "/usr/local/bin",               // Homebrew (Intel), manual installs
        "/home/linuxbrew/.linuxbrew/bin", // Homebrew on Linux
    ]
    .iter()
    .map(PathBuf::from)
    .collect();
    if let Some(home) = home {
        for sub in [
            ".local/bin",              // Claude native installer, pipx
            ".npm-global/bin",         // npm global prefix (common macOS setup)
            ".npm-packages/bin",
            ".volta/bin",              // Volta shims (Node CLIs)
            ".local/share/mise/shims", // mise shims
            ".yarn/bin",
        ] {
            dirs.push(home.join(sub));
        }
    }
    dirs.sort();
    dirs.dedup();
    dirs
}

/// PATH dirs first, then (Unix) the well-known install locations a
/// GUI-launched process misses. Deduped, order-preserving.
fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    #[cfg(unix)]
    {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        for dir in unix_extra_search_dirs(home.as_deref()) {
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    dirs
}

/// The search_dirs list joined as a PATH string, so the child (an npm JS
/// shim needs `node`, a Homebrew binary may need sibling tools) sees the
/// same locations the resolver searched. Unix only. Also the PATH used by
/// the MCP stdio spawn: a Dock/launchd-launched KAI on macOS gets a minimal
/// PATH (/usr/bin:/bin), so a bare `uvx`/`npx` in kai-mcp.json fails with
/// "spawn failed: No such file or directory" without this.
#[cfg(unix)]
pub(crate) fn augmented_path() -> Option<std::ffi::OsString> {
    let dirs = search_dirs();
    if dirs.is_empty() {
        return None;
    }
    std::env::join_paths(dirs).ok()
}

/// True when `candidate` is a runnable file: a regular file, and on Unix
/// carrying an execute bit (a non-executable `claude` in a bin dir is not
/// a CLI, and exec'ing it would only fail later with a worse error).
fn is_runnable(candidate: &std::path::Path) -> bool {
    let Ok(meta) = std::fs::metadata(candidate) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Resolve `program` in `dirs` (first match wins). On Windows an npm-style
/// `.cmd`/`.bat` shim cannot be exec'd directly by CreateProcess — such
/// matches run via `cmd.exe /C` instead. Returns `(path, use_cmd_shim)`.
fn resolve_in_dirs(program: &str, dirs: &[PathBuf]) -> Option<(PathBuf, bool)> {
    let exts: &[&str] = if cfg!(windows) { &["exe", "cmd", "bat"] } else { &[""] };
    for dir in dirs {
        for ext in exts {
            let candidate = if ext.is_empty() {
                dir.join(program)
            } else {
                dir.join(format!("{program}.{ext}"))
            };
            if is_runnable(&candidate) {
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

/// Resolve `program` on PATH plus the Unix well-known install dirs.
pub(crate) fn resolve_program(program: &str) -> Option<(PathBuf, bool)> {
    resolve_in_dirs(program, &search_dirs())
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
        // Same PATH the resolver searched, so the child finds its own
        // runtime (node for an npm shim, siblings from the same bin dir).
        if let Some(path) = augmented_path() {
            cmd.env("PATH", path);
        }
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
    kill_child_tree(&child);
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
        kill_child_tree(&child);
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
            // 2026-12-30 review: the ACP CLIs route auto models through
            // these providers - an inherited key would bill the API.
            "OPENROUTER_API_KEY",
            "XAI_API_KEY",
            "DEEPSEEK_API_KEY",
            "GROQ_API_KEY",
            "MISTRAL_API_KEY",
            "CEREBRAS_API_KEY",
            "GOOGLE_GENERATIVE_AI_API_KEY",
            "AWS_ACCESS_KEY_ID",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_PROFILE",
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
        assert_eq!(program_for("antigravity-cli").unwrap(), "agy");
        // 2026-12-30 review: the five new ACP CLI arms were untested.
        assert_eq!(program_for("opencode-cli").unwrap(), "opencode");
        assert_eq!(program_for("copilot-cli").unwrap(), "copilot");
        assert_eq!(program_for("kiro-cli").unwrap(), "kiro-cli");
        assert_eq!(program_for("pi-cli").unwrap(), "pi");
        assert_eq!(program_for("muse-cli").unwrap(), "muse");
        assert!(program_for("openai").is_err());
    }

    #[test]
    fn google_api_key_env_is_scrubbed() {
        // agy must bill the Google subscription login, never an API key.
        assert!(is_scrubbed_env_key("GOOGLE_API_KEY"));
        assert!(is_scrubbed_env_key("GEMINI_API_KEY"));
        assert!(is_scrubbed_env_key("GOOGLE_APPLICATION_CREDENTIALS"));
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

    #[test]
    fn unix_extra_search_dirs_covers_gui_launch_path_gaps() {
        // macOS GUI launches inherit a launchd PATH without Homebrew or
        // ~/.local/bin: the status probe (`$SHELL -lc`) finds the CLI but
        // the raw PATH lookup missed it. The resolver must search these.
        let home = PathBuf::from("/Users/u");
        let dirs = unix_extra_search_dirs(Some(&home));
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
        assert!(dirs.contains(&home.join(".local/bin")));
        assert!(dirs.contains(&home.join(".npm-global/bin")));
        // No HOME (headless): the absolute dirs still apply.
        assert!(!unix_extra_search_dirs(None).is_empty());
        // Deduped and sorted.
        let mut sorted = dirs.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(dirs, sorted);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_in_dirs_finds_executable_in_well_known_dir() {
        let dir = std::env::temp_dir().join(format!("kai-cli-resolve-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("claude");
        std::fs::write(&fake, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let hit = resolve_in_dirs("claude", std::slice::from_ref(&dir));
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(hit, Some((fake, false)));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_in_dirs_skips_non_executable_files() {
        let dir = std::env::temp_dir().join(format!("kai-cli-noexec-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("claude");
        std::fs::write(&fake, "not a binary").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        let hit = resolve_in_dirs("claude", std::slice::from_ref(&dir));
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(hit, None);
    }
}
