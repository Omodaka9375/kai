//! Local Reflex engine (Minico M2 1.7B served by llama.cpp `llama-server`).
//!
//! Optional user-installed runtime (same contract as `voice.rs`): nothing
//! ships in the installer; the `llama-server` engine binary + the Minico M2
//! GGUF weights are downloaded on demand into `app_local_data_dir()/reflex/`
//! and spawned as a localhost serve child answering the OpenAI-compatible
//! `POST /v1/chat/completions` endpoint for the pre-LLM fast path
//! (`src/modules/ai/lib/localReflex.ts`).
//!
//! Components in `app_local_data_dir()/reflex/`:
//!   llama-server(.exe)          pinned llama.cpp b13304 CPU build (15-28 MB)
//!   Minico-M2-1.7B-Q4_K_M.gguf  Minico M2 1.7B reasoning model (1.1 GB)
//!   narrow_tools.json           embedded 28-tool schema written from binary
//!   manifest.json               installed version record
//!
//! Fail-safe contract: every command degrades to a clean error; a missing or
//! stopped engine never blocks sending (the frontend falls through to the
//! configured cloud/local LLM).

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::Manager;

/// Versioned manifest published alongside KAI GitHub releases.
const MANIFEST_URL: &str =
    "https://github.com/Omodaka9375/kai/releases/latest/download/reflex-manifest.json";

/// Allowed download origins (KAI GitHub releases + the pinned llama.cpp
/// release tag + the pinned Mincofficial GGUF repo).
const ALLOWED_URL_PREFIXES: &[&str] = &[
    "https://github.com/Omodaka9375/kai/releases/",
    "https://github.com/ggml-org/llama.cpp/releases/download/b13304/",
    "https://huggingface.co/Mincofficial/Minico-M2-1.7B-GGUF/resolve/",
];

/// Shipped model identity (Minico M2, the 1.7B reasoning model fine-tuned
/// from LiquidAI's LFM3-1.7B by Mincofficial).
const MODEL_NAME: &str = "minico-m2-1.7b";
const DEFAULT_VERSION: &str = "2026.12.15-m2";

/// Pinned model fallback (served from Mincofficial's HF GGUF repo if
/// `reflex-manifest.json` isn't fetched or for deterministic defaults).
const DEFAULT_WEIGHTS_URL: &str =
    "https://huggingface.co/Mincofficial/Minico-M2-1.7B-GGUF/resolve/main/Minico-M2-1.7B-Q4_K_M.gguf";
const DEFAULT_WEIGHTS_SHA256: &str =
    "af08c459099d2cd27863e2f4596967e513a4142d95341e44329b300513a37546";
const DEFAULT_WEIGHTS_BYTES: u64 = 1_099_628_576;

/// Embedded 28-tool runtime schema matching `localReflex.ts`.
const EMBEDDED_NARROW_TOOLS: &str = include_str!("reflex_tools.json");

/// Pinned llama.cpp b13304 release assets (exact tag + SHA-256 + bytes from
/// the `ggml-org/llama.cpp` release). CPU builds only; a future manifest can
/// pin GPU builds via `engines`/`engine_url` without an app rebuild.
/// macOS x86_64 has no published b13304 asset, so it is unsupported here.
fn pinned_engine_for_platform(plat: &str) -> Option<(&'static str, &'static str, u64)> {
    match plat {
        "windows-x86_64" => Some((
            "llama-b13304-bin-win-cpu-x64.zip",
            "8faafd3b3c02daf102bfcfba21714a6299b1d71511fea34f28cf6c262e90dead",
            27_307_322,
        )),
        "windows-arm64" => Some((
            "llama-b13304-bin-win-cpu-arm64.zip",
            "9894bfa902cc1a5b773735b380eb80f76643c98ef4760b6200a26233ef5cc12d",
            15_245_992,
        )),
        "macos-arm64" => Some((
            "llama-b13304-bin-macos-arm64.tar.gz",
            "6c4d5ed3789979c6fc1849fea865f81e1bb3cc076eda7c2dfeb5b8a00e27f769",
            17_586_324,
        )),
        "linux-x86_64" => Some((
            "llama-b13304-bin-ubuntu-x64.tar.gz",
            "d7de277f65d7238fd8751d9e784e20a87e6db1b2c89204f0d042378ad310c805",
            24_341_592,
        )),
        "linux-arm64" => Some((
            "llama-b13304-bin-ubuntu-arm64.tar.gz",
            "4b7fc8c3cc08d5d9afbdc7036ad7e79e1dce1c2cfd4e0717d083b8bc7ca5a882",
            19_809_353,
        )),
        _ => None,
    }
}

