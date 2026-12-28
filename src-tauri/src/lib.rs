pub mod modules;

use modules::lock::mutex_lock;
use modules::{
    cli_agent, diagnostics, fs, git, gpg, mcp, mcp_oauth, net, pty, remote, screen, secrets,
    shell, vault, webhook, workspace,
};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_window_state::StateFlags;

/// Grant MICROPHONE (and CAMERA) permissions on a WebView2 webview.
///
/// wry's built-in `PermissionRequested` handler leaves permissions denied;
/// this handler explicitly allows MICROPHONE / CAMERA (needed for voice
/// dictation via `navigator.mediaDevices.getUserMedia`) and CLIPBOARD_READ
/// (the composer's context-menu Paste uses `navigator.clipboard.readText`;
/// without an allow, WebView2 shows its native permission flyout — which
/// renders stuck at the top-left corner of frameless windows).
#[cfg(target_os = "windows")]
fn grant_media_permissions(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_CAMERA,
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::PermissionRequestedEventHandler;

    let _ = window.with_webview(move |webview| {
        let controller = webview.controller();
        // SAFETY: these calls happen on the main thread that owns the webview,
        // matching WebView2's COM apartment requirements.
        unsafe {
            let Ok(core) = controller.CoreWebView2() else {
                return;
            };
            // Keep `token` alive for the lifetime of `core` (the handler is
            // only invoked synchronously by us; registration outlives the
            // webview because WebView2 owns the handler).
            let mut token = Default::default();
            let _ = core.add_PermissionRequested(
                &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args {
                        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                        let _ = args.PermissionKind(&mut kind);
                        if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                            || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA
                            || kind == COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ
                        {
                            let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                        }
                    }
                    Ok(())
                })),
                &mut token,
            );
        }
    });
}

/// Drained on first read so HMR / re-mounts can't replay the launch dir.
#[derive(Default)]
struct LaunchDir(Mutex<Option<String>>);

/// Identifies this process instance for per-instance isolation of otherwise-
/// shared app resources (log file, crash snapshots). Two KAI processes running
/// on different projects must not trample each other's logs/crash dumps.
#[derive(Clone)]
pub struct InstanceId(pub String);

/// Window-state filename keyed by launch project (`null`/no-arg → shared).
fn lib_state_filename(launch_dir: Option<&str>) -> String {
    match launch_dir {
        Some(dir) => format!(".window-state-{}.json", project_key(dir)),
        None => ".window-state.json".to_string(),
    }
}

/// Per-instance WebView2 user-data directory. Two KAI processes must not share
/// the WebView2 browser-process user-data folder (it holds a singleton lock on
/// startup — sharing it can yield a blank window or a failed second launch).
fn webview_data_dir(app: &tauri::AppHandle, instance_id: &str) -> PathBuf {
    webview_data_root(app).join(instance_id)
}

/// The container holding every per-PID WebView2 profile dir.
fn webview_data_root(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("webview2")
}

/// True when a process with `pid` is still alive. Used to GC only profiles of
/// dead instances (a live sibling's profile has it held open / locks files, so
/// removing it would fail or corrupt it).
#[cfg(unix)]
fn pid_alive(pid: u32) -> bool {
    // SAFETY: `kill(pid, 0)` performs an existence check only — it sends no
    // signal and never terminates anything.
    let res = unsafe { libc::kill(pid as libc::pid_t, 0) };
    res == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(target_os = "windows")]
fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    // SAFETY: `handle` is validated before use and closed before returning.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == STILL_ACTIVE as u32
    }
}

/// Best-effort GC of stale per-PID WebView2 profiles left by previous KAI
/// launches. Removes only directories named after a PID whose process is gone;
/// a live instance's profile is always skipped (and also holds file locks that
/// would make removal fail anyway on Windows).
fn gc_stale_webview_profiles(root: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let current = std::process::id();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if !ft.is_dir() {
            continue;
        }
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if pid == current || pid_alive(pid) {
            continue;
        }
        let _ = std::fs::remove_dir_all(entry.path());
    }
}

/// Extract the PID embedded in a per-instance artifact filename.
///
/// `kai-<pid>.log`, `kai-<pid>_<date>.log`, `crash-<pid>-<ts>.log`, and
/// `*.part.<pid>` all embed `std::process::id()` at a known position. Returns
/// `None` when the name isn't one of these shapes (so shared files like
/// `.window-state.json` or the current default `kai-sessions.json` are never
/// touched).
fn pid_from_filename(name: &str) -> Option<u32> {
    // Active log file: "kai-<pid>.log" — the whole stem must be a number.
    if let Some(stem) = name
        .strip_prefix("kai-")
        .and_then(|s| s.strip_suffix(".log"))
    {
        if let Ok(pid) = stem.parse() {
            return Some(pid);
        }
        // Rotated archive: "kai-<pid>_<date>.log" — PID is before the first '_'.
        if let Some(pid) = stem.split('_').next().and_then(|p| p.parse().ok()) {
            return Some(pid);
        }
        return None;
    }
    // Crash snapshot: "crash-<pid>-<ts>.log".
    if let Some(stem) = name
        .strip_prefix("crash-")
        .and_then(|s| s.strip_suffix(".log"))
    {
        return stem.split('-').next().and_then(|p| p.parse().ok());
    }
    None
}

