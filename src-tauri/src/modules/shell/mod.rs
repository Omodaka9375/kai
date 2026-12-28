pub mod background;
mod elevate;
#[cfg(windows)]
pub mod job;
pub mod ringbuffer;
pub mod session;

use std::collections::HashMap;
use std::io::Read;
#[cfg(windows)]
use std::path::Path;
use std::path::PathBuf;
use std::process::{Command, Stdio};
#[cfg(windows)]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, RwLock};
use std::thread;
use std::time::{Duration, Instant};
#[cfg(windows)]
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::AppHandle;

use crate::modules::lock::{rwlock_read, rwlock_write};
use crate::modules::vault::{mask_vault_values, resolve_env_refs, VaultState};
#[cfg(windows)]
use crate::modules::workspace::validate_wsl_distro_name;
use crate::modules::workspace::{resolve_path, WorkspaceEnv};

use background::{BackgroundLogResponse, BackgroundProc, BackgroundProcInfo};
use session::{SessionRunOutput, ShellSession};

const DEFAULT_TIMEOUT_SECS: u64 = 120;
const MAX_TIMEOUT_SECS: u64 = 1000;
const MAX_OUTPUT_BYTES: usize = 256 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(50);
/// How long to wait for a pipe-drain thread after the child is gone.
/// Normal EOF delivery is immediate; this budget only covers a straggler
/// process keeping the pipe open past a kill (see the bounded-collection
/// comment in `run_blocking_cancellable`).
const DRAIN_GRACE_AFTER_KILL: Duration = Duration::from_millis(2_000);

/// Receive a drain result with a hard deadline. `Ok` on EOF-sends; on
/// timeout return what the pipe had as already-lost (empty) with the
/// truncated flag set so output honesty is preserved.
fn recv_drain_with_deadline(
    rx: mpsc::Receiver<(Vec<u8>, bool)>,
    grace: Duration,
) -> (Vec<u8>, bool) {
    match rx.recv_timeout(grace) {
        Ok(pair) => pair,
        Err(_) => (Vec::new(), true),
    }
}

#[derive(Serialize)]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub truncated: bool,
}

/// Runs a one-shot command via the user's login shell. Output is capped and
/// the process is force-killed on timeout. We deliberately do NOT pipe into
/// the user's interactive PTY — that would fight their input. AI tool calls
/// are presented in chat as their own structured result.
///
/// VAULT ENV (2026-11-18): `env` values may be `vault:NAME` references —
/// resolved HERE, in Rust, into the child's environment. Values never cross
/// the IPC boundary toward the webview; the command's captured stdout/stderr
/// are masked against the injected values before the result returns.
// Arg count is dictated by Tauri's flat command params + the vault env
// plumbed through the spawn chain; grouping into a struct would move the
// flatness requirement into every caller for no design gain.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn shell_run_command(
    app: AppHandle,
    vault: tauri::State<'_, VaultState>,
    command: String,
    cwd: Option<String>,
    timeout_secs: Option<u64>,
    workspace: Option<WorkspaceEnv>,
    sandbox_root: Option<String>,
    sandbox_read_only: Option<bool>,
    env: Option<HashMap<String, String>>,
) -> Result<CommandOutput, String> {
    let trimmed = command.trim().to_string();
    if trimmed.is_empty() {
        return Err("empty command".into());
    }

    // Resolve vault refs on the async runtime (keyring IO) BEFORE the
    // blocking worker thread — the worker stays sync-only.
    let resolved_env = resolve_env_refs(&app, &vault, env)?;

    let workspace = WorkspaceEnv::from_option(workspace);
    let cwd_path = if let Some(dir) = cwd.as_deref().filter(|s| !s.is_empty()) {
        let p = resolve_path(dir, &workspace);
        if !p.is_dir() {
            return Err(format!("cwd is not a directory: {}", p.display()));
        }
        Some(dir.to_string())
    } else {
        None
    };

    let dur = Duration::from_secs(
        timeout_secs
            .unwrap_or(DEFAULT_TIMEOUT_SECS)
            .clamp(1, MAX_TIMEOUT_SECS),
    );

    // The blocking spawn + wait runs on a worker thread so the Tauri async
    // runtime stays unblocked. AWAIT the worker (tokio oneshot) instead of
    // blocking a tokio worker on a std mpsc recv: the old `rx.recv()` parked
    // ONE of the runtime's worker threads per concurrent one-shot command, so
    // 16 concurrent spawns (the CLI install probes at boot) froze EVERY async
    // command behind them - including session hydration and store IO.
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<CommandOutput, String>>();
    let sandbox = sandbox_root.filter(|s| !s.is_empty());
    let read_only = sandbox_read_only.unwrap_or(false);
    thread::spawn(move || {
        let _ = tx.send(run_blocking_sandbox(
            trimmed, cwd_path, workspace, dur, sandbox, read_only, resolved_env,
        ));
    });

    rx.await.map_err(|e| e.to_string())?
}