/// Guards concurrent `reflex_setup` downloads.
static SETUP_RUNNING: AtomicBool = AtomicBool::new(false);

/// Owned child handle so exit/remove can cleanly kill + wait without leaking
/// handles, creating Unix zombies, or signaling a reused PID.
static CHILD_PROC: std::sync::Mutex<Option<Child>> = std::sync::Mutex::new(None);

/// Serializes check-and-spawn in `reflex_ensure_running` so concurrent
/// callers never spawn duplicate `llama-server` processes.
fn engine_spawn_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn reflex_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("reflex"))
}

fn engine_filename() -> &'static str {
    #[cfg(windows)]
    return "llama-server.exe";
    #[cfg(not(windows))]
    "llama-server"
}

fn engine_path(dir: &Path) -> PathBuf {
    dir.join(engine_filename())
}

fn model_path(dir: &Path) -> PathBuf {
    dir.join("Minico-M2-1.7B-Q4_K_M.gguf")
}

fn tools_path(dir: &Path) -> PathBuf {
    dir.join("narrow_tools.json")
}

fn manifest_path(dir: &Path) -> PathBuf {
    dir.join("manifest.json")
}

/// Platform key matching the pinned llama.cpp release asset names.
fn current_platform_key() -> &'static str {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return "windows-x86_64";
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    return "windows-arm64";
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return "macos-arm64";
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    return "macos-x86_64";
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return "linux-x86_64";
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    return "linux-arm64";
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
    )))]
    return "unsupported";
}

/// Fixed localhost serve port; a conflict surfaces as a failed health probe
/// and a clean "engine unavailable" state.
const SERVE_PORT: u16 = 8941;

// ── Types ──────────────────────────────────────────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReflexStatus {
    /// All required artifacts present on disk.
    pub installed: bool,
    /// Engine process is live and answering /health.
    pub running: bool,
    /// Model identifier (`minico-m2-1.7b`).
    pub model_name: String,
    /// Manifest version on disk (None = not installed yet).
    pub version: Option<String>,
    /// Latest manifest version upstream (None = fetch failed).
    pub latest_version: Option<String>,
    /// True when on-disk version != latest (an update is available).
    pub update_available: bool,
    /// True while a setup download is in flight.
    pub installing: bool,
    port: u16,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReflexSetupEvent {
    pub phase: String, // "engine" | "weights" | "tools" | "done" | "error"
    pub downloaded: u64,
    pub total: u64,
    pub message: Option<String>,
}

// ── Manifest handling ──────────────────────────────────────────────────────

#[derive(serde::Deserialize, serde::Serialize, Clone)]
pub struct EngineArtifact {
    pub url: String,
    pub sha256: String,
    #[serde(default)]
    pub bytes: u64,
}

/// `engines` and `tools_url` are optional: when absent, setup falls back to
/// the pinned llama.cpp b13304 asset for the platform and the embedded
/// `narrow_tools.json`.
#[derive(serde::Deserialize, serde::Serialize, Clone)]
pub struct ReflexManifest {
    pub version: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub engines: HashMap<String, EngineArtifact>,
    #[serde(default)]
    pub engine_url: Option<String>,
    #[serde(default)]
    pub engine_sha256: Option<String>,
    pub weights_url: String,
    pub weights_sha256: String,
    pub weights_bytes: u64,
    #[serde(default)]
    pub tools_url: Option<String>,
    #[serde(default)]
    pub tools_sha256: Option<String>,
}