/// GC stale per-instance artifacts (log files + rotated archives, crash
/// snapshots) left by dead processes. Mirrors `gc_stale_webview_profiles` for
/// the non-directory artifact classes — without this they accumulate forever
/// because the log plugin only prunes files matching the *current* PID's
/// prefix.
fn gc_stale_logs_and_crashes(log_dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(log_dir) else {
        return;
    };
    let current = std::process::id();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(pid) = pid_from_filename(&name) else {
            continue;
        };
        if pid == current || pid_alive(pid) {
            continue;
        }
        // CRASH SNAPSHOTS ARE THE ONLY FORENSICS WE HAVE (2026-12-15 report:
        // "KAI crashed, restarted, no errors in logs"): a panic=abort process
        // leaves crash-<pid>-<ts>.log as the sole record, and this GC deleted
        // it seconds later at the next boot because the PID was dead. Keep
        // recent crash files regardless of PID; only age them out.
        if name.starts_with("crash-") {
            let modified = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            let age = std::time::SystemTime::now()
                .duration_since(modified)
                .map(|d| d.as_secs())
                .unwrap_or(u64::MAX);
            if age < 14 * 24 * 3600 {
                continue;
            }
        }
        let _ = std::fs::remove_file(entry.path());
    }
}

#[tauri::command]
fn get_launch_dir(state: State<'_, LaunchDir>) -> Option<String> {
    mutex_lock(&state.0).take()
}

/// Home directory (forward- or backslash per-OS) — used by the assistant
/// module to resolve ~/.kai/assistant. Raw home path, no shadowing.
/// NOTE: NOT `pub fn` — a pub Tauri command at the crate root makes the
/// macro re-export its own __cmd__ marker and collide (E0255).
#[tauri::command]
fn kai_home_dir() -> Result<String, String> {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| "no home directory".to_string())
}

fn parse_launch_dir() -> Option<String> {
    parse_launch_dir_from(std::env::args().skip(1))
}

/// True when THIS process was launched with the `--hidden` flag — the
/// autostart registration (login item / LaunchAgent / XDG desktop entry)
/// appends it, so a login launch starts minimized to the tray while a
/// manual launch (dock, shortcut, CLI) never does. The frontend gates its
/// first-paint window.show() on this.
#[tauri::command]
fn launched_hidden() -> bool {
    std::env::args().any(|a| a == "--hidden")
}

/// Extract the first directory-looking argument (used both for this
/// process's own argv and, via the single-instance callback, for the argv
/// of a second instance that was forwarded here).
fn parse_launch_dir_from<I: Iterator<Item = String>>(args: I) -> Option<String> {
    for arg in args {
        if arg.starts_with('-') {
            continue;
        }
        let Ok(canon) = std::fs::canonicalize(&arg) else {
            continue;
        };
        if !canon.is_dir() {
            continue;
        }
        let s = canon.to_string_lossy();
        return Some(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string());
    }
    None
}

