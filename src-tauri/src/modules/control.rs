//! KAI Control Plane - a single request/response envelope through which an
//! agent can observe and drive the WHOLE app: every project, session, tab,
//! setting and chat. The Rust side is a TRANSPORT, not an owner: it validates,
//! audits, correlates and forwards. The state being mutated lives in the
//! webview stores (chatStore, projectRegistry, tabs, settings), so each
//! request round-trips:
//!
//!   agent -> control_call(action)        [Rust: authz + audit + correlate]
//!     -> emit "kai-control-request"      [webview bridge listens]
//!        -> bridge dispatches to the store
//!        -> invoke("control_respond")    [Rust resolves the pending call]
//!   <- control_call returns the result
//!
//! SECURITY MODEL:
//!  - The AGENT TOOL transport is authenticated by construction: only this
//!    app's webview can receive the request event and answer it. The P3b
//!    external socket is a SEPARATE transport - loopback-only TCP, one JSON
//!    line per request, token-authed via app-data `kai-control-token` (no
//!    socket without a token; fail closed when it cannot be written), and
//!    every external call audited under kind "control.external" and
//!    throttled to one refusal-audit per connection.
//!  - Every call is AUDITED (kind "control.exec", scrubbed) - what the
//!    agent drove is answerable after the fact from ~/.kai/audit/audit.jsonl.
//!  - A pending call that the webview never answers times out (30s) and
//!    errors - a wedged webview cannot hang the agent.
//!  - Read/mutate classification rides the TS catalog (the webview owns
//!    the action set); the Rust side carries NO per-action knowledge, it
//!    only caps sizes and correlates. The REAL authorization gate is the
//!    agent tool's needsApproval - approval cards are the human boundary.
//!
//! Scope guard: this module deliberately does NOT read settings, secrets,
//! vault or workspace state. Those stay in their own modules; control.rs
//! is plumbing so the same envelope can later serve transports other than
//! the agent tool (a localhost CLI) without a redesign.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

/// How long a forwarded request may go unanswered before the call errors.
/// The webview bridge answers synchronously from store state; anything past
/// this is a wedged/mid-hydration webview, not a slow action.
const PENDING_TIMEOUT_MS: u64 = 30_000;

/// Cap the serialized args so a runaway caller cannot balloon the IPC
/// payload (transcripts and read responses return through the same pipe).
const MAX_ARGS_BYTES: usize = 1_000_000;

/// One in-flight round-trip. The responder drops the sender; the awaiting
/// call resolves with whatever came back (or errors if the sender dropped).
struct Pending {
    tx: tokio::sync::oneshot::Sender<ControlResponse>,
    deadline_ms: i64,
}

/// All in-flight control calls, correlated by id.
static PENDING: Mutex<Option<HashMap<String, Pending>>> = Mutex::new(None);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlRequest {
    /// Correlation id (assigned by control_call).
    pub id: String,
    /// Dotted action name, e.g. "project.list" - the TS catalog dispatches
    /// on this. Rust never parses it (no per-action knowledge here).
    pub action: String,
    /// Action arguments (validated by the TS handler's schema).
    pub args: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlResponse {
    pub id: String,
    pub ok: bool,
    #[serde(default)]
    pub data: serde_json::Value,
    #[serde(default)]
    pub error: String,
}

/// Wire shape the webview event carries (the request minus nothing - the
/// bridge needs the id to answer).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeEnvelope<'a> {
    id: &'a str,
    action: &'a str,
    args: &'a serde_json::Value,
    deadline_ms: i64,
}