impl ReflexManifest {
    /// Built-in fallback used if `reflex-manifest.json` is not reachable yet
    /// or omitted on a release tag.
    fn builtin() -> Self {
        Self {
            version: DEFAULT_VERSION.to_string(),
            model: Some(MODEL_NAME.to_string()),
            engines: HashMap::new(),
            engine_url: None,
            engine_sha256: None,
            weights_url: DEFAULT_WEIGHTS_URL.to_string(),
            weights_sha256: DEFAULT_WEIGHTS_SHA256.to_string(),
            weights_bytes: DEFAULT_WEIGHTS_BYTES,
            tools_url: None,
            tools_sha256: None,
        }
    }

    fn resolve_engine(&self) -> Result<(String, String, u64), String> {
        let plat = current_platform_key();
        if let Some(art) = self.engines.get(plat) {
            return Ok((art.url.clone(), art.sha256.clone(), art.bytes));
        }
        if let (Some(url), Some(sha)) = (&self.engine_url, &self.engine_sha256) {
            return Ok((url.clone(), sha.clone(), 0));
        }
        if let Some((name, sha, bytes)) = pinned_engine_for_platform(plat) {
            return Ok((
                format!("https://github.com/ggml-org/llama.cpp/releases/download/b13304/{name}"),
                sha.to_string(),
                bytes,
            ));
        }
        Err(format!(
            "Local Reflex is not supported on this platform ({plat}) yet."
        ))
    }
}

fn read_manifest_disk(dir: &Path) -> Option<ReflexManifest> {
    let path = manifest_path(dir);
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Fast timeout for passive status checks so offline/slow GitHub never stalls
/// the Local Reflex settings panel; setup uses a longer budget.
async fn fetch_manifest(timeout: Duration) -> Result<ReflexManifest, String> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(MANIFEST_URL).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("manifest fetch failed: HTTP {}", resp.status()));
    }
    resp.json::<ReflexManifest>().await.map_err(|e| e.to_string())
}

fn validate_manifest_url(url: &str) -> Result<(), String> {
    if !ALLOWED_URL_PREFIXES.iter().any(|p| url.starts_with(p)) {
        return Err(format!("refusing untrusted reflex download URL: {url}"));
    }
    Ok(())
}

fn sha256_file(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

// ── Commands ───────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn reflex_status(app: tauri::AppHandle) -> Result<ReflexStatus, String> {
    let dir = reflex_dir(&app)?;
    let installed = engine_path(&dir).exists()
        && model_path(&dir).exists()
        && tools_path(&dir).exists();
    let disk_manifest = read_manifest_disk(&dir);
    let disk_version = disk_manifest.as_ref().map(|m| m.version.clone());
    // Short timeout on passive status refresh so offline launches stay snappy.
    let latest = fetch_manifest(Duration::from_secs(3)).await.ok();
    let running = installed && probe_health().await;
    Ok(ReflexStatus {
        installed,
        running,
        model_name: MODEL_NAME.to_string(),
        version: disk_version,
        latest_version: latest.as_ref().map(|m| m.version.clone()),
        update_available: match (&disk_manifest, &latest) {
            (Some(disk), Some(latest)) => disk.version != latest.version,
            _ => false,
        },
        installing: SETUP_RUNNING.load(Ordering::Acquire),
        port: SERVE_PORT,
    })
}

/// Download the `llama-server` engine + Minico M2 GGUF + tools schema.
/// Emits progress events on the channel; safe to re-run (idempotent).
#[tauri::command]
pub async fn reflex_setup(
    app: tauri::AppHandle,
    on_event: tauri::ipc::Channel<ReflexSetupEvent>,
) -> Result<(), String> {
    if SETUP_RUNNING.swap(true, Ordering::AcqRel) {
        return Err("reflex setup already running".into());
    }
    let result = setup_inner(&app, &on_event).await;
    SETUP_RUNNING.store(false, Ordering::Release);
    result
}