/// Run a command with a privilege-elevation prompt (UAC / auth dialog /
/// polkit) and capture output. Distinct from `shell_run_command` — elevation is
/// a stronger trust boundary and must be requested explicitly by the caller.
#[tauri::command]
pub async fn shell_run_elevated(
    command: String,
    cwd: Option<String>,
    timeout_secs: Option<u64>,
    workspace: Option<WorkspaceEnv>,
) -> Result<CommandOutput, String> {
    let workspace = WorkspaceEnv::from_option(workspace);
    let dur = Duration::from_secs(
        timeout_secs
            .unwrap_or(DEFAULT_TIMEOUT_SECS)
            .clamp(1, MAX_TIMEOUT_SECS),
    );

    // Blocking spawn + wait on a worker thread so the async runtime stays free.
    // AWAIT the worker (tokio oneshot) - a std mpsc recv would park a tokio
    // worker, starving every other async command (see shell_run_command).
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<CommandOutput, String>>();
    thread::spawn(move || {
        let _ = tx.send(elevate::run_elevated(command, cwd, &workspace, dur));
    });
    rx.await.map_err(|e| e.to_string())?
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn run_blocking_cancellable_pub(
    command: String,
    cwd: Option<String>,
    workspace: WorkspaceEnv,
    dur: Duration,
    cancel: Option<&std::sync::atomic::AtomicBool>,
    sandbox: Option<(&str, bool)>,
    vault_env: Option<HashMap<String, String>>,
) -> Result<CommandOutput, String> {
    run_blocking_cancellable(
        command,
        cwd,
        workspace,
        dur,
        cancel,
        sandbox,
        vault_env,
    )
}

/// `run_blocking` with an OS-confinement root + mode. `read_only = true`
/// (readOnly) allows reads anywhere and confines WRITES to the project — the
/// L1 readOnly contract, enforced by the OS. `read_only = false`
/// (workspaceOnly) confines reads AND writes.
fn run_blocking_sandbox(
    command: String,
    cwd: Option<String>,
    workspace: WorkspaceEnv,
    dur: Duration,
    sandbox_root: Option<String>,
    read_only: bool,
    vault_env: Option<HashMap<String, String>>,
) -> Result<CommandOutput, String> {
    run_blocking_cancellable(
        command,
        cwd,
        workspace,
        dur,
        None,
        sandbox_root.as_deref().map(|r| (r, read_only)),
        vault_env,
    )
}

/// Apply resolved vault env to a child Command. For WSL workspaces the child
/// is wsl.exe — env vars do NOT flow into the distro unless the var is
/// listed in WSLENV, so append the injected keys there (colon-separated,
/// same semantics as a user-set WSLENV).
pub(crate) fn apply_vault_env(cmd: &mut Command, workspace: &WorkspaceEnv, env: &HashMap<String, String>) {
    for (k, v) in env {
        cmd.env(k, v);
    }
    if matches!(workspace, WorkspaceEnv::Wsl { .. }) {
        let ours = env.keys().cloned().collect::<Vec<_>>().join(":");
        let existing = std::env::var("WSLENV").unwrap_or_default();
        let merged = if existing.is_empty() {
            ours
        } else {
            format!("{existing}:{ours}")
        };
        cmd.env("WSLENV", merged);
    }
}

/// Kill the process group led by `child` on Unix. The one-shot command is
/// spawned with `process_group(0)` so the leader's pid == the group id;
/// signaling the negated pid reaps the shell AND every descendant.
#[cfg(unix)]
fn kill_child_tree(child: &std::process::Child) {
    let pid = child.id() as libc::pid_t;
    // SAFETY: negated pid targets the process group the child leads.
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
    }
}