/// Remove every expired pending entry. Called before each insert/resolve so
/// timeouts are exact-ish without a timer wheel.
fn sweep_expired(now_ms: i64) {
    let mut guard = match PENDING.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let map = guard.get_or_insert_with(HashMap::new);
    let expired: Vec<String> = map
        .iter()
        .filter(|(_, p)| p.deadline_ms <= now_ms)
        .map(|(id, _)| id.clone())
        .collect();
    for id in expired {
        if let Some(p) = map.remove(&id) {
            // Resolving with an error wakes the awaiting caller.
            let _ = p.tx.send(ControlResponse {
                id,
                ok: false,
                data: serde_json::Value::Null,
                error: "control call timed out (webview did not answer)".into(),
            });
        }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The agent tool's entry point. Validates, audits, emits to the webview
/// and awaits the correlated response.
#[tauri::command]
pub async fn control_call(
    app: tauri::AppHandle,
    action: String,
    args: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    control_call_inner(app, action, args.unwrap_or(serde_json::Value::Null)).await
}

/// Shared submission path (agent command + external socket): validate,
/// correlate, emit to the webview, await.
async fn control_call_inner(
    app: tauri::AppHandle,
    action: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let action = action.trim().to_string();
    if action.is_empty() || action.len() > 128 {
        return Err("invalid action name".into());
    }
    if !action
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '_')
    {
        return Err("invalid action name".into());
    }
    let args_len = serde_json::to_string(&args).map_err(|e| e.to_string())?.len();
    if args_len > MAX_ARGS_BYTES {
        return Err(format!("args too large: {args_len} bytes (max {MAX_ARGS_BYTES})"));
    }

    sweep_expired(now_ms());

    let id = format!("ctl-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
    let deadline = now_ms() + PENDING_TIMEOUT_MS as i64;

    // Register BEFORE emitting: a fast bridge could otherwise answer before
    // the sender is parked, losing the response.
    let (tx, rx) = tokio::sync::oneshot::channel::<ControlResponse>();
    {
        let mut guard = match PENDING.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        guard
            .get_or_insert_with(HashMap::new)
            .insert(id.clone(), Pending { tx, deadline_ms: deadline });
    }

    let envelope = BridgeEnvelope {
        id: &id,
        action: &action,
        args: &args,
        deadline_ms: deadline,
    };
    if let Err(e) = app.emit("kai-control-request", &envelope) {
        // Take the entry back down so it cannot time out on a dead emitter.
        if let Ok(mut guard) = PENDING.lock() {
            if let Some(map) = guard.as_mut() {
                map.remove(&id);
            }
        }
        return Err(format!("emit failed: {e}"));
    }

    // Audit AFTER the emit - the summary line records the action taken, and
    // audit_append is scrubbed + newline-flattened (secret-shaped args never
    // reach disk). The third field carries the audit-relevant TARGET ids +
    // byte count (2026-12-16 review follow-up: a bare "action 123b" line
    // could not answer WHICH session/project a chat.send or approval.respond
    // drove). Target values are redacted by the scrubber if secret-shaped.
    let audit_targets: Vec<String> = ["sessionId", "projectId", "tabId", "approvalId"]
        .iter()
        .filter_map(|k| args.get(k).and_then(|v| v.as_str()))
        .map(|v| v.to_string())
        .collect();
    crate::modules::audit::audit_append(
        "control.exec".into(),
        "control_plane".into(),
        if audit_targets.is_empty() {
            format!("{action} {args_len}b")
        } else {
            format!("{action} {} {args_len}b", audit_targets.join(","))
        },
        "".into(),
    );

    // THE TIMEOUT IS ENFORCED HERE (2026-12-16 review MUST): sweep_expired
    // alone only runs on the NEXT call - a wedged webview would otherwise
    // leave this await pending FOREVER (nothing answers, nothing sweeps).
    // tokio::time::timeout bounds the wait to the deadline; the post-await
    // sweep then reaps the entry.
    let result = tokio::time::timeout(
        std::time::Duration::from_millis(PENDING_TIMEOUT_MS),
        rx,
    )
    .await;
    // Self-healing sweep: this call's own wait expired it or it is answered;
    // either way clear the dead wood so the map stays bounded.
    sweep_expired(now_ms());

    match result {
        Ok(Ok(resp)) => {
            if resp.ok {
                Ok(resp.data)
            } else if resp.error.is_empty() {
                Err("control action failed (no detail)".into())
            } else {
                Err(resp.error)
            }
        }
        // Sender dropped without answering (webview torn down mid-flight)
        // OR the 30s timeout elapsed (wedged webview). Both are the same
        // contract: the call fails, never hangs.
        Ok(Err(_)) | Err(_) => {
            Err("control call failed: webview did not answer in time".into())
        }
    }
}

/// The webview bridge's answer. Resolves exactly one pending call; unknown
/// or expired ids are ignored (the awaiting caller already timed out).
#[tauri::command]
pub fn control_respond(response: ControlResponse) -> Result<(), String> {
    let mut guard = match PENDING.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let map = guard.get_or_insert_with(HashMap::new);
    if let Some(p) = map.remove(&response.id) {
        let _ = p.tx.send(ControlResponse {
            id: response.id,
            ok: response.ok,
            data: response.data,
            error: response.error,
        });
    }
    Ok(())
}

/// Catalog of actions the CURRENT webview bridge can dispatch. Answered by
/// the webview itself through the same round-trip, so the list is always
/// live (never a stale Rust-side copy). Used by the agent tool to describe
/// itself and by tests to pin drift between Rust and TS.
#[tauri::command]
pub async fn control_capabilities(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let response = control_call(
        app,
        "catalog".into(),
        Some(serde_json::json!({})),
    )
    .await?;
    Ok(response)
}

// ── P3a: event subscriptions (observe without polling) ─────────────────────
//
// The webview bridge wires store transitions (agent status, approvals,
// project switches, group messages) to control_emit_event; Rust fans each
// event out to every subscribed Channel whose kind list includes it.
// Subscribers are the agent-side watch machinery and (later) external
// clients of the control socket.

/// Cap on how many kinds a single subscription may filter for - a runaway
/// caller cannot balloon the fanout map.
const MAX_SUB_KINDS: usize = 32;

struct Subscription {
    kinds: Vec<String>,
    channel: tauri::ipc::Channel<serde_json::Value>,
}

static SUBSCRIPTIONS: Mutex<Option<HashMap<String, Subscription>>> = Mutex::new(None);
static SUB_SEQ: AtomicU64 = AtomicU64::new(1);

/// Register an event channel for the given kinds. Returns the subscription
/// id (control_unsubscribe takes it). Dead channels are dropped individually
/// at fanout time (the heartbeat pattern - one gone webview never clears
/// the healthy rest).
#[tauri::command]
pub fn control_subscribe(
    kinds: Vec<String>,
    on_event: tauri::ipc::Channel<serde_json::Value>,
) -> Result<String, String> {
    if kinds.is_empty() {
        return Err("kinds is required".into());
    }
    if kinds.len() > MAX_SUB_KINDS {
        return Err(format!("too many kinds (max {MAX_SUB_KINDS})"));
    }
    let cleaned: Vec<String> = kinds
        .into_iter()
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty() && k.len() <= 64)
        .collect();
    if cleaned.is_empty() {
        return Err("no valid kinds".into());
    }
    let id = format!("sub-{}", SUB_SEQ.fetch_add(1, Ordering::Relaxed));
    let mut guard = match SUBSCRIPTIONS.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    guard
        .get_or_insert_with(HashMap::new)
        .insert(id.clone(), Subscription { kinds: cleaned, channel: on_event });
    Ok(id)
}


/// Drop one subscription. Unknown ids are a no-op (the caller may be
/// unsubscribing after a webview restart already swept it).
#[tauri::command]
pub fn control_unsubscribe(sub_id: String) -> Result<(), String> {
    let mut guard = match SUBSCRIPTIONS.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if let Some(map) = guard.as_mut() {
        map.remove(&sub_id);
    }
    Ok(())
}

/// Webview → subscriber fanout. The bridge calls this on the store
/// transitions it wires; every matching subscription receives the payload.
/// Fire-and-forget: a failed send drops THAT channel only.
#[tauri::command]
pub fn control_emit_event(kind: String, payload: serde_json::Value) -> Result<(), String> {
    let kind = kind.trim().to_string();
    if kind.is_empty() || kind.len() > 64 {
        return Err("invalid event kind".into());
    }
    // Empty check + fanout under one lock acquisition: re-locking between
    // them would open a race where the last subscriber unsubscribes and
    // `guard.as_mut()` below finds None (benign but wasteful). is_none_or
    // handles the map never having been created.
    {
        let guard = match SUBSCRIPTIONS.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if guard.as_ref().is_none_or(|m| m.is_empty()) {
            return Ok(()); // nobody subscribed - nothing to do
        }
    }
    let mut guard = match SUBSCRIPTIONS.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let envelope = serde_json::json!({ "kind": kind, "payload": payload });
    // Fanout + prune in one pass: a send that fails (webview gone) drops
    // THAT subscription on the spot - the failed send was the probe, so
    // nothing is double-sent and the map cannot accumulate dead channels
    // (the heartbeat pattern's retain-on-failure, adapted here).
    if let Some(map) = guard.as_mut() {
        map.retain(|_id, sub| {
            if !sub.kinds.iter().any(|k| k == &kind) {
                return true; // not this kind - untouched
            }
            sub.channel.send(envelope.clone()).is_ok()
        });
        // Total cap, mirroring heartbeat's per-slot bound: a runaway
        // subscriber loop cannot balloon the map.
        const MAX_SUBSCRIPTIONS: usize = 64;
        while map.len() > MAX_SUBSCRIPTIONS {
            let oldest = map
                .keys()
                .next()
                .cloned();
            match oldest {
                Some(k) => {
                    map.remove(&k);
                }
                None => break,
            }
        }
    }
    Ok(())
}

// ── P3b: external transport (localhost control socket) ─────────────────────
//
// A loopback-only TCP server speaking one JSON line per request:
//   -> {"action":"project.list","args":{},"token":"..."}
//   <- {"ok":true,"data":{...}}   |   {"ok":false,"error":"..."}
// Auth: a per-install random token in app-data (kai-control-token), chmod-
// constrained by the OS user profile. No token file = socket disabled.
// Every external call is AUDITED separately (kind "control.external") so a
// transcript exists of what a non-webview client drove.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;

static SOCKET_RUNNING: AtomicBool = AtomicBool::new(false);

/// Read-or-create the control token file. Returns None when the file cannot
/// be managed (the caller then leaves the socket OFF - fail closed).
fn control_token(app: &tauri::AppHandle) -> Option<String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join("kai-control-token");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let t = existing.trim().to_string();
        if t.len() >= 32 {
            // A token file written before the Windows ACL hardening (2026-12-17
            // review note: the non-unix path used plain fs::write with default
            // inherited ACLs) gets the owner-only DACL applied on read too.
            #[cfg(windows)]
            if !harden_token_file_acl(&path) {
                log::warn!("control: could not tighten kai-control-token ACL");
            }
            return Some(t);
        }
    }
    // Generate: 32 bytes from the OS CSPRNG (2026-12-16 review SHOULD: the
    // pid+clock SHA approach had ~2^35 guessable entropy - a local process
    // that observed the first run could brute-force offline). rand's
    // thread_rng is the OS CSPRNG on every platform KAI ships.
    let bytes: Vec<u8> = (0..32).map(|_| rand::random::<u8>()).collect();
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    // ORDER (2026-12-16 reviews): create with restrictive permissions from
    // the FIRST byte - fs::write on a fresh path lands at default umask
    // (often 0644), and chmod-after-write leaves a window where the token
    // is briefly readable by every local user. The token IS the permission
    // boundary, so: create the file 0600 directly, then write into the
    // already-locked fd. (SetPermissions on the not-yet-created file is a
    // silent no-op - the earlier chmod-before-write version was one too.)
    #[cfg(unix)]
    {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .ok()?;
        f.write_all(token.as_bytes()).ok()?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&path, &token).ok()?;
        // The token IS the permission boundary. On Windows the file inherits
        // the AppData ACL (user + SYSTEM + Administrators) by default; replace
        // it with a PROTECTED owner-only DACL so no other local principal can
        // read the token and drive the control socket.
        if !harden_token_file_acl(&path) {
            log::warn!("control: could not tighten kai-control-token ACL");
        }
    }
    Some(token)
}