/// Stable 64-bit FNV-1a (base36) of a workspace path — mirrors the frontend
/// `projectKey()` in `src/modules/ai/lib/sessions.ts` (UTF-16 code units,
/// lowercased), so project-scoped files share one keying scheme across
/// subsystems. The lowercase keeps `D:/Code/KAI` and `d:/code/kai` (the same
/// project on a case-insensitive filesystem) on the same key.
fn project_key(root: &str) -> String {
    let norm = root.replace('\\', "/");
    let norm = norm.trim_end_matches('/').to_lowercase();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for code in norm.encode_utf16() {
        hash ^= code as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }

    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut n = hash;
    if n == 0 {
        return "0".to_string();
    }
    let mut out = Vec::with_capacity(13);
    while n > 0 {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    // SAFETY: DIGITS is ASCII, so the output is valid UTF-8.
    String::from_utf8(out).expect("base36 of ASCII digits is valid UTF-8")
}

// WebView2 (Windows): every webview sharing one user-data folder MUST be
// created with IDENTICAL environment options. The main window and the
// settings window share KAI's per-instance data dir, so both must pass the
// same additional_browser_args — a mismatch makes the second environment
// creation fail with ERROR_INVALID_STATE (0x8007139F, "group or resource is
// not in the correct state") and the settings window silently never appears.
//
// The flag disables the "Ceto" speech service that 403s in WebView2 Runtime
// 153+ (the recognizer dies with a JS network error). REMOVE the flag here
// AND in both builders when WebView2Feedback #5724 is fixed upstream.
#[cfg(target_os = "windows")]
const WINDOWS_BROWSER_ARGS: &str = "--disable-features=msSpeechRecognitionServiceUseCetoService";

/// Canonical settings panel key from a `tab` request. Tolerates the legacy
/// `&isolate=true` suffix (older callers appended it) and the legacy
/// "ai"/"connections" aliases. Unknown values fall back to "general".
///
/// Each panel opens as its OWN window (one window per panel, like the
/// hamburger menu) — the label below keys the window identity, so this
/// must be canonical: two aliases mapping to different labels would let
/// duplicate "Models" windows coexist.
fn settings_panel_key(tab: Option<&str>) -> String {
    let raw = tab
        .unwrap_or("")
        .split('&')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let key = match raw.as_str() {
        "ai" | "connections" => "models".to_string(),
        // Legacy key from before the External panel was renamed Assistant.
        "external" => "assistant".to_string(),
        _ => raw,
    };
    if matches!(
        key.as_str(),
        "general" | "shortcuts" | "models" | "agents" | "snippets" | "mcp" | "sandbox" | "security" | "vault" | "staff" | "voice" | "reflex" | "social" | "assistant" | "about"
    ) {
        key
    } else {
        "general".to_string()
    }
}

/// Human window title for a canonical panel key (taskbar / alt-tab).
fn settings_panel_title(key: &str) -> String {
    let name = match key {
        "general" => "General",
        "shortcuts" => "Shortcuts",
        "models" => "Models",
        "agents" => "Agents",
        "snippets" => "Skills",
        "mcp" => "MCP Servers",
        "sandbox" => "Sandbox",
        "security" => "Security",
        "vault" => "Vault",
        "staff" => "Staff",
        "voice" => "Voice",
        "reflex" => "Local Reflex",
        "social" => "Social",
        "external" => "Assistant",
        "assistant" => "Assistant",
        "about" => "About",
        _ => "About",
    };
    format!("KAI — {name}")
}

/// Per-panel window height. All panels share the 860-wide default; About has
/// far less content than the rest, so its window opens shorter instead of
/// showing a half-empty dialog.
fn settings_panel_height(key: &str) -> f64 {
    match key {
        // 540: 460 cut off the Copy-diagnostics row (the second button row
        // sits at the very bottom of the scroll area).
        "about" => 540.0,
        _ => 640.0,
    }
}

/// Serializes settings-window opens - the TOCTOU guard's lock (see the
/// comment inside open_settings_window). std Mutex: the command body has no
/// await points, so holding it across the check-build-focus span fully
/// serializes concurrent invokes without blocking the async runtime.
static OPEN_SETTINGS_LOCK: Mutex<()> = Mutex::new(());

/// Settings-window load-readiness (2026-12-11 "opening any settings panel
/// lags in seconds"): the frontend pings `settings_window_ready` with its
/// label once React mounted + the tab rendered. A window that exists but
/// never pinged is either still loading or a husk from a half-failed build;
/// one that pinged and then went invisible was HIDDEN (user closed it), so
/// reopening is an instant show + focus — no WebView2 renderer respawn (the
/// cold renderer spawn was the multi-second lag on every panel open).
static SETTINGS_READY: std::sync::LazyLock<Mutex<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(|| Mutex::new(std::collections::HashSet::new()));

#[tauri::command]
async fn settings_window_ready(label: String) -> Result<(), String> {
    log::debug!("settings window '{label}' reported ready");
    let mut ready = mutex_lock(&SETTINGS_READY);
    ready.insert(label);
    Ok(())
}

#[tauri::command]
async fn open_settings_window(app: tauri::AppHandle, tab: Option<String>) -> Result<(), String> {
    let key = settings_panel_key(tab.as_deref());
    let label = format!("settings-{key}");
    let url_path = format!("settings.html?tab={key}");
    let title = settings_panel_title(&key);
    let height = settings_panel_height(&key);
    // TOCTOU guard: the check-and-build must be atomic across concurrent
    // invokes (2026-11-06 report: a lagging project made a double-click
    // race the window open; both invokes saw get_webview_window() == None
    // before either build() registered, so the loser hit "a webview with
    // label `settings-models` already exists" -> unhandled JS rejection).
    // The command body has NO await points, so a std Mutex held across it
    // fully serializes concurrent invokes: the second click waits, finds
    // the window, and simply focuses it. mutex_lock recovers from a
    // poisoned lock - a panicking open must not brick future ones.
    let _open_guard = mutex_lock(&OPEN_SETTINGS_LOCK);
    if let Some(window) = app.get_webview_window(&label) {
        // REOPEN FAST PATH (2026-12-11): a settings window now HIDES on close
        // instead of dying — its WebView2 renderer stays warm. If this window
        // previously reported ready and is hidden, show + focus it: no
        // renderer respawn, no multi-second lag.
        let ready = mutex_lock(&SETTINGS_READY).contains(&label);
        let visible = window.is_visible().unwrap_or(true);
        if visible {
            let _ = window.set_focus();
            return Ok(());
        }
        if ready {
            let _ = window.show();
            let _ = window.set_focus();
            return Ok(());
        }
        // SELF-HEAL: never-ready hidden window = a husk from a half-failed
        // build — recreate it cleanly instead of focusing an invisible husk.
        // (Also covers the still-loading race: a second click during load
        // finds a hidden window that has not pinged yet; destroying and
        // rebuilding is correct there too — the new build re-arms the ping.)
        let _ = window.destroy();
        let mut ready = mutex_lock(&SETTINGS_READY);
        ready.remove(&label);
    }

    let instance_id = app.state::<InstanceId>().0.clone();
    let mut builder =
        WebviewWindowBuilder::new(&app, label.as_str(), WebviewUrl::App(url_path.into()))
            .title(title.as_str())
        .inner_size(860.0, height)
        .min_inner_size(720.0, 460.0)
        .resizable(true)
        .visible(false)
        .shadow(false)
        // No position in the chain → the OS default (top-left cascade) was
        // used, the window-state plugin then SAVED that on close and restored
        // it on every later open — the settings dialog permanently spawned in
        // the top-left corner. Center it, every time.
        .center()
        .data_directory(webview_data_dir(&app, &instance_id));

    // Tie lifecycle to the main window so settings minimizes/closes with it.
    if let Some(main) = app.get_webview_window("main") {
        builder = builder.parent(&main).map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        // Same x as the main window's config trafficLightPosition (62), y=24
        // centres the lights in THIS window's 44px header (tao's inset makes
        // centre = y - 2 on macOS 26/27: container = buttonH + y, buttons sit
        // a fixed gap above its bottom). The main window uses y=22 for its
        // 40px header (tauri.conf.json).
        .traffic_light_position(tauri::LogicalPosition::new(62.0, 24.0));

    // On Linux/Windows we render our own titlebar, so drop native chrome
    // and make the window transparent.
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    let builder = builder.decorations(false).transparent(true);

    // MUST match the main window's browser args exactly (see const above):
    // both webviews share the user-data folder; mismatched environment
    // options make WebView2 reject the second environment (0x8007139F) and
    // the settings window never appears.
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(WINDOWS_BROWSER_ARGS);

    let window = builder.build().map_err(|e| {
        // Rust-side log: the frontend wrapper catches command errors (they
        // used to surface as unhandled promise rejections), so the log file
        // is the only place a failed window creation is diagnosable.
        log::warn!("settings window '{label}' build failed: {e}");
        e.to_string()
    })?;

    // Grant microphone/camera access on the settings webview too (WebView2
    // denies media by default — only clipboard is auto-approved by wry).
    #[cfg(target_os = "windows")]
    grant_media_permissions(&window);

    // Some Linux compositors (GNOME/Mutter with CSD-by-default) ignore the
    // builder-time decorations flag — re-assert it after realize.
    #[cfg(target_os = "linux")]
    {
        let _ = window.set_decorations(false);
    }
    let _ = window;
    Ok(())
}

#[tauri::command]
async fn pick_project_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |p| {
        let _ = tx.send(p.map(|pb| pb.to_string().replace("\\", "/")));
    });
    rx.await.map_err(|e| e.to_string())
}