async fn setup_inner(
    app: &tauri::AppHandle,
    on_event: &tauri::ipc::Channel<ReflexSetupEvent>,
) -> Result<(), String> {
    let dir = reflex_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Prefer the live release manifest (enables updates without an app
    // rebuild), falling back to the built-in manifest if not yet published.
    let manifest = fetch_manifest(Duration::from_secs(15))
        .await
        .unwrap_or_else(|_| ReflexManifest::builtin());
    let (engine_url, engine_sha256, engine_bytes) = manifest.resolve_engine()?;

    validate_manifest_url(&manifest.weights_url)?;
    validate_manifest_url(&engine_url)?;
    if let Some(ref tools_url) = manifest.tools_url {
        validate_manifest_url(tools_url)?;
    }

    // Stop any running engine BEFORE replacing artifacts so Windows does not
    // hit a sharing violation renaming over a live llama-server.exe.
    stop_engine_sync();

    let emit = |phase: &str, downloaded: u64, total: u64, msg: Option<&str>| {
        let _ = on_event.send(ReflexSetupEvent {
            phase: phase.into(),
            downloaded,
            total,
            message: msg.map(|s| s.into()),
        });
    };

    // 1. Model GGUF: skip only when size AND sha256 match (the 1.1 GB download).
    let weights_dest = model_path(&dir);
    let weights_valid = weights_dest.exists()
        && std::fs::metadata(&weights_dest).map(|m| m.len()).unwrap_or(0)
            == manifest.weights_bytes
        && sha256_file(&weights_dest)
            .map(|h| h.eq_ignore_ascii_case(&manifest.weights_sha256))
            .unwrap_or(false);
    if !weights_valid {
        emit(
            "weights",
            0,
            manifest.weights_bytes,
            Some("Downloading Minico M2 (1.1 GB, one-time)…"),
        );
        download_verified(
            "weights",
            &manifest.weights_url,
            &manifest.weights_sha256,
            &weights_dest,
            &emit,
        )
        .await?;
    }

    // 2. Tools schema: download from manifest when provided, otherwise write
    // the embedded schema compiled into the binary.
    let tools_dest = tools_path(&dir);
    emit("tools", 0, 0, Some("Writing tool schema…"));
    if let (Some(tools_url), Some(tools_sha)) = (&manifest.tools_url, &manifest.tools_sha256) {
        download_verified("tools", tools_url, tools_sha, &tools_dest, &emit).await?;
    } else {
        std::fs::write(&tools_dest, EMBEDDED_NARROW_TOOLS).map_err(|e| e.to_string())?;
    }

    // 3. Engine binary: the sha256 pins the ARCHIVE, so a present extracted
    //    binary counts as valid (it was only ever written after verification).
    let engine_dest = engine_path(&dir);
    if !engine_dest.exists() {
        emit("engine", 0, engine_bytes, Some("Downloading llama-server runtime…"));
        let archive_tmp = dir.join("llama-engine-download");
        download_verified("engine", &engine_url, &engine_sha256, &archive_tmp, &emit).await?;
        let extract_res = if engine_url.ends_with(".zip") {
            extract_engine_from_zip(&archive_tmp, &engine_dest)
        } else {
            extract_engine_from_tar_gz(&archive_tmp, &engine_dest)
        };
        let _ = std::fs::remove_file(&archive_tmp);
        extract_res?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&engine_dest, std::fs::Permissions::from_mode(0o755));
    }

    // Record the manifest LAST so a partial install never reports installed.
    let manifest_raw = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
    std::fs::write(manifest_path(&dir), manifest_raw).map_err(|e| e.to_string())?;

    emit("done", 1, 1, Some("Minico M2 ready"));
    Ok(())
}