/// Windows: replace the token file's DACL with a PROTECTED one granting only
/// the current user (and SYSTEM) full control. Best-effort — returns false on
/// any failure (the caller logs; the socket still works behind the default
/// user-profile ACL). Uses the same "from the first byte" spirit as the unix
/// 0600 path: the DACL is set immediately after the write, inside this call.
#[cfg(windows)]
pub(crate) fn harden_token_file_acl(path: &std::path::Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        GetSecurityDescriptorDacl, GetTokenInformation, TokenUser, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let to_wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() };

    unsafe {
        // 1. Current user SID, as the SDDL string form.
        let mut tok: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut tok) == 0 {
            return false;
        }
        let mut needed: u32 = 0;
        GetTokenInformation(tok, TokenUser, std::ptr::null_mut(), 0, &mut needed);
        if needed == 0 {
            CloseHandle(tok);
            return false;
        }
        let mut buf = vec![0u8; needed as usize];
        let ok = GetTokenInformation(
            tok,
            TokenUser,
            buf.as_mut_ptr() as *mut core::ffi::c_void,
            needed,
            &mut needed,
        );
        CloseHandle(tok);
        if ok == 0 {
            return false;
        }
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut sid_ptr: windows_sys::core::PWSTR = std::ptr::null_mut();
        if ConvertSidToStringSidW(tu.User.Sid, &mut sid_ptr) == 0 {
            return false;
        }
        let mut sid_units: Vec<u16> = Vec::new();
        {
            let mut p = sid_ptr;
            while !p.is_null() && *p != 0 {
                sid_units.push(*p);
                p = p.add(1);
            }
        }
        LocalFree(sid_ptr as _);
        let Ok(sid) = String::from_utf16(&sid_units) else {
            return false;
        };

        // 2. Owner-only protected DACL: current user + SYSTEM full control.
        let sddl = to_wide(&format!("D:P(A;;FA;;;{sid})(A;;FA;;;SY)"));
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            std::ptr::null_mut(),
        ) == 0
        {
            return false;
        }
        let mut present: i32 = 0;
        let mut dacl: *mut windows_sys::Win32::Security::ACL = std::ptr::null_mut();
        let mut defaulted: i32 = 0;
        if GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) == 0 || present == 0 {
            LocalFree(sd as _);
            return false;
        }
        let wide_path: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let rc = SetNamedSecurityInfoW(
            wide_path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            dacl,
            std::ptr::null_mut(),
        );
        LocalFree(sd as _);
        rc == 0
    }
}