#[allow(clippy::too_many_arguments)]
fn run_blocking_cancellable(
    command: String,
    cwd: Option<String>,
    workspace: WorkspaceEnv,
    dur: Duration,
    cancel: Option<&std::sync::atomic::AtomicBool>,
    sandbox: Option<(&str, bool)>,
    vault_env: Option<HashMap<String, String>>,
) -> Result<CommandOutput, String> {
    let mut cmd = match sandbox.filter(|(r, _)| !r.is_empty()) {
        Some((root, read_only)) => {
            // Active sandbox (readOnly or workspaceOnly): OS-confine the whole
            // agent shell (Layer 2). FAIL CLOSED (2026-12-17 review fix):
            // try_wrap returns Err when the platform runner is missing, and
            // that error aborts the command. The old `Ok(None)` fall-through
            // ran the raw command unconfined whenever bwrap/sandbox-exec/the
            // kai-sandbox distro was absent — the hole that let a
            // tokenizer-blind write shape (`node -e`, encoded commands)
            // escape a readOnly project.
            // The WSL arm needs a watchdog: killing wsl.exe does not kill
            // the in-distro process, so an in-runner `timeout` reaps it.
            let spec = crate::modules::sandbox::exec::SandboxSpec {
                root: PathBuf::from(root),
                read_only,
            };
            let watchdog = Some(dur.as_secs().saturating_add(30));
            crate::modules::sandbox::exec::try_wrap(
                &command,
                &spec,
                &workspace,
                cwd.as_deref(),
                watchdog,
                None,
            )?
        }
        None => build_oneshot_command(&command, &workspace, cwd.as_deref())?,
    };
    if let (WorkspaceEnv::Local, Some(dir)) = (&workspace, cwd) {
        cmd.current_dir(dir);
    }
    if let Some(env) = vault_env.as_ref() {
        if !env.is_empty() {
            apply_vault_env(&mut cmd, &workspace, env);
        }
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        log::warn!("shell_run_command spawn failed: {e}");
        e.to_string()
    })?;

    // Kill the whole tree on timeout/cancel, not just the wrapper shell.
    #[cfg(windows)]
    let job = crate::modules::shell::job::KillJob::assign(child.id()).ok();

    let mut stdout_pipe = child.stdout.take().ok_or("no stdout pipe")?;
    let mut stderr_pipe = child.stderr.take().ok_or("no stderr pipe")?;

    // Drain stdout/stderr on background threads so a full pipe buffer can't
    // deadlock the child. Each thread reports its result through a channel;
    // the bounded receive below is what guarantees this function ALWAYS
    // returns (see the join comment below).
    let (stdout_tx, stdout_rx) = mpsc::channel::<(Vec<u8>, bool)>();
    let (stderr_tx, stderr_rx) = mpsc::channel::<(Vec<u8>, bool)>();
    thread::spawn(move || {
        let _ = stdout_tx.send(drain(&mut stdout_pipe));
    });
    thread::spawn(move || {
        let _ = stderr_tx.send(drain(&mut stderr_pipe));
    });

    let started = Instant::now();
    let mut timed_out = false;
    let exit_code: Option<i32> = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code(),
            Ok(None) => {}
            Err(e) => return Err(e.to_string()),
        }
        if started.elapsed() >= dur {
            #[cfg(windows)]
            if let Some(ref j) = job {
                j.terminate();
            }
            #[cfg(unix)]
            kill_child_tree(&child);
            let _ = child.kill();
            let _ = child.wait();
            timed_out = true;
            break None;
        }
        if cancel.is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed)) {
            #[cfg(windows)]
            if let Some(ref j) = job {
                j.terminate();
            }
            #[cfg(unix)]
            kill_child_tree(&child);
            let _ = child.kill();
            let _ = child.wait();
            timed_out = true;
            break None;
        }
        thread::sleep(POLL_INTERVAL);
    };

    // BOUNDED RESULT COLLECTION (2026-11-08 "run stays yellow after
    // interrupting a hung command, then every command stalls" report):
    // the old code did `stdout_handle.join()` / `stderr_handle.join()`
    // directly. When a killed child leaves a straggler holding a pipe
    // write-end open (Job-Object assignment failure, breakaway escape,
    // a grandchild detached before the kill), the drain threads block
    // in read() FOREVER and join() hangs this command forever — the
    // shell_session_run never returned, which wedged the per-session
    // shell lock in the JS tool, so EVERY later bash_run on that session
    // queued behind it forever and the run never settled (stuck yellow).
    // A bounded receive with a grace deadline guarantees return: the
    // normal path is instantaneous (threads send on EOF); a straggler
    // costs us the already-collected output, never the whole session.
    let (stdout_bytes, stdout_truncated) =
        recv_drain_with_deadline(stdout_rx, DRAIN_GRACE_AFTER_KILL);
    let (stderr_bytes, stderr_truncated) =
        recv_drain_with_deadline(stderr_rx, DRAIN_GRACE_AFTER_KILL);

    // ECHO MASKING: a child that received vault values can leak them into
    // its own output (`env`, `set -x`, an echoed curl command line). Mask the
    // injected values BEFORE the result crosses the IPC boundary — the
    // webview and the model only ever see `<vault:VAR>`.
    let has_vault = vault_env
        .as_ref()
        .is_some_and(|m| !m.is_empty());
    let stdout = String::from_utf8_lossy(&stdout_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();
    let (stdout, stderr) = if has_vault {
        let env = vault_env.as_ref().expect("checked non-empty above");
        (
            mask_vault_values(&stdout, env),
            mask_vault_values(&stderr, env),
        )
    } else {
        (stdout, stderr)
    };

    Ok(CommandOutput {
        stdout,
        stderr,
        exit_code,
        timed_out,
        truncated: stdout_truncated || stderr_truncated,
    })
}