/// Extract the `llama-server(.exe)` binary from a downloaded engine zip
/// safely (matching basename only, rejecting path traversal, writing via
/// `.part`).
fn extract_engine_from_zip(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("invalid engine zip: {e}"))?;
    let wanted = engine_filename();
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let Some(safe_path) = entry.enclosed_name() else {
            continue;
        };
        let is_match = safe_path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case(wanted));
        if !is_match {
            continue;
        }
        let part = dest.with_extension("part");
        let mut out = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        if let Err(e) = std::io::copy(&mut entry, &mut out) {
            drop(out);
            let _ = std::fs::remove_file(&part);
            return Err(e.to_string());
        }
        out.flush().ok();
        drop(out);
        replace_file(&part, dest)?;
        return Ok(());
    }
    Err(format!("engine archive did not contain {wanted}"))
}

/// Same contract as `extract_engine_from_zip` for the `.tar.gz` archives
/// llama.cpp publishes for macOS/Linux.
fn extract_engine_from_tar_gz(archive_path: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(archive_path).map_err(|e| e.to_string())?;
    let gz = flate2::read::GzDecoder::new(file);
    let mut archive = tar::Archive::new(gz);
    let wanted = engine_filename();
    let entries = archive.entries().map_err(|e| e.to_string())?;
    for entry in entries {
        let mut entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path().map_err(|e| e.to_string())?.to_path_buf();
        if entry.header().entry_type().is_dir() {
            continue;
        }
        let is_match = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case(wanted));
        if !is_match {
            continue;
        }
        let part = dest.with_extension("part");
        let mut out = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        if let Err(e) = std::io::copy(&mut entry, &mut out) {
            drop(out);
            let _ = std::fs::remove_file(&part);
            return Err(e.to_string());
        }
        out.flush().ok();
        drop(out);
        replace_file(&part, dest)?;
        return Ok(());
    }
    Err(format!("engine archive did not contain {wanted}"))
}

fn replace_file(src: &Path, dest: &Path) -> Result<(), String> {
    if dest.exists() {
        let _ = std::fs::remove_file(dest);
    }
    std::fs::rename(src, dest).map_err(|e| {
        let _ = std::fs::remove_file(src);
        e.to_string()
    })
}

async fn download_verified(
    phase: &str,
    url: &str,
    expected_sha256: &str,
    dest: &Path,
    emit: &impl Fn(&str, u64, u64, Option<&str>),
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("download failed: HTTP {} from {url}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    let part = dest.with_extension("part");
    use futures_util::StreamExt;
    let mut file = std::fs::File::create(&part).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => {
                drop(file);
                let _ = std::fs::remove_file(&part);
                return Err(e.to_string());
            }
        };
        if let Err(e) = file.write_all(&chunk) {
            drop(file);
            let _ = std::fs::remove_file(&part);
            return Err(e.to_string());
        }
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;
        emit(phase, downloaded, total, None);
    }
    file.flush().ok();
    drop(file);

    let actual_sha = format!("{:x}", hasher.finalize());
    if !expected_sha256.is_empty() && !actual_sha.eq_ignore_ascii_case(expected_sha256.trim()) {
        let _ = std::fs::remove_file(&part);
        return Err(format!(
            "checksum mismatch for {phase}: expected {expected_sha256}, got {actual_sha}"
        ));
    }

    replace_file(&part, dest)
}

/// System prompt turning Minico M2 into a strict tool classifier for the
/// narrow desktop-control schema. The schema JSON rides in the prompt
/// (M2 is not tool-call trained; it answers with constrained JSON instead).
fn reflex_system_prompt(tools_json: &str) -> String {
    format!(
        "You are the command classifier for KAI, a desktop AI terminal. \
Given the user's message, decide whether it asks for one of the tools in this schema:\n\n{tools_json}\n\n\
Rules:\n\
- Pick a tool ONLY when the message clearly and unambiguously requests it.\n\
- Copy argument values from the message verbatim; never invent values.\n\
- If no tool matches, return an empty function_calls array.\n\
- confidence is a number 0.0-1.0: how certain you are the call is exactly what the user asked.\n\n\
Respond ONLY with a JSON object of the shape \
{{\"function_calls\": [{{\"name\": \"<tool>\", \"arguments\": {{...}}}}], \"confidence\": <number>}}."
    )
}