/// New Project flow: a SAVE-style dialog (user picks the parent location and
/// types the new project folder's name), then the folder is created and its
/// path returned. The frontend then opens it through the same addProject path
/// as "Open Project" — one code path for both entries, so the new folder
/// lands in the rail identically.
///
/// An existing folder is accepted (create_dir_all is idempotent) — the user
/// may have pre-created an empty skeleton; opening it is then the right move.
#[tauri::command]
async fn new_project_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Create project folder")
        .set_file_name("new-project")
        .save_file(move |p| {
            let _ = tx.send(p.map(|pb| pb.to_string()));
        });
    // None = user cancelled the dialog — not an error.
    let Some(raw) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let path = raw.replace("\\", "/");
    std::fs::create_dir_all(&path)
        .map_err(|e| format!("could not create project folder '{path}': {e}"))?;
    log::info!("created project folder: {path}");
    Ok(Some(path))
}

/// One entry of a save-dialog file-type filter ("PNG image" -> ["png"]).
#[derive(serde::Deserialize)]
pub struct SaveDialogFilter {
    name: String,
    extensions: Vec<String>,
}

/// Native SAVE dialog for media downloads (generated images / videos).
/// Returns the chosen absolute path (forward slashes), or None when the
/// user cancelled. The webview's own `<a download>` trick is a silent
/// no-op under wry/WebView2 — the host must run the dialog and the write,
/// so the frontend pairs this command with `fs_write_file_bytes`.
#[tauri::command]
async fn save_file_dialog(
    app: tauri::AppHandle,
    default_name: String,
    filters: Option<Vec<SaveDialogFilter>>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app.dialog().file().set_title("Save file");
    if !default_name.trim().is_empty() {
        builder = builder.set_file_name(&default_name);
    }
    // Start in the OS Downloads folder when it exists — that is where a
    // browser download would have landed, so the muscle memory carries over.
    if let Some(dir) = dirs::download_dir() {
        builder = builder.set_directory(dir);
    }
    if let Some(list) = filters {
        for f in list {
            // add_filter wants &[&str]; the extensions cross the IPC
            // boundary as owned Strings, so borrow each one in place.
            let exts: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
            builder = builder.add_filter(f.name, &exts);
        }
    }
    builder.save_file(move |p| {
        let _ = tx.send(p.map(|pb| pb.to_string().replace('\\', "/")));
    });
    // None = user cancelled the dialog — not an error.
    rx.await.map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Distinguish concurrent instances so their mutable app-global artifacts
    // (log rotation, crash snapshots) never collide.
    let instance_id = format!("{}", std::process::id());

    // Single-instance policy. KAI is a multi-PROJECT single-PROCESS app now:
    // workspaces stack inside one window (ProjectRail), so a second launch
    // NEVER creates a second process — the running instance is focused and
    // any directory argument (Explorer "Open with KAI", a shortcut carrying
    // a path) is forwarded to it and opened as a new workspace there
    // (frontend listens on Kai://open-project, same path as File > Open).
    // This deliberately replaces the old launched-with-project carve-out.
    // MCP supervisor safety comes from lib/windowRole (one owner per
    // process), not from process count.
    let builder = tauri::Builder::default();
    // MUST stay the first plugin so a second launch is handed to us before
    // anything else initializes.
    let builder = builder.plugin(tauri_plugin_single_instance::init(
        |app, argv, _cwd| {
            let dir = parse_launch_dir_from(argv.into_iter().skip(1));
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
                if let Some(dir) = dir {
                    let _ = window.emit("Kai://open-project", &dir);
                    log::info!("single-instance: forwarded open-project {dir}");
                } else {
                    log::info!("single-instance: focused existing window");
                }
            }
        },
    ));
    builder
        .plugin(tauri_plugin_process::init())
        // Skip restoring VISIBLE — frontend calls window.show() after first
        // paint so the user never sees a transparent window-shadow flash on
        // Windows/Linux.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                // Settings panels are transient, always-centered windows —
                // exclude them from geometry save/restore entirely, or the
                // first top-left spawn would be saved and then faithfully
                // restored forever after. One label per panel (settings-*).
                .with_denylist(&[
                    "settings-general",
                    "settings-shortcuts",
                    "settings-models",
                    "settings-agents",
                    "settings-snippets",
                    "settings-mcp",
                    "settings-sandbox",
                    "settings-security",
                    "settings-vault",
                    "settings-staff",
                    "settings-voice",
                    "settings-reflex",
                    "settings-social",
                    "settings-assistant",
                    "settings-about",
                ])
                // Key window geometry per project so two instances on different
                // projects don't fight over one last-closer-wins state file.
                // Same keyspace as the frontend sessions scoping.
                .with_filename(lib_state_filename(parse_launch_dir().as_deref()))
                .build(),
        )
        // `--hidden`: the login item launches KAI minimized to the tray —
        // the OS-universal "start quietly" contract (Steam/Discord/Slack).
        // A manual launch never carries the flag, so the window shows as
        // usual. The flag rides the registration verbatim on every platform
        // (Windows: `"…kai.exe" --hidden` in the HKCU Run value; macOS:
        // ProgramArguments in the LaunchAgent plist; Linux: Exec in the
        // XDG .desktop entry), and parse_launch_dir_from skips '-' args so
        // it can never be mistaken for a launch directory.
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .arg("--hidden")
                .build(),
        )
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_os::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(tauri_plugin_log::log::LevelFilter::Info)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
                .max_file_size(2_000_000)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some(format!("kai-{instance_id}")),
                    }),
                ])
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .setup(move |app| {
            // Capture process start for the About-page uptime counter BEFORE
            // anything else (a lazy first-call init would start the clock at
            // the first About visit, not process launch).
            diagnostics::init_process_start();

            // Process-global handle for fs-changed events (editor reloads).
            crate::modules::fs::file::set_fs_changed_app_handle(app.handle().clone());

            // Kill-on-close backstop BEFORE any child processes exist. See
            // modules/pty/job.rs — ConPTY's conhost is parented to THIS
            // process, so without a process-wide job every abnormal exit
            // (crash, dev Ctrl-C, taskkill) leaked one conhost per tab.
            #[cfg(target_os = "windows")]
            crate::modules::pty::job::install_process_wide_kill_on_close();

            // INSTALLER/AUTO-RESTART SANITIZER (2026-11-17): an
            // installer-launched KAI inherits Redirection Guard ENFORCE from
            // the elevated parent — every child then fails junctioned paths
            // with WinError 448 (pnpm node_modules, tests). Must run BEFORE
            // any child is spawned and before the kill-on-close job would
            // kill the replacement: if the policy is enforced, swap this
            // process for a cleanly-parented one (shell-created child) and
            // exit. No-op on healthy launches. See modules/startup_env.rs.
            crate::modules::startup_env::ensure_clean_process_token();

            // Dev builds navigate the (hidden) main window to devUrl. If no
            // server is listening there, the webview loads an error page into
            // an INVISIBLE window — the frontend never runs, never calls
            // show(), and the process sits in the taskbar forever with zero
            // errors (a bare `cargo run` skips the tauri CLI's devUrl probe).
            // Probe the configured dev server and say so loudly. Bounded to
            // 1s per resolved address; release builds don't use a devUrl at
            // all, so this is debug-only.
            #[cfg(debug_assertions)]
            if let Some(url) = app.config().build.dev_url.as_ref() {
                use std::net::{TcpStream, ToSocketAddrs};
                let host = url.host_str().unwrap_or("localhost").to_string();
                let port = url.port().unwrap_or(80);
                let reachable = (host.as_str(), port)
                    .to_socket_addrs()
                    .map(|mut addrs| {
                        addrs.any(|addr| {
                            TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(1000))
                                .is_ok()
                        })
                    })
                    .unwrap_or(false);
                if reachable {
                    log::info!("dev server probe OK: {url}");
                } else {
                    log::error!(
                        "DEV SERVER NOT REACHABLE at {url} - the window will load an error page and stay hidden. Start it first: pnpm dev (or launch via pnpm tauri dev)"
                    );
                }
            }

            // Build the main window manually so we control the WebView2 user-data
            // dir (per-instance, in setup where we can compute the instance id).
            // The app has no `create: true` windows — otherwise Tauri would have
            // already built them against the shared default data dir before this
            // hook ran, locking the second instance out of a fresh profile.
            let main_config = app
                .config()
                .app
                .windows
                .first()
                .cloned()
                .expect("main window config missing");
            let data_dir = webview_data_dir(&app.handle().clone(), &instance_id);
            let handle = app.handle().clone();
            // Reap orphaned profiles from prior launches before starting this
            // one (skips live sibling processes).
            gc_stale_webview_profiles(&webview_data_root(&handle));
            let window = WebviewWindowBuilder::from_config(&handle, &main_config)
                .and_then(|b| {
                    let b = b.data_directory(data_dir);
                    // Force the overlay title bar explicitly on macOS. The
                    // config-side `titleBarStyle: "Overlay"` alone does not
                    // reliably produce the overlay in every build - the
                    // native title strip renders as a light row above the
                    // app content and the traffic lights float in their own
                    // strip instead of overlaying the header. Mirror the
                    // settings-window pattern (same builder, same attrs).
                    #[cfg(target_os = "macos")]
                    let b = b
                        .title_bar_style(tauri::TitleBarStyle::Overlay)
                        .hidden_title(true);
                    // WebView2 Runtime 153+ routes the Web Speech API through
                    // the "Ceto" STT service (api.msedgeservices.com), which
                    // 403s inside WebView2 — the recognizer dies with a JS
                    // "network" error and KAI's no-key voice input (browser
                    // SpeechRecognition fallback) is dead. Disabling the
                    // feature makes the recognizer fall back to the legacy
                    // speech endpoint, which still works. Inert on runtimes
                    // that predate the feature (152 and older). Remove when
                    // WebView2Feedback #5724 is fixed upstream.
                    //
                    // Shadowing (not `mut`) so the non-Windows build — where
                    // this cfg block is compiled out — has no unused `mut`
                    // (CI runs clippy -D warnings on Linux, where the arm is
                    // stripped before the lint runs). The constant's doc
                    // comment explains the shared-UDF invariant.
                    #[cfg(target_os = "windows")]
                    let b = b.additional_browser_args(WINDOWS_BROWSER_ARGS);
                    // Log navigations so a failed page load is diagnosable
                    // from the log file instead of a silent invisible window.
                    b.on_page_load(|_webview, payload| {
                        log::info!(
                            "main window page load {:?}: {}",
                            payload.event(),
                            payload.url()
                        );
                    })
                    .build()
                })
                .map_err(|e| format!("failed to build main window: {e}"))?;

            // TASKBAR ICON (2026-11-02): set the window icon EXPLICITLY from
            // the compile-time-embedded PNG. The 2.11→2.12 tauri/tao/wry
            // stack upgrade (between KAI 1.9.7 and 2.0.0) stopped applying
            // the implicit default window icon at creation on Windows, so
            // the taskbar showed the generic exe icon — while the exe's own
            // embedded icon was verified pixel-correct (shortcuts/Explorer
            // fine) and the tray was fine (it loads its PNG explicitly).
            // include_bytes removes any dependency on tauri's context icon
            // population; 128px keeps the taskbar crisp at high-DPI. No-op
            // on macOS (dock uses the .app bundle icon).
            {
                const WINDOW_ICON_PNG: &[u8] = include_bytes!("../icons/128x128.png");
                if let Ok(icon) = tauri::image::Image::from_bytes(WINDOW_ICON_PNG) {
                    if let Err(e) = window.set_icon(icon) {
                        log::warn!("failed to set main window icon: {e}");
                    }
                }
            }

            // Grant microphone/camera access on WebView2 (media is denied by
            // default — only clipboard is auto-approved by wry).
            #[cfg(target_os = "windows")]
            grant_media_permissions(&window);
            // `window` is otherwise only consumed by the Windows-only grant
            // above; keep the binding live on every platform.
            #[cfg(not(target_os = "windows"))]
            let _ = &window;

            // Ghost-window watchdog. The main window starts hidden and is
            // only shown by the frontend after first paint (no transparent-
            // frame flash). If the page never loads — dev server down, webview
            // crash, or a JS exception before show() — the process would sit
            // in the taskbar forever with zero errors. After 10s force the
            // window visible and log why: a visible window (even a blank one
            // with the dev error page) beats a silent ghost process.
            {
                let watchdog = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(10));
                    let Some(win) = watchdog.get_webview_window("main") else {
                        return;
                    };
                    // If visibility can't be determined, assume shown — never
                    // fight the frontend for the window.
                    if win.is_visible().unwrap_or(true) {
                        return;
                    }
                    log::warn!(
                        "main window still hidden 10s after launch - frontend never called show(); forcing visible. Page load likely failed (dev: is the vite server up?)"
                    );
                    let _ = win.show();
                });
            }

            // System tray (2026-10-31): close-to-tray keeps the process (and
            // every running agent) alive when the window is closed; the tray's
            // "Quit KAI" is the real exit. Always created — a hidden process
            // with no tray icon is unreachable. The window-event backstop in
            // the builder below hides instead of closing even when the
            // frontend can't answer (crashed webview / dev server down).
            if let Err(e) = crate::modules::tray::install(&app.handle().clone()) {
                log::error!("failed to install tray icon: {e}");
            }

            // Resolve the log dir once and install the crash-snapshot panic
            // hook + record the dir for diagnostics_collect.
            let log_dir = app
                .path()
                .app_log_dir()
                .unwrap_or_else(|_| std::env::temp_dir());
            let _ = std::fs::create_dir_all(&log_dir);
            // Reap per-instance artifacts (logs, crash snapshots) left
            // behind by dead processes before starting
            // this one — without this they accumulate unboundedly.
            gc_stale_logs_and_crashes(&log_dir);
            // The local Whisper engine is gone (voice input now uses the
            // OpenAI API / browser Speech API). The model directory holds
            // only orphaned GGUF downloads (~150 MB each) — sweep it once.
            // Idempotent: a no-op after the first success; retries on the
            // next launch if a file was locked (AV scan) this time.
            if let Some(dir) = app
                .path()
                .app_local_data_dir()
                .ok()
                .map(|d| d.join("whisper"))
            {
                if dir.is_dir() {
                    let _ = std::fs::remove_dir_all(&dir);
                }
            }
            screen::sweep_stale_screens();
            // Session messages: split legacy in-store blobs into per-session
            // files (the 20-53 MB store files that stalled parallel runs).
            modules::session_messages::sweep_legacy_store_blobs(app.handle());
            // Transcript archives: compact runaway duplicate-heavy files
            // (one message id appended 100-300x, up to the 32 MB ceiling).
            // Run off the main setup path so large legacy archives do not
            // delay the window.
            std::thread::spawn(modules::session_archive::compact_bloated_archives);
            // Voice: sweep crash-leftover download .part files.
            modules::voice::sweep_stale_voice_parts(app.handle());
            // One-shot shell commands run via script files (not
            // -EncodedCommand — AV flags that as dropper behavior). Point
            // them at app data and sweep anything a crash left behind.
            #[cfg(windows)]
            {
                let dir = app
                    .path()
                    .app_local_data_dir()
                    .unwrap_or_else(|_| std::env::temp_dir());
                let _ = std::fs::create_dir_all(&dir);
                let cmd_dir = dir.join("shell-cmd");
                shell::init_shell_cmd_dir(dir);
                shell::sweep_stale_shell_scripts(&cmd_dir);
            }
            diagnostics::install_panic_hook(log_dir.clone(), instance_id.clone());