// ──────────────────────────────────────────────────────────────────────────
// Persistent agent shell state + background process state.
// ──────────────────────────────────────────────────────────────────────────

const MAX_SESSIONS: usize = 32;
const MAX_BG_PROCS: usize = 16;

pub struct ShellState {
    sessions: RwLock<HashMap<u32, Arc<ShellSession>>>,
    bg: RwLock<HashMap<u32, Arc<BackgroundProc>>>,
    next_session_id: AtomicU32,
    next_bg_id: AtomicU32,
}

impl Default for ShellState {
    fn default() -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
            bg: RwLock::new(HashMap::new()),
            next_session_id: AtomicU32::new(1),
            next_bg_id: AtomicU32::new(1),
        }
    }
}

impl ShellState {
    /// Live agent shell sessions + background processes (diagnostics —
    /// background processes should be reaped when their owner session ends).
    pub fn counts(&self) -> (usize, usize) {
        (
            rwlock_read(&self.sessions).len(),
            rwlock_read(&self.bg).len(),
        )
    }
}

impl Drop for ShellState {
    fn drop(&mut self) {
        // Kill all background processes on app exit to prevent orphans.
        // Sessions are one-shot subshells that exit when their child finishes,
        // but bg processes (dev servers, watchers) run indefinitely.
        if let Ok(map) = self.bg.read() {
            for proc in map.values() {
                proc.kill();
            }
        }
    }
}