/// Coerce the model's content into the legacy engine reply shape consumed by
/// `localReflex.ts` (`{function_calls, confidence}`), never failing: any
/// unparseable output becomes a zero-confidence fall-through.
fn normalize_reflex_reply(v: &serde_json::Value) -> serde_json::Value {
    let mut calls: Vec<serde_json::Value> = Vec::new();
    if let Some(arr) = v.get("function_calls").and_then(|c| c.as_array()) {
        for c in arr {
            let Some(name) = c.get("name").and_then(|n| n.as_str()) else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            let arguments = match c.get("arguments") {
                Some(serde_json::Value::Object(m)) => serde_json::Value::Object(m.clone()),
                // Some models stringify the argument object; accept it.
                Some(serde_json::Value::String(s)) => serde_json::from_str(s)
                    .unwrap_or(serde_json::Value::Object(Default::default())),
                _ => serde_json::Value::Object(Default::default()),
            };
            calls.push(serde_json::json!({ "name": name, "arguments": arguments }));
        }
    }
    let confidence = v.get("confidence").and_then(|c| c.as_f64()).unwrap_or(0.0);
    serde_json::json!({ "function_calls": calls, "confidence": confidence })
}

/// Classify a prompt through the running llama-server (Minico M2). MUST be
/// called from Rust, not the webview (the engine serves no CORS headers, so
/// WebView2 blocks cross-origin fetch to 127.0.0.1:8941).
#[tauri::command]
pub async fn reflex_classify(
    app: tauri::AppHandle,
    prompt: String,
) -> Result<serde_json::Value, String> {
    let dir = reflex_dir(&app)?;
    // Prefer the on-disk tools schema (kept fresh by the manifest), fall
    // back to the embedded copy compiled into the binary.
    let tools_json = std::fs::read_to_string(tools_path(&dir))
        .unwrap_or_else(|_| EMBEDDED_NARROW_TOOLS.to_string());
    let system = reflex_system_prompt(&tools_json);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let body = serde_json::json!({
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": prompt }
        ],
        "temperature": 0.0,
        "max_tokens": 320,
        // M2-specific: minimal thinking for the latency-critical fast path.
        "chat_template_kwargs": { "reasoning_effort": "low" },
        // Grammar-constrained JSON so the reply is always parseable.
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "reflex_reply",
                "schema": {
                    "type": "object",
                    "properties": {
                        "function_calls": { "type": "array", "items": { "type": "object" } },
                        "confidence": { "type": "number" }
                    },
                    "required": ["function_calls", "confidence"]
                }
            }
        }
    });
    let resp = client
        .post(format!("http://127.0.0.1:{SERVE_PORT}/v1/chat/completions"))
        .header("Content-Type", "application/json")
        .body(serde_json::to_string(&body).map_err(|e| e.to_string())?)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("engine HTTP {}", resp.status()));
    }
    let value = resp.json::<serde_json::Value>().await.map_err(|e| e.to_string())?;
    // With `--reasoning-format auto` (llama-server default) thinking lands in
    // `reasoning_content`; `content` holds the constrained JSON answer.
    let content = value
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .unwrap_or("");
    // Defense against fence wrapping (not expected under the JSON grammar,
    // but a stray ```json would otherwise kill the whole turn).
    let cleaned = content
        .trim()
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    let parsed = serde_json::from_str::<serde_json::Value>(cleaned)
        .unwrap_or(serde_json::json!({ "function_calls": [], "confidence": 0 }));
    Ok(normalize_reflex_reply(&parsed))
}