app.manage(diagnostics::CrashDir(Mutex::new(Some(log_dir))));
app.manage(InstanceId(instance_id.clone()));
// Verified environment inventory cache (agent <env> block) — probed once.
app.manage(Mutex::new(None::<fs::env_probe::EnvInventory>));
            Ok(())
        })
        .manage(pty::PtyState::default())
        // Close-to-tray backstop: hide the main window instead of closing it.
        // The frontend's onCloseRequested guard handles the normal path;
        // this catches closes the webview can't answer. Hiding is silent.
        // The tray's "Quit KAI" exits via app.exit, which bypasses
        // this handler — the only true exit for the main window.
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    crate::modules::tray::on_window_close_requested(
                        window.app_handle(),
                        window,
                        api,
                    );
                }
                // Settings panels HIDE on close now (warm reopen); a
                // Destroyed event means the window really died — drop its
                // ready flag so a later open rebuilds instead of showing a
                // corpse.
                tauri::WindowEvent::Destroyed => {
                    let label = window.label();
                    if label.starts_with("settings-") {
                        let mut ready = mutex_lock(&SETTINGS_READY);
                        ready.remove(label);
                    }
                }
                _ => {}
            }
        })
        .manage(shell::ShellState::default())
        .manage(secrets::SecretsState::default())
        .manage(vault::VaultState::default())
        .manage(mcp_oauth::McpOAuthState::default())
        .manage(cli_agent::CliAgentState::default())
        .manage({
            let registry = workspace::WorkspaceRegistry::default();
            workspace::bootstrap_registry(&registry);
            registry
        })
        .manage(mcp::McpState::default())
        .manage(LaunchDir(Mutex::new(parse_launch_dir())))
        .invoke_handler(tauri::generate_handler![
            launched_hidden,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
            fs::tree::list_subdirs,
            fs::tree::fs_read_dir,
            fs::file::fs_read_changelog,
    fs::file::fs_read_file,
    fs::file::fs_write_file,
    fs::file::fs_parse_spreadsheet,
    fs::file::fs_parse_spreadsheet_bytes,
    fs::file::fs_convert_image,
    fs::env_probe::fs_env_inventory,
            fs::file::fs_read_file_bytes,
            fs::file::fs_write_file_bytes,
        fs::file::fs_render_html_to_pdf,
            fs::file::fs_replace_exact,
            fs::file::fs_canonicalize,
            fs::extract::fs_extract_image_bytes,
            fs::mutate::fs_create_file,
            fs::mutate::fs_create_dir,
            fs::mutate::fs_rename,
            fs::mutate::fs_delete,
            fs::search::fs_search,
            fs::search::fs_list_files,
            fs::grep::fs_grep,
            fs::grep::fs_glob,
            git::commands::git_resolve_repo,
            git::commands::git_panel_snapshot,
            git::commands::git_status,
            git::commands::git_diff,
            git::commands::git_diff_content,
            git::commands::git_stage,
            git::commands::git_unstage,
            git::commands::git_discard,
            git::commands::git_stash_list,
            git::commands::git_stash_push,
            git::commands::git_stash_pop,
            git::commands::git_stash_apply,
            git::commands::git_stash_drop,
            git::commands::git_commit,
            git::commands::git_fetch,
            git::commands::git_pull_ff_only,
            git::commands::git_pull,
            git::commands::git_push,
            git::commands::git_log,
            git::commands::git_show_commit,
            git::commands::git_commit_files,
            git::commands::git_commit_file_diff,
            git::commands::git_commit_message,
            git::commands::git_remote_url,
            git::commands::git_list_branches,
            git::commands::git_switch_branch,
            git::commands::git_create_branch,
            git::commands::git_delete_branch,
            git::commands::git_list_conflicts,
            git::commands::git_config_get,
            git::commands::git_config_set,
            git::commands::git_config_unset,
            gpg::gpg_status,
            gpg::gpg_list_keys,
            gpg::gpg_export_public,
            modules::sandbox::sandbox_status,
            modules::sandbox::sandbox_load_config,
            modules::sandbox::sandbox_save_config,
            modules::sandbox::wsl::sandbox_wsl_setup,
            modules::sandbox::wsl::sandbox_wsl_remove,
            modules::audit::audit_append,
            modules::audit::audit_recent,
            modules::audit::audit_clear,
            modules::audit::audit_dir_path,
            modules::session_journal::session_events_append,
            modules::session_journal::session_events_recent,
            modules::session_journal::session_events_clear,
            modules::session_journal::session_journal_list,
            modules::session_archive::session_archive_append,
            modules::session_archive::session_archive_read,
            modules::session_archive::session_archive_clear,
            modules::session_archive::session_archive_grep,
            modules::session_messages::session_messages_read,
            modules::session_messages::session_messages_write,
            modules::session_messages::session_messages_delete,
            modules::usage_ledger::usage_ledger_append,
            modules::usage_ledger::usage_ledger_read,
            modules::usage_ledger::usage_ledger_clear,
            modules::sandbox::shadow::shadow_status,
            modules::sandbox::shadow::shadow_create,
            modules::sandbox::shadow::shadow_merge,
            modules::sandbox::shadow::shadow_discard,
            modules::sandbox::shadow::shadow_instance_status,
            modules::sandbox::shadow::shadow_instance_create,
            modules::sandbox::shadow::shadow_instance_merge,
            modules::sandbox::shadow::shadow_instance_discard,
            shell::shell_run_command,
            shell::shell_run_elevated,
            shell::shell_session_open,
            shell::shell_session_run,
            shell::shell_session_close,
            shell::shell_session_cancel,
            shell::shell_bg_spawn,
            shell::shell_bg_logs,
            shell::shell_bg_kill,
            shell::shell_bg_reap,
            shell::shell_bg_list,
            shell::shell_sleep,
            workspace::wsl_list_distros,
            workspace::wsl_home,
            workspace::workspace_authorize,
            workspace::workspace_current_dir,
            remote::ssh_list_hosts,
            remote::ssh_check,
            remote::ssh_exec,
            remote::tailscale_status,
            webhook::webhook_server_start,
            diagnostics::diagnostics_collect,
            diagnostics::health_counts,
            get_launch_dir,
            kai_home_dir,
            open_settings_window,
            settings_window_ready,
            modules::updater::update_install,
            pick_project_folder,
            new_project_folder,
            save_file_dialog,
            secrets::secrets_get,
            secrets::secrets_set,
            secrets::secrets_delete,
            secrets::secrets_get_all,
            secrets::secrets_backend_info,
            vault::vault_list,
            vault::vault_set,
            vault::vault_delete,
            modules::gmail::gmail_search,
            modules::gmail::gmail_read_message,
            modules::telegram::telegram_start,
            modules::telegram::telegram_stop,
  modules::telegram::telegram_bind_owner,
  modules::telegram::telegram_bind_group,
  modules::telegram::telegram_clear_owner,
            modules::telegram::telegram_status,
            modules::telegram::telegram_test,
            modules::telegram::telegram_send_message,
            modules::telegram::telegram_send_message_with_buttons,
            modules::telegram::telegram_answer_callback,
            modules::telegram::telegram_set_chat_action,
            modules::telegram::telegram_send_voice,
            modules::telegram::telegram_send_photo,
            modules::telegram::telegram_send_video,
            modules::telegram::telegram_send_document,
            modules::telegram::telegram_send_media_url,
            modules::telegram::telegram_download_voice,
            modules::telegram::telegram_download_file,
            mcp::mcp_stdio_open,
            mcp::mcp_stdio_send,
            mcp::mcp_stdio_close,
            mcp_oauth::mcp_oauth_start,
            mcp_oauth::mcp_oauth_cancel,
            net::lm_ping,
            net::lm_list_models,
            net::openrouter_list_models,
            net::ai_http_request,
            net::ai_http_stream,
            modules::radio_proxy::radio_proxy_start,
            modules::radio_proxy::radio_proxy_stop,
            modules::radio_proxy::radio_now_playing,
            modules::composer::composer_set_text,
            modules::control::control_call,
            modules::control::control_respond,
            modules::control::control_capabilities,
            modules::control::control_subscribe,
            modules::control::control_unsubscribe,
            modules::control::control_emit_event,
            modules::control::control_socket_start,
            modules::heartbeat::watch_heartbeat,
            modules::voice::voice_status,
            modules::voice::voice_setup_stt,
            modules::voice::voice_setup_tts,
            modules::voice::voice_remove_local,
            modules::voice::voice_transcribe,
            modules::voice::voice_tts,
            modules::reflex::reflex_status,
            modules::reflex::reflex_setup,
            modules::reflex::reflex_remove,
            modules::reflex::reflex_ensure_running,
            modules::reflex::reflex_classify,
            modules::memochain::memochain_status,
            modules::memochain::memochain_session_info,
            modules::memochain::memochain_fold,
            modules::memochain::memochain_archive_chunks,
            modules::memochain::memochain_set_summary,
            modules::memochain::memochain_get_facts,
            modules::memochain::memochain_append_facts,
    modules::memochain::memochain_record_fallback,
    modules::memochain::memochain_note_savings,
    modules::memochain::memochain_get_savings,
    modules::memochain::memochain_recall,
            modules::memochain::memochain_verify,
            modules::memochain::memochain_delete,
            modules::memochain::memochain_clear_all,
            screen::screen_list_monitors,            screen::screen_capture,
            cli_agent::cli_agent_spawn,
            cli_agent::cli_agent_write,
            cli_agent::cli_agent_kill,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        // Reflex engine cleanup: kill the downloaded cactus serve child on
        // any app-exit path so it never outlives KAI.
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                modules::reflex::reflex_shutdown();
                // Kill every live CLI-agent child (claude-code / codex) so a
                // closed KAI never orphans them.
                if let Some(state) = app.try_state::<cli_agent::CliAgentState>() {
                    cli_agent::kill_all(&state);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{pid_from_filename, project_key};

    #[test]
    fn project_key_matches_frontend_fnv1a_base36() {
        // These expected values are produced by projectKey() in
        // src/modules/ai/lib/sessions.ts (JS BigInt FNV-1a 64, base36, over
        // the lowercased path). The two implementations MUST stay in lockstep
        // or sessions and window-state would target different files.
        assert_eq!(
            project_key("C:/Users/Valsinarb/dev/project-a"),
            "2tjl23iqw8hpi"
        );
        assert_eq!(project_key("D:/Code/2026/KAI"), "1jdnajs935bfk");
        assert_eq!(project_key("D:\\Code\\2026\\KAI"), "1jdnajs935bfk");
        assert_eq!(project_key("d:/code/2026/kai"), "1jdnajs935bfk");
        assert_eq!(project_key("/home/user/repo"), "2alyr4jga8r3e");
        assert_eq!(project_key("C:\\Users\\foo\\bar"), "3jdxwoglhxj6e");
    }

    #[test]
fn pid_from_filename_parses_all_artifact_shapes() {
    assert_eq!(pid_from_filename("kai-12345.log"), Some(12345));
    assert_eq!(pid_from_filename("kai-12345_20260905.log"), Some(12345));
    assert_eq!(pid_from_filename("crash-12345-1725000000.log"), Some(12345));
}

    #[test]
    fn pid_from_filename_ignores_shared_files() {
        // Shared / non-instance files must never be swept.
        assert_eq!(pid_from_filename("kai-sessions.json"), None);
        assert_eq!(pid_from_filename(".window-state.json"), None);
        assert_eq!(pid_from_filename("kai-sessions-1jdnajs935bfk.json"), None);
    }
}