#[tauri::command]
pub fn shell_session_open(
    state: tauri::State<ShellState>,
    cwd: Option<String>,
    workspace: Option<WorkspaceEnv>,
) -> Result<u32, String> {
    let workspace = WorkspaceEnv::from_option(workspace);
    let initial = match cwd.as_deref().filter(|s| !s.is_empty()) {
        Some(c) => {
            let p = resolve_path(c, &workspace);
            if !p.is_dir() {
                return Err(format!("cwd is not a directory: {c}"));
            }
            c.to_string()
        }
        None => {
            if let WorkspaceEnv::Wsl { distro } = &workspace {
                crate::modules::workspace::wsl_home(distro.clone())?
            } else {
                crate::modules::fs::to_canon(dirs::home_dir().unwrap_or_else(|| PathBuf::from("/")))
            }
        }
    };
    let session = Arc::new(ShellSession::new(initial, workspace));
    let mut map = rwlock_write(&state.sessions);
    if map.len() >= MAX_SESSIONS {
        return Err(format!(
            "too many shell sessions (limit {MAX_SESSIONS}); close unused sessions first"
        ));
    }
    const ID_ALLOC_BOUND: u32 = 128;
    let mut id = None;
    for _ in 0..ID_ALLOC_BOUND {
        let candidate = state.next_session_id.fetch_add(1, Ordering::Relaxed);
        if candidate != 0 && !map.contains_key(&candidate) {
            id = Some(candidate);
            break;
        }
    }
    let id = id.ok_or_else(|| {
        format!("failed to allocate shell session id after {ID_ALLOC_BOUND} attempts")
    })?;
    map.insert(id, session);
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn shell_session_run(
    app: AppHandle,
    vault: tauri::State<'_, VaultState>,
    state: tauri::State<'_, ShellState>,
    id: u32,
    command: String,
    cwd: Option<String>,
    timeout_secs: Option<u64>,
    workspace: Option<WorkspaceEnv>,
    sandbox_root: Option<String>,
    sandbox_read_only: Option<bool>,
    env: Option<HashMap<String, String>>,
) -> Result<SessionRunOutput, String> {
    let session = rwlock_read(&state.sessions)
        .get(&id)
        .cloned()
        .ok_or_else(|| "no shell session".to_string())?;
    let dur = Duration::from_secs(
        timeout_secs
            .unwrap_or(DEFAULT_TIMEOUT_SECS)
            .clamp(1, MAX_TIMEOUT_SECS),
    );
    // Vault refs resolve on the async runtime; the worker stays sync-only.
    let resolved_env = resolve_env_refs(&app, &vault, env)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let sandbox = sandbox_root.filter(|s| !s.is_empty());
    let read_only = sandbox_read_only.unwrap_or(false);
    thread::spawn(move || {
        let _ = tx.send(session.run(
            command,
            cwd,
            workspace,
            dur,
            sandbox.as_deref().map(|r| (r, read_only)),
            resolved_env,
        ));
    });
    // Await (not a blocking std recv): see shell_run_command for why a parked
    // tokio worker starves every other async command.
    rx.await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn shell_session_close(state: tauri::State<ShellState>, id: u32) -> Result<(), String> {
    // Mark cancellation while the session is still registered. Removing the
    // map entry first makes a paired cancel request a silent no-op.
    if let Some(session) = rwlock_read(&state.sessions).get(&id) {
        session.close();
    }
    rwlock_write(&state.sessions).remove(&id);
    Ok(())
}

/// Cancel a running command in a shell session. The poll loop checks this
/// flag every 50ms and kills the child process when set.
#[tauri::command]
pub fn shell_session_cancel(state: tauri::State<ShellState>, id: u32) -> Result<(), String> {
    let sessions = rwlock_read(&state.sessions);
    if let Some(session) = sessions.get(&id) {
        session
            .cancel
            .store(true, std::sync::atomic::Ordering::Release);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn shell_bg_spawn(
    app: AppHandle,
    vault: tauri::State<'_, VaultState>,
    state: tauri::State<'_, ShellState>,
    command: String,
    cwd: Option<String>,
    workspace: Option<WorkspaceEnv>,
    owner: Option<String>,
    project: Option<String>,
    label: Option<String>,
    sandbox_root: Option<String>,
    sandbox_read_only: Option<bool>,
    env: Option<HashMap<String, String>>,
) -> Result<u32, String> {
    // Vault refs resolve before the spawn; the injected values are applied
    // by background::spawn and its ring-buffer reads get masked per-log-fetch
    // (the buffer holds the RAW bytes; masking happens in shell_bg_logs).
    let resolved_env = resolve_env_refs(&app, &vault, env)?;
    // Hold the write lock across reap → spawn → cap-check → insert so
    // concurrent callers don't race on the count and waste spawned processes.
    let mut map = rwlock_write(&state.bg);
    map.retain(|_, p| !p.has_exited());
    if map.len() >= MAX_BG_PROCS {
        return Err(format!(
            "too many background processes (limit {MAX_BG_PROCS}); kill unused ones first"
        ));
    }
    // Drop the lock before spawning — spawn does I/O and we already know the
    // cap has room. If another caller slips in before we re-acquire, the cap
    // may be exceeded by one, which is acceptable (MAX_BG_PROCS is a soft
    // limit, not a hard sandbox).
    drop(map);
    let proc = background::spawn(
        command,
        cwd,
        WorkspaceEnv::from_option(workspace),
        owner,
        project,
        label,
        sandbox_root.filter(|s| !s.is_empty()),
        sandbox_read_only.unwrap_or(false),
        resolved_env,
    )?;
    let mut map = rwlock_write(&state.bg);
    const BG_ID_BOUND: u32 = 128;
    let mut id = None;
    for _ in 0..BG_ID_BOUND {
        let candidate = state.next_bg_id.fetch_add(1, Ordering::Relaxed);
        if candidate != 0 && !map.contains_key(&candidate) {
            id = Some(candidate);
            break;
        }
    }
    let id =
        id.ok_or_else(|| format!("failed to allocate bg process id after {BG_ID_BOUND} attempts"))?;
    map.insert(id, proc);
    Ok(id)
}

/// True when `proc` may be touched by a caller scoped to `project`. A proc
/// with no project (UI surfaces) is public; a project-scoped proc is private
/// to its own project (2026-11-22 report: an agent's bash_list saw every
/// project's dev servers and tried to reuse/kill the wrong one).
fn visible_to(proc_project: &Option<String>, caller: &Option<String>) -> bool {
    match (proc_project, caller) {
        (None, _) => true,
        (Some(_), None) => false,
        (Some(p), Some(c)) => p == c,
    }
}

#[tauri::command]
pub async fn shell_bg_logs(
    state: tauri::State<'_, ShellState>,
    handle: u32,
    since_offset: Option<u64>,
    wait_secs: Option<u64>,
    project: Option<String>,
) -> Result<BackgroundLogResponse, String> {
    let proc = rwlock_read(&state.bg)
        .get(&handle)
        .cloned()
        .ok_or_else(|| "no background handle".to_string())?;
    if !visible_to(&proc.project, &project) {
        return Err("background handle belongs to another project".to_string());
    }
    let since = since_offset.unwrap_or(0);
    if wait_secs.is_some_and(|s| s > 0) {
        return tauri::async_runtime::spawn_blocking(move || {
            let mut resp = proc.read_logs(since, wait_secs);
            mask_bg_logs(&proc, &mut resp);
            resp
        })
        .await
        .map_err(|e| e.to_string());
    }
    let mut resp = proc.read_logs(since, None);
    mask_bg_logs(&proc, &mut resp);
    Ok(resp)
}

/// Native non-shell sleep (seconds, capped at 300s) so agents can pause
/// without spawning OS-specific sleep commands (`Start-Sleep`, `sleep`,
/// `timeout /t`, `python -c "time.sleep(...)"`).
#[tauri::command]
pub async fn shell_sleep(seconds: f64) -> Result<u64, String> {
    if !seconds.is_finite() || seconds < 0.0 {
        return Err("seconds must be a non-negative number".to_string());
    }
    let clamped = seconds.clamp(0.1, 300.0);
    let dur = Duration::from_secs_f64(clamped);
    let started = Instant::now();
    tokio::time::sleep(dur).await;
    Ok(started.elapsed().as_millis() as u64)
}

/// Mask vault values in background-proc log reads. The ring buffer keeps RAW
/// bytes (masking at push time would need the values on the reader thread);
/// every log surface funnels through here, so this is the single choke point.
pub(crate) fn mask_bg_logs(
    proc: &BackgroundProc,
    resp: &mut BackgroundLogResponse,
) {
    if resp.bytes.is_empty() {
        return;
    }
    let env = rwlock_read(&proc.vault_env);
    if env.is_empty() {
        return;
    }
    resp.bytes = mask_vault_values(&resp.bytes, &env);
}

#[tauri::command]
pub fn shell_bg_kill(
    state: tauri::State<ShellState>,
    handle: u32,
    project: Option<String>,
) -> Result<(), String> {
    if let Some(proc) = rwlock_read(&state.bg).get(&handle).cloned() {
        if !visible_to(&proc.project, &project) {
            return Err("background handle belongs to another project".to_string());
        }
        proc.kill();
    }
    Ok(())
}

/// Reap (kill) all background processes owned by the given session ID.
/// Called when a chat session closes so parallel agents don't cross-contaminate.
#[tauri::command]
pub fn shell_bg_reap(state: tauri::State<ShellState>, owner: String) -> Result<u32, String> {
    let mut map = rwlock_write(&state.bg);
    let mut killed = 0u32;
    for proc in map.values() {
        if proc.owner.as_deref() == Some(&owner) {
            proc.kill();
            killed += 1;
        }
    }
    map.retain(|_, p| !p.has_exited());
    Ok(killed)
}

#[tauri::command]
pub fn shell_bg_list(
    state: tauri::State<ShellState>,
    project: Option<String>,
) -> Result<Vec<BackgroundProcInfo>, String> {
    let map = rwlock_read(&state.bg);
    let mut out: Vec<BackgroundProcInfo> = map
        .iter()
        .filter(|(_, p)| visible_to(&p.project, &project))
        .map(|(id, p)| p.info(*id))
        .collect();
    out.sort_by_key(|i| i.handle);
    Ok(out)
}

// ──────────────────────────────────────────────────────────────────────────
// One-shot PowerShell script execution (Windows)
//
// Commands run via `pwsh -File <script>` instead of `-EncodedCommand`:
// antivirus real-time command-line scanners (Malwarebytes et al.) flag
// `pwsh -EncodedCommand <base64>` as dropper behavior (Trojan.Dropper) and
// quarantine the host process. A plain script file under the app's own data
// dir is the same pattern the PTY bootstrap uses and is not flagged.
// ──────────────────────────────────────────────────────────────────────────

#[cfg(windows)]
static SHELL_CMD_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Script files older than this are swept (crash leftovers included).
#[cfg(windows)]
const SHELL_SCRIPT_TTL: Duration = Duration::from_secs(60 * 60);

/// Time-gate for the TTL sweep so we don't readdir on every command.
#[cfg(windows)]
static SHELL_SCRIPT_SWEEP_AT: AtomicU64 = AtomicU64::new(0);

/// Set the directory one-shot command scripts are written to. Called once
/// from app setup with the Tauri app-local-data dir.
#[cfg(windows)]
pub fn init_shell_cmd_dir(dir: PathBuf) {
    let _ = SHELL_CMD_DIR.set(dir);
}

#[cfg(windows)]
fn shell_cmd_dir() -> PathBuf {
    SHELL_CMD_DIR
        .get()
        .cloned()
        .unwrap_or_else(std::env::temp_dir)
        .join("shell-cmd")
}

/// Remove one-shot shell scripts older than the TTL. Public so app setup
/// can sweep crash leftovers at boot (Linux/macOS: no-op).
#[cfg(windows)]
pub fn sweep_stale_shell_scripts(dir: &Path) {
    let now = SystemTime::now();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("ps1") {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|m| m.modified()) else {
            continue;
        };
        if now.duration_since(modified).unwrap_or(Duration::ZERO) > SHELL_SCRIPT_TTL {
            let _ = std::fs::remove_file(&p);
        }
    }
}

/// Validate the EXACT command that appeared on the approval card. Silent
/// rewriting is unsafe: backslashes inside single-quoted strings are literal.
#[cfg(windows)]
fn validate_powershell_script(shell: &Path, command: &str) -> Result<(), String> {
    let dir = shell_cmd_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let script = write_shell_script(&dir, command)?;
    let validation = format!(
        "$e = $null\n[void][System.Management.Automation.Language.Parser]::ParseFile('{}', [ref]$null, [ref]$e)\nif ($e.Count -gt 0) {{ $f = $e[0]; Write-Error (\"$($f.Message)|$($f.Extent.StartLineNumber)|$($f.Extent.StartColumnNumber)\"); exit 1 }}\nexit 0\n",
        script.to_string_lossy().replace('\'', "''")
    );
    let mut probe = std::process::Command::new(shell);
    probe
        .arg("-NoProfile")
        .arg("-NonInteractive")
        .arg("-ExecutionPolicy")
        .arg("Bypass")
        .arg("-Command")
        .arg(validation);
    // CREATE_NO_WINDOW — this probe runs before EVERY oneshot command; a
    // visible pwsh console here flashes on each agent Run. KAI is a
    // GUI-subsystem app, so Windows would otherwise allocate a fresh
    // console window per spawn.
    {
        use std::os::windows::process::CommandExt;
        probe.creation_flags(0x08000000);
    }
    let output = probe
        .output()
        .map_err(|e| format!("PowerShell parser validation failed to start: {e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let diagnostic = stderr
        .lines()
        .map(str::trim)
        .find(|line| line.matches('|').count() >= 2)
        .unwrap_or_else(|| stderr.trim());
    let mut parts = diagnostic.split('|');
    let message = parts.next().unwrap_or("PowerShell parse error");
    let line = parts.next().unwrap_or("?");
    let column = parts.next().unwrap_or("?");
    Err(format!(
        "PowerShell parse error at line {line}, column {column}: {message}. The command was NOT run or rewritten. Use single-quoted strings for literal text (a literal single quote is two single quotes); for JSON or many embedded quotes use a single-quoted here-string (the opening @' ends its line, the closing '@ starts at the very beginning of its own line) or write_file the payload; inside double-quoted strings escape a quote with a backtick immediately before it (`\") — never a backslash, which is bash syntax."
    ))
}

/// Write `command` to a unique one-shot script file (UTF-8 with BOM —
/// Windows PowerShell 5.1 reads BOM-less scripts as ANSI and would mangle
/// non-ASCII content).
#[cfg(windows)]
fn write_shell_script(dir: &Path, command: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| {
        e.to_string()
    })?;
    static CTR: AtomicU64 = AtomicU64::new(0);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let c = CTR.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!("{ts:x}-{}-{c}.ps1", std::process::id()));
    let mut bytes: Vec<u8> = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(command.as_bytes());
    std::fs::write(&path, bytes).map_err(|e| {
        log::warn!("shell script write failed ({}): {e}", path.display());
        e.to_string()
    })?;
    Ok(path)
}

pub(crate) fn build_oneshot_command(
    command: &str,
    #[cfg_attr(not(windows), allow(unused_variables))] workspace: &WorkspaceEnv,
    #[cfg_attr(not(windows), allow(unused_variables))] cwd: Option<&str>,
) -> Result<Command, String> {
    #[cfg(windows)]
    if let WorkspaceEnv::Wsl { distro } = workspace {
        validate_wsl_distro_name(distro)?;
        let mut cmd = Command::new("wsl.exe");
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        cmd.arg("-d").arg(distro);
        if let Some(cwd) = cwd.filter(|s| !s.is_empty()) {
            cmd.arg("--cd").arg(cwd);
        }
        cmd.arg("--exec").arg("sh").arg("-lc").arg(command);
        return Ok(cmd);
    }
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
        let mut cmd = Command::new(shell);
        // New process group so kill_child_tree can reap descendants.
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        cmd.arg("-lc").arg(command);
        Ok(cmd)
    }
    #[cfg(windows)]
    {
        let shell = crate::modules::pty::shell_init::windows_shell_path();
        let mut cmd = Command::new(&shell);
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
            // AUTO-RESTART / INSTALLER-LAUNCH FIX (2026-11-17 v3.1.4 report):
            // the updater's auto-restart parents KAI to the NSIS installer,
            // which hands the child a MACHINE-ONLY PATH — every user-PATH
            // entry stripped. One-shot commands (agent shell runs, sessions,
            // background processes) inherit it and node/pnpm/uvx vanish
            // until KAI is manually restarted. Give every one-shot the
            // registry-merged PATH (shared helper in modules/startup_env.rs);
            // no-op on a healthy launch.
            let merged = crate::modules::startup_env::merged_windows_path();
            cmd.env("PATH", merged);
        }
        let is_cmd = shell
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case("cmd.exe"))
            .unwrap_or(false);
        if is_cmd {
            cmd.arg("/C").arg(command);
        } else {
            // Run via a script file — NOT `-EncodedCommand` (see the module
            // note above: AV command-line scanners flag it as a dropper).
            // A file also sidesteps PowerShell's argv parsing, so special
            // characters (& | < > \" $ @() etc.) survive verbatim.
            let dir = shell_cmd_dir();
            let now_secs = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let last = SHELL_SCRIPT_SWEEP_AT.load(Ordering::Relaxed);
            if now_secs.saturating_sub(last) >= 60
                && SHELL_SCRIPT_SWEEP_AT
                    .compare_exchange(last, now_secs, Ordering::Relaxed, Ordering::Relaxed)
                    .is_ok()
            {
                sweep_stale_shell_scripts(&dir);
            }
            validate_powershell_script(&shell, command)?;
            let script = write_shell_script(&dir, command)?;
            cmd.arg("-NoProfile")
                .arg("-ExecutionPolicy")
                .arg("Bypass")
                .arg("-File")
                .arg(&script);
        }
        Ok(cmd)
    }
}

fn drain<R: Read>(reader: &mut R) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    let mut truncated = false;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() >= MAX_OUTPUT_BYTES {
                    truncated = true;
                    continue;
                }
                let take = (MAX_OUTPUT_BYTES - out.len()).min(n);
                out.extend_from_slice(&buf[..take]);
                if take < n {
                    truncated = true;
                }
            }
            Err(_) => break,
        }
    }
    (out, truncated)
}

#[cfg(all(test, windows))]
mod tests {
    #[test]
    fn parser_validation_preserves_single_quoted_backslashes() {
        let shell = crate::modules::pty::shell_init::windows_shell_path();
        super::validate_powershell_script(&shell, "Write-Output 'a\\b'")
            .expect("valid single-quoted literal must not be rewritten or rejected");
    }

    #[test]
    fn parser_validation_reports_line_and_column() {
        let shell = crate::modules::pty::shell_init::windows_shell_path();
        let error = super::validate_powershell_script(&shell, "Write-Output \"unterminated")
            .expect_err("unterminated string must fail validation");
        assert!(error.contains("line"), "{error}");
        assert!(error.contains("column"), "{error}");
        assert!(error.contains("NOT run or rewritten"), "{error}");
    }

}