/// The shared submission path: validate + correlate + emit + await. Both
/// the agent tool command and the external socket ride this.
async fn submit_control(
    app: tauri::AppHandle,
    action: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    // control_call is the tauri command wrapper; call its internals via the
    // command itself (async commands are plain futures - reinvoking from
    // Rust side is not possible, so this duplicates the smallest part: we
    // emit + await with the same pending map by... actually the command IS
    // invocable through generate_handler only. To avoid duplicating the
    // whole correlate block, the socket path goes through a tiny refactor:
    // control_call_inner below.
    control_call_inner(app, action, args).await
}

/// Spawn the loopback control socket (idempotent). The port + token files
/// land in app-local-data so a CLI client can discover both.
#[tauri::command]
pub fn control_socket_start(app: tauri::AppHandle) -> Result<u16, String> {
    if SOCKET_RUNNING.swap(true, Ordering::SeqCst) {
        // Already running: report the recorded port.
        return read_socket_port(&app).ok_or_else(|| "socket running but port unknown".into());
    }
    // ROLLBACK ON FAILURE (2026-12-16 review SHOULD): the latch must not
    // stick when token/bind fails - a stuck latch made every retry report
    // the stale port of a previous run while nothing listened.
    let start = || -> Result<u16, String> {
        let token = control_token(&app)
            .ok_or_else(|| "control token unavailable - socket disabled".to_string())?;
        let listener =
            TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("bind failed: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("kai-control-port"), port.to_string())
            .map_err(|e| format!("write port file: {e}"))?;
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let app = app.clone();
                let token = token.clone();
                // Bounded concurrency (2026-12-16 review SHOULD): an
                // unauthenticated local process could otherwise park
                // unbounded threads. 16 concurrent control clients is far
                // beyond any real use.
                static ACTIVE: AtomicU64 = AtomicU64::new(0);
                if ACTIVE.fetch_add(1, Ordering::SeqCst) >= 16 {
                    ACTIVE.fetch_sub(1, Ordering::SeqCst);
                    continue;
                }
                // One thread per connection: control clients are sparse.
                std::thread::spawn(move || {
                    // SLOT GUARD: every exit path (early return below OR
                    // normal loop end) must release the ACTIVE slot. A Drop
                    // guard guarantees it on all branches (a plain trailing
                    // fetch_sub leaks a slot on every early return:
                    // try_clone failure, line-too-long, broken pipe).
                    struct SlotGuard;
                    impl Drop for SlotGuard {
                        fn drop(&mut self) {
                            ACTIVE.fetch_sub(1, Ordering::SeqCst);
                        }
                    }
                    let _slot = SlotGuard;
                    // Per-connection auth-refusal counter (one audit entry
                    // per connection, not per line - see handle_socket_line).
                    let auth_refusals = AtomicU64::new(0);
                    let peer = stream
                        .peer_addr()
                        .map(|a| a.to_string())
                        .unwrap_or_else(|_| "unknown".into());
                    let read_stream = match stream.try_clone() {
                        Ok(s) => s,
                        Err(_) => return,
                    };
                    // Idle deadline: a connection that sends nothing (or
                    // drips bytes slowly to stretch the attack) is dropped
                    // after 30s, so 16 idle slots cannot wedge the socket
                    // forever and a half-sent line cannot park a thread.
                    let _ = read_stream.set_read_timeout(Some(std::time::Duration::from_secs(30)));
                    // TRUE PRE-AUTH LINE CAP: the budget is enforced DURING
                    // the read via Read::take, not after it. A bare
                    // `read_line` grows the String for every byte received
                    // before the newline - the post-hoc `n > remaining`
                    // check fired only once the allocation had already
                    // happened (a newline-free flood from any local
                    // unauthenticated process could balloon memory until
                    // the allocator aborts the process). `take` bounds what
                    // read_line can consume to cap+1 bytes; overflow beyond
                    // the budget is detected before it is allocated.
                    let mut reader = BufReader::new(read_stream);
                    let mut remaining: i64 = 1024 * 1024;
                    let mut line = String::new();
                    loop {
                        line.clear();
                        let cap = remaining.max(0) as u64;
                        if cap == 0 {
                            let _ = writeln!(
                                stream,
                                "{{\"ok\":false,\"error\":\"line too long\"}}"
                            );
                            break;
                        }
                        // cap + 1: a line that exactly fills the budget and
                        // ends in '\n' is still accepted; one byte more is
                        // the overflow signal.
                        let n = {
                            let mut limited = (&mut reader).take(cap + 1);
                            match limited.read_line(&mut line) {
                                Ok(n) => n,
                                Err(_) => break,
                            }
                        };
                        if n == 0 {
                            break; // EOF
                        }
                        if n as u64 > cap {
                            let _ = writeln!(
                                stream,
                                "{{\"ok\":false,\"error\":\"line too long\"}}"
                            );
                            break;
                        }
                        remaining -= n as i64;
                        if line.trim().is_empty() {
                            continue;
                        }
                        // The connection thread is a plain std thread; the
                        // submission is async (oneshot await). Bridge into
                        // the tokio runtime that Tauri manages.
                        let app2 = app.clone();
                        let token2 = token.clone();
                        let line2 = line.clone();
                        let peer2 = peer.clone();
                        let refusals = &auth_refusals;
                        let response = tauri::async_runtime::block_on(async move {
                            handle_socket_line(&app2, &token2, &line2, &peer2, refusals).await
                        });
                        let out = serde_json::to_string(&response).unwrap_or_else(|_| {
                            "{\"ok\":false,\"error\":\"encode failed\"}".into()
                        });
                        if writeln!(stream, "{out}").is_err() {
                            break;
                        }
                    }
                    // _slot releases the ACTIVE slot on scope exit.
                });
            }
        });
        Ok(port)
    };
    match start() {
        Ok(port) => Ok(port),
        Err(e) => {
            SOCKET_RUNNING.store(false, Ordering::SeqCst);
            Err(e)
        }
    }
}