/// Remove the downloaded engine + weights (Settings -> Local Reflex).
#[tauri::command]
pub fn reflex_remove(app: tauri::AppHandle) -> Result<(), String> {
    let dir = reflex_dir(&app)?;
    stop_engine_sync();
    // Clean up the current Minico M2 artifacts plus the legacy `kai-reflex-v1`
    // and `kai-desktop-v1` cactus-era files from older installs.
    for p in [
        engine_path(&dir),
        model_path(&dir),
        dir.join("kai-reflex-v1-12L.cact"),
        dir.join("kai-desktop-v1-12L.cact"),
        dir.join("cactus.exe"),
        dir.join("cactus"),
        tools_path(&dir),
        manifest_path(&dir),
    ] {
        if p.exists() {
            std::fs::remove_file(p).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

// ── Engine lifecycle ───────────────────────────────────────────────────────

async fn probe_health() -> bool {
    let url = format!("http://127.0.0.1:{SERVE_PORT}/health");
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(800))
        .build()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    match client.get(&url).send().await {
        Ok(r) => r.status().is_success(),
        Err(_) => false,
    }
}

fn spawn_engine_sync(app: &tauri::AppHandle) -> Result<u32, String> {
    let dir = reflex_dir(app)?;
    let engine = engine_path(&dir);
    let model = model_path(&dir);
    let tools = tools_path(&dir);
    for p in [&engine, &model, &tools] {
        if !p.exists() {
            return Err(format!("missing artifact: {}", p.display()));
        }
    }
    // Reap any previous child before replacing the slot.
    stop_engine_sync();

    let mut cmd = std::process::Command::new(&engine);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: headless serve process; avoid flashing a console.
        cmd.creation_flags(0x0800_0000);
    }
    cmd.arg("--model")
        .arg(&model)
        // M2 chat template + reasoning support (per the GGUF repo README).
        .arg("--jinja")
        // Room for the ~3-4k-token system prompt (tool schema) + answer,
        // without paying for M2's full 262k context.
        .arg("--ctx-size")
        .arg("8192")
        // Match the training-time history shape: earlier reasoning stays out.
        .arg("--no-reasoning-preserve")
        .arg("--no-webui")
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg(SERVE_PORT.to_string())
        .current_dir(&dir)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id();
    let mut slot = crate::modules::lock::mutex_lock(&CHILD_PROC);
    *slot = Some(child);
    Ok(pid)
}

fn stop_engine_sync() {
    let mut slot = crate::modules::lock::mutex_lock(&CHILD_PROC);
    if let Some(mut child) = slot.take() {
        // Only signal if still running (avoids touching an already-exited child).
        if matches!(child.try_wait(), Ok(None)) {
            let _ = child.kill();
        }
        let _ = child.wait();
    }
}

/// Ensure the engine is installed and running (no-op when already answering).
/// Serialized by `engine_spawn_lock` so concurrent callers never spawn
/// duplicate processes.
#[tauri::command]
pub async fn reflex_ensure_running(app: tauri::AppHandle) -> Result<ReflexStatus, String> {
    let _spawn_guard = engine_spawn_lock().lock().await;
    let dir = reflex_dir(&app)?;
    let installed = engine_path(&dir).exists()
        && model_path(&dir).exists()
        && tools_path(&dir).exists();
    if !installed {
        return Ok(ReflexStatus {
            installed: false,
            running: false,
            model_name: MODEL_NAME.to_string(),
            version: None,
            latest_version: None,
            update_available: false,
            installing: SETUP_RUNNING.load(Ordering::Acquire),
            port: SERVE_PORT,
        });
    }
    let mut running = probe_health().await;
    if !running {
        spawn_engine_sync(&app)?;
        // Give the engine a moment to bind the port, then confirm.
        for _ in 0..10 {
            tokio::time::sleep(Duration::from_millis(300)).await;
            if probe_health().await {
                running = true;
                break;
            }
        }
    }
    let version = read_manifest_disk(&dir).map(|m| m.version);
    Ok(ReflexStatus {
        installed: true,
        running,
        model_name: MODEL_NAME.to_string(),
        version: version.clone(),
        latest_version: version,
        update_available: false,
        installing: SETUP_RUNNING.load(Ordering::Acquire),
        port: SERVE_PORT,
    })
}

/// App-exit cleanup: wired into lib.rs's run-loop exit hook.
#[allow(dead_code)]
pub fn reflex_shutdown() {
    stop_engine_sync();
}