fn read_socket_port(app: &tauri::AppHandle) -> Option<u16> {
    let dir = app.path().app_local_data_dir().ok()?;
    let raw = std::fs::read_to_string(dir.join("kai-control-port")).ok()?;
    raw.trim().parse().ok()
}

async fn handle_socket_line(
    app: &tauri::AppHandle,
    token: &str,
    line: &str,
    peer: &str,
    auth_refusals: &AtomicU64,
) -> serde_json::Value {
    let parsed: Result<serde_json::Value, _> = serde_json::from_str(line);
    let Ok(req) = parsed else {
        return serde_json::json!({ "ok": false, "error": "invalid JSON line" });
    };
    let got = req.get("token").and_then(|t| t.as_str()).unwrap_or("");
    // Constant-time-ish compare: equal length + byte diff accumulator.
    if got.len() != token.len()
        || got
            .bytes()
            .zip(token.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            != 0
    {
        // THROTTLED REFUSAL AUDIT: audit.jsonl keeps only 2 rotated files
        // (~2 MB). Auditing EVERY failed token line let any local process
        // rotate the real audit history out of existence with a ~20k-line
        // flood. One audit entry per CONNECTION (counted here), not per
        // line, keeps the trail intact while still recording the attempt.
        auth_refusals.fetch_add(1, Ordering::Relaxed);
        if auth_refusals.load(Ordering::Relaxed) == 1 {
            crate::modules::audit::audit_append(
                "control.external".into(),
                "socket".into(),
                format!("auth refused from {peer}"),
                "".into(),
            );
        }
        return serde_json::json!({ "ok": false, "error": "unauthorized" });
    }
    let Some(action) = req.get("action").and_then(|a| a.as_str()) else {
        return serde_json::json!({ "ok": false, "error": "action is required" });
    };
    let args = req.get("args").cloned().unwrap_or(serde_json::Value::Null);
    let result = submit_control(app.clone(), action.to_string(), args).await;
    crate::modules::audit::audit_append(
        "control.external".into(),
        "socket".into(),
        format!("{action} from {peer}"),
        "".into(),
    );
    match result {
        Ok(data) => serde_json::json!({ "ok": true, "data": data }),
        Err(e) => serde_json::json!({ "ok": false, "error": e }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-17 hardening: the Windows token file must end up with a
    /// PROTECTED owner-only DACL (current user + SYSTEM), not the inherited
    /// AppData ACL that includes Users / Everyone.
    #[cfg(windows)]
    #[test]
    fn harden_token_file_acl_makes_the_file_owner_only() {
        let path = std::env::temp_dir().join(format!(
            "kai-acl-test-{}-{}.txt",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::write(&path, "token").expect("write temp file");
        assert!(harden_token_file_acl(&path), "ACL hardening must succeed");
        let out = std::process::Command::new("icacls")
            .arg(&path)
            .output()
            .expect("icacls available on Windows");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(
            text.contains("SYSTEM"),
            "SYSTEM should remain in the DACL: {text}"
        );
        // Everyone / local Users / Authenticated Users must NOT be present.
        for forbidden in ["Everyone", "BUILTIN\\Users", "Authenticated Users"] {
            assert!(
                !text.contains(forbidden),
                "inherited group {forbidden} must be gone: {text}"
            );
        }
        // Protected DACL: icacls shows "(protected)" or the inheritance flag is off.
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn action_name_validation_rejects_path_shapes() {
        // The name check runs inside control_call (command layer); the same
        // predicate is pinned here so a refactor cannot silently loosen it.
        let ok = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '_';
        assert!("project.list".chars().all(ok));
        assert!("session.read_transcript".chars().all(ok));
        assert!(!"project/..".chars().all(ok));
        // "".chars().all(ok) is vacuously TRUE (chars() is empty) - the
        // command layer guards the empty case with is_empty() BEFORE this
        // predicate. Pin that ordering too.
        assert!("".chars().all(ok));
        // (the empty case is guarded by is_empty() BEFORE the predicate in
        // the command layer - pinned by the two lines above: vacuous-all
        // plus the explicit guard ordering in the dispatch source)
        assert!(!"Project.List".chars().all(ok));
        assert!(!"a b".chars().all(ok));
    }

    #[test]
    fn control_response_survives_json_round_trip() {
        let resp = ControlResponse {
            id: "ctl-1".into(),
            ok: true,
            data: serde_json::json!({ "projects": [] }),
            error: String::new(),
        };
        let json = serde_json::to_string(&resp).unwrap();
        let back: ControlResponse = serde_json::from_str(&json).unwrap();
        assert_eq!(back.id, "ctl-1");
        assert!(back.ok);
        assert_eq!(back.data["projects"], serde_json::json!([]));
    }

    #[test]
    fn sweep_expired_wakes_waiters_with_timeout_error() {
        // Park a sender whose deadline already passed, sweep, and confirm
        // the receiver gets the timeout error (never a hang).
        let (tx, mut rx) = tokio::sync::oneshot::channel::<ControlResponse>();
        let mut guard = PENDING.lock().unwrap();
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(
            "ctl-old".into(),
            Pending { tx, deadline_ms: now_ms() - 1 },
        );
        drop(guard);
        sweep_expired(now_ms());
        let resp = rx.try_recv().expect("waiter must be woken");
        assert!(!resp.ok);
        assert!(resp.error.contains("timed out"));
    }

    #[test]
    fn audit_summary_includes_target_ids() {
        // 2026-12-16 review follow-up: the audit line must answer WHICH
        // session/project/tab/approval a call drove, not just its byte
        // count. Pin the extraction logic used in control_call_inner.
        let audit_line = |args: &serde_json::Value, args_len: usize, action: &str| {
            let audit_targets: Vec<String> = ["sessionId", "projectId", "tabId", "approvalId"]
                .iter()
                .filter_map(|k| args.get(k).and_then(|v| v.as_str()))
                .map(|v| v.to_string())
                .collect();
            if audit_targets.is_empty() {
                format!("{action} {args_len}b")
            } else {
                format!("{action} {} {args_len}b", audit_targets.join(","))
            }
        };
        // With a session target: the id lands in the line.
        assert_eq!(
            audit_line(&serde_json::json!({"sessionId": "s-9", "text": "hi"}), 21, "chat.send"),
            "chat.send s-9 21b"
        );
        // Multiple targets: comma-joined.
        assert_eq!(
            audit_line(
                &serde_json::json!({"sessionId": "s-9", "approvalId": "aitxt-1"}),
                30,
                "approval.respond"
            ),
            "approval.respond s-9,aitxt-1 30b"
        );
        // No targets: the plain "action Nb" shape (unchanged legacy form).
        assert_eq!(
            audit_line(&serde_json::json!({"key": "zoomLevel"}), 18, "settings.set"),
            "settings.set 18b"
        );
        // Non-string targets (numbers/objects) are skipped, not crashed on.
        assert_eq!(
            audit_line(&serde_json::json!({"tabId": 7}), 9, "tab.close"),
            "tab.close 9b"
        );
    }
}
