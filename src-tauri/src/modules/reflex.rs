//! Local Reflex engine (kai-reflex 1.7B - our LFM3-1.7B tool-classifier
//! fine-tune - served by llama.cpp `llama-server`).
//!
//! Optional user-installed runtime (same contract as `voice.rs`): nothing
//! ships in the installer; the `llama-server` engine binary + the kai-reflex
//! GGUF weights are downloaded on demand into `app_local_data_dir()/reflex/`
//! and spawned as a localhost serve child answering the OpenAI-compatible
//! `POST /v1/chat/completions` endpoint for the pre-LLM fast path
//! (`src/modules/ai/lib/localReflex.ts`).
//!
//! Components in `app_local_data_dir()/reflex/`:
//!   llama-server(.exe)          pinned llama.cpp b13304 CPU build (15-28 MB)
//!   kai-reflex-Q4_K_M.gguf      kai-reflex 1.7B classifier model (1.1 GB)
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
/// release tag).
const ALLOWED_URL_PREFIXES: &[&str] = &[
    "https://github.com/Omodaka9375/kai/releases/",
    "https://github.com/ggml-org/llama.cpp/releases/download/b13304/",
];

/// Shipped model identity (kai-reflex: our LoRA fine-tune of LiquidAI's
/// LFM3-1.7B trained for the strict tool-classifier role; Minco M2 was the
/// previous generation, 2026.12.15-m2).
const MODEL_NAME: &str = "kai-reflex-1.7b";
const DEFAULT_VERSION: &str = "2026.12.21-kai-reflex";

/// Pinned model fallback (served from KAI's own GitHub release if
/// `reflex-manifest.json` isn't fetched or for deterministic defaults).
const DEFAULT_WEIGHTS_URL: &str =
    "https://github.com/Omodaka9375/kai/releases/download/v4.2.4/kai-reflex-Q4_K_M.gguf";
const DEFAULT_WEIGHTS_SHA256: &str =
    "1c90c73f28e62ed7aea970cfcaaeab8cf8b34ea86454d28f341ac05d35571480";
const DEFAULT_WEIGHTS_BYTES: u64 = 1_099_632_928;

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
    dir.join("kai-reflex-Q4_K_M.gguf")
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
    /// Model identifier (`kai-reflex-1.7b`).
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
    // Only a TRUSTED live manifest may drive the update banner: the latest
    // release still carries the stale cactus-era manifest, which previously
    // surfaced a bogus "newer version 2026.11.23-r5" with a dead Update
    // button. A fetched manifest whose engine/weights/tools URLs fail the
    // trust check is treated as unreachable (None => no update advertised).
    let latest = fetch_manifest(Duration::from_secs(3))
        .await
        .ok()
        .filter(|m| {
            matches!(m.resolve_engine(), Ok((ref engine_url, _, _))
                if validate_manifest_url(&m.weights_url).is_ok()
                    && validate_manifest_url(engine_url).is_ok()
                    && m.tools_url
                        .as_ref()
                        .map(|u| validate_manifest_url(u).is_ok())
                        .unwrap_or(true))
        });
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

/// Download the `llama-server` engine + kai-reflex GGUF + tools schema.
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
    // A fetched manifest whose URLs fail the trust check (e.g. a stale
    // cactus-era manifest still attached to the latest release) must NOT
    // hard-fail setup — fall back to the built-in kai-reflex pins.
    let manifest = match fetch_manifest(Duration::from_secs(15)).await {
        Ok(m) => match m.resolve_engine() {
            Ok((engine_url, _, _))
                if validate_manifest_url(&m.weights_url).is_ok()
                    && validate_manifest_url(&engine_url).is_ok()
                    && m.tools_url
                        .as_ref()
                        .map(|u| validate_manifest_url(u).is_ok())
                        .unwrap_or(true) =>
            {
                m
            }
            _ => ReflexManifest::builtin(),
        },
        _ => ReflexManifest::builtin(),
    };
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
            Some("Downloading kai-reflex (1.1 GB, one-time)…"),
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

    emit("done", 1, 1, Some("kai-reflex ready"));
    Ok(())
}

/// Extract `llama-server(.exe)` AND its sibling shared libraries from a
/// downloaded engine archive. The llama.cpp release builds are NOT
/// self-contained on any platform: Linux links against sibling `libggml*.so`
/// with `RUNPATH: $ORIGIN` (verified on the b13304 ubuntu-x64 archive), macOS
/// ships sibling `libggml*.dylib`, and the Windows CPU zip carries a dozen
/// `ggml*.dll`/`llama*.dll` files. Every shared lib must land in the SAME
/// directory as the binary or the spawn fails with a loader error.
fn is_engine_shared_lib(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains(".so") || lower.ends_with(".dylib") || lower.ends_with(".dll")
}

fn extract_engine_from_zip(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("invalid engine zip: {e}"))?;
    let wanted = engine_filename();
    let dir = dest.parent().unwrap_or_else(|| Path::new("."));
    let mut found_binary = false;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let Some(safe_path) = entry.enclosed_name() else {
            continue;
        };
        let Some(name) = safe_path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let is_binary = name.eq_ignore_ascii_case(wanted);
        let is_lib = !is_binary && is_engine_shared_lib(name);
        if !is_binary && !is_lib {
            continue;
        }
        let out_path = if is_binary { dest.to_path_buf() } else { dir.join(name) };
        let part = out_path.with_extension("part");
        let mut out = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        if let Err(e) = std::io::copy(&mut entry, &mut out) {
            drop(out);
            let _ = std::fs::remove_file(&part);
            return Err(e.to_string());
        }
        out.flush().ok();
        drop(out);
        replace_file(&part, &out_path)?;
        if is_binary {
            found_binary = true;
        }
    }
    if !found_binary {
        return Err(format!("engine archive did not contain {wanted}"));
    }
    Ok(())
}

/// Same contract as `extract_engine_from_zip` for the `.tar.gz` archives
/// llama.cpp publishes for macOS/Linux. Versioned libs ride as symlinks
/// (`libggml.so -> libggml.so.1 -> libggml.so.1.2.0`); they are materialized
/// as REAL symlinks on Unix so the loader's soname chain resolves.
fn extract_engine_from_tar_gz(archive_path: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(archive_path).map_err(|e| e.to_string())?;
    let gz = flate2::read::GzDecoder::new(file);
    let mut archive = tar::Archive::new(gz);
    let wanted = engine_filename();
    let dir = dest.parent().unwrap_or_else(|| Path::new("."));
    let mut found_binary = false;
    let entries = archive.entries().map_err(|e| e.to_string())?;
    for entry in entries {
        let mut entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path().map_err(|e| e.to_string())?.to_path_buf();
        let etype = entry.header().entry_type();
        if etype.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let is_binary = name.eq_ignore_ascii_case(wanted);
        let is_lib = !is_binary && is_engine_shared_lib(name);
        if !is_binary && !is_lib {
            continue;
        }
        let out_path = if is_binary { dest.to_path_buf() } else { dir.join(name) };
        if etype.is_symlink() {
            let target = entry
                .link_name()
                .ok()
                .flatten()
                .map(|t| t.as_ref().to_path_buf())
                .unwrap_or_default();
            if target.as_os_str().is_empty() || std::path::Path::new(&target).is_absolute() {
                // No target or an absolute one outside the archive layout:
                // refuse rather than write a dangling/escaping link.
                return Err(format!("unsafe symlink entry in engine archive: {name}"));
            }
            if out_path.exists() || out_path.is_symlink() {
                let _ = std::fs::remove_file(&out_path);
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&target, &out_path)
                    .map_err(|e| format!("symlink {name} -> {}: {e}", target.display()))?;
            }
            #[cfg(not(unix))]
            {
                return Err(format!("symlink entry {name} unsupported on this platform"));
            }
            #[cfg(unix)]
            {
                continue;
            }
        }
        let part = out_path.with_extension("part");
        let mut out = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        if let Err(e) = std::io::copy(&mut entry, &mut out) {
            drop(out);
            let _ = std::fs::remove_file(&part);
            return Err(e.to_string());
        }
        out.flush().ok();
        drop(out);
        replace_file(&part, &out_path)?;
        if is_binary {
            found_binary = true;
        }
    }
    if !found_binary {
        return Err(format!("engine archive did not contain {wanted}"));
    }
    Ok(())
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

/// System prompt turning kai-reflex into a strict tool classifier for the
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
- `confidence` is a sibling TOP-LEVEL key of the JSON object; NEVER put it inside function_calls.\n\
- function_calls contains AT MOST ONE tool call. Every `name` must be copied verbatim from the schema above.\n\
- confidence is a number 0.0-1.0: how certain you are the call is exactly what the user asked.\n\n\
Respond ONLY with a JSON object of the shape \
{{\"function_calls\": [{{\"name\": \"<tool>\", \"arguments\": {{...}}}}], \"confidence\": <number>}}."
    )
}

/// Coerce the model's content into the legacy engine reply shape consumed by
/// `localReflex.ts` (`{function_calls, confidence}`), never failing: any
/// unparseable output becomes a zero-confidence fall-through.
///
/// Live-tested hardening (2026-12-15): the model sometimes stuffs a fake
/// `{"name": "confidence", "arguments": {"value": 1.0}}` entry into
/// function_calls, and may invent argument shapes. Drop any call whose name
/// is not one of the schema tools (the executor would otherwise try to
/// invoke a tool literally named "confidence").
fn normalize_reflex_reply(v: &serde_json::Value, allowed: &[String]) -> serde_json::Value {
    let mut calls: Vec<serde_json::Value> = Vec::new();
    if let Some(arr) = v.get("function_calls").and_then(|c| c.as_array()) {
        for c in arr {
            let Some(name) = c.get("name").and_then(|n| n.as_str()) else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            // Guard against invented/pseudo tool names ("confidence"):
            // only calls whose name matches a schema tool survive.
            if !allowed.is_empty() && !allowed.iter().any(|a| a == name) {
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
            // One short command = one call. Extra entries (observed: a
            // spurious `stop_radio` with empty args) are model noise.
            break;
        }
    }
    let confidence = v.get("confidence").and_then(|c| c.as_f64()).unwrap_or(0.0);
    serde_json::json!({ "function_calls": calls, "confidence": confidence })
}

/// Classify a prompt through the running llama-server (kai-reflex). MUST be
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
        // 30s stays under the user's "that froze" threshold while covering
        // a cold first call (prompt cache still building: ~12s measured on
        // an 8-core CPU box) plus slow machines. With `--reasoning-budget 0`
        // warm calls settle in 1-4s.
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let body = serde_json::json!({
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": prompt }
        ],
        "temperature": 0.0,
        "max_tokens": 512,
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
    let allowed = schema_tool_names(&tools_json);
    Ok(normalize_reflex_reply(&parsed, &allowed))
}

/// Parse the tool names out of the tools schema so normalize can drop
/// invented/pseudo names. Fail-open: empty list disables the guard.
fn schema_tool_names(tools_json: &str) -> Vec<String> {
    serde_json::from_str::<serde_json::Value>(tools_json)
        .ok()
        .and_then(|v| {
            v.as_array().map(|arr| {
                arr.iter()
                    .filter_map(|t| t.get("name").and_then(|n| n.as_str()).map(String::from))
                    .collect()
            })
        })
        .unwrap_or_default()
}

/// Remove the downloaded engine + weights (Settings -> Local Reflex).
#[tauri::command]
pub fn reflex_remove(app: tauri::AppHandle) -> Result<(), String> {
    let dir = reflex_dir(&app)?;
    stop_engine_sync();
    // Clean up the current kai-reflex artifacts plus the legacy Minico M2 GGUF,
    // `kai-reflex-v1`/`kai-desktop-v1` cactus-era files, from older installs.
    for p in [
        engine_path(&dir),
        model_path(&dir),
        dir.join("Minico-M2-1.7B-Q4_K_M.gguf"),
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
    // Sweep the shared libraries extracted next to llama-server (Linux
    // builds link against sibling libggml*/libllama* with RUNPATH $ORIGIN)
    // plus any leftover .part downloads.
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if is_engine_shared_lib(name) || name.ends_with(".part") {
                let _ = std::fs::remove_file(entry.path());
            }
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

/// Heal a STALE on-disk narrow_tools.json: an older install (e.g. the
/// reverted set_input_text schema, 29 entries) would otherwise keep
/// advertising a tool the TS allowlist rejects. Honours a manifest-driven
/// tools file (tools_url set) and leaves it alone; otherwise rewrites the
/// embedded schema whenever it differs. Runs before every engine start so
/// upgrades self-heal with no user action.
fn sync_embedded_tools_if_stale(dir: &Path) {
    let manifest_drives_tools = read_manifest_disk(dir)
        .and_then(|m| m.tools_url)
        .is_some();
    if manifest_drives_tools {
        return;
    }
    let path = tools_path(dir);
    if let Ok(current) = std::fs::read_to_string(&path) {
        if current != EMBEDDED_NARROW_TOOLS {
            let _ = std::fs::write(&path, EMBEDDED_NARROW_TOOLS);
        }
    }
}

fn spawn_engine_sync(app: &tauri::AppHandle) -> Result<u32, String> {
    let dir = reflex_dir(app)?;
    sync_embedded_tools_if_stale(&dir);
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
        // The classifier must answer in a few hundred output tokens. Without
        // this cap M2's thinking loop dominates CPU latency (measured 6-17s
        // per call on an 8-core box, with reasoning=250-885 chars while the
        // finished JSON was already in `content`). 0 = end thinking at once.
        // Same 14/14 classification accuracy measured with the cap on.
        .arg("--reasoning-budget")
        .arg("0")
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
    // Heal a stale tools schema even when the engine is already answering
    // (the engine does not read it - reflex_classify does).
    sync_embedded_tools_if_stale(&dir);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_drops_pseudo_and_unknown_tool_names() {
        // Live-observed failure shape (2026-12-15): the model stuffed a fake
        // {"name": "confidence"} entry into function_calls.
        let raw = serde_json::json!({
            "function_calls": [
                { "name": "set_color_mode", "arguments": { "mode": "dark" } },
                { "name": "confidence", "arguments": { "value": 1.0 } }
            ],
            "confidence": 1.0
        });
        let allowed = vec![
            "set_color_mode".to_string(),
            "play_radio".to_string(),
        ];
        let out = normalize_reflex_reply(&raw, &allowed);
        let calls = out.get("function_calls").unwrap().as_array().unwrap();
        assert_eq!(calls.len(), 1, "pseudo call must be dropped: {out}");
        assert_eq!(calls[0].get("name").unwrap(), "set_color_mode");
        // Unknown names are dropped too (fail-open: empty allowed disables).
        let out2 = normalize_reflex_reply(&raw, &[]);
        // AT MOST ONE: extra entries are model noise, truncated to the first.
        assert_eq!(out2.get("function_calls").unwrap().as_array().unwrap().len(), 1);
        // schema_tool_names parses the real schema.
        let names = schema_tool_names(
            r#"[{"name":"set_color_mode"},{"name":"reminder_list"}]"#,
        );
        assert_eq!(names, vec!["set_color_mode", "reminder_list"]);
    }

    fn write_gzip(path: &Path, payload: &[u8]) {
        let mut out = flate2::write::GzEncoder::new(
            std::fs::File::create(path).unwrap(),
            flate2::Compression::default(),
        );
        out.write_all(payload).unwrap();
        out.finish().unwrap();
    }

    /// Building a tar with a symlink requires the unix header path; use the
    /// tar crate builder so both platforms construct the same archive.
    fn build_tar_with_symlink(dir: &Path, binary_body: &[u8], lib_body: &[u8]) -> PathBuf {
        let tar_path = dir.join("engine.tar");
        let file = std::fs::File::create(&tar_path).unwrap();
        let mut builder = tar::Builder::new(file);
        let mut header = tar::Header::new_gnu();
        header.set_size(lib_body.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        builder
            .append_data(&mut header, "pkg/libggml.so.1.2.0", lib_body)
            .unwrap();
        // Symlink: libggml.so -> libggml.so.1.2.0 (relative target, like the
        // real llama.cpp archive).
        let mut link_header = tar::Header::new_gnu();
        link_header.set_entry_type(tar::EntryType::Symlink);
        link_header.set_size(0);
        link_header.set_mode(0o777);
        link_header
            .set_link_name("libggml.so.1.2.0")
            .unwrap();
        link_header.set_cksum();
        builder
            .append_data(&mut link_header, "pkg/libggml.so", std::io::empty())
            .unwrap();
        let mut bin_header = tar::Header::new_gnu();
        bin_header.set_size(binary_body.len() as u64);
        bin_header.set_mode(0o755);
        bin_header.set_cksum();
        builder
            .append_data(&mut bin_header, "pkg/llama-server", binary_body)
            .unwrap();
        builder.finish().unwrap();
        let gz_path = dir.join("engine.tar.gz");
        let raw = std::fs::read(&tar_path).unwrap();
        write_gzip(&gz_path, &raw);
        tar_path
    }

    #[test]
    fn shared_lib_classifier_matches_all_platform_libs() {
        assert!(is_engine_shared_lib("libggml.so"));
        assert!(is_engine_shared_lib("libggml.so.1"));
        assert!(is_engine_shared_lib("libggml-base.so.1.2.0"));
        assert!(is_engine_shared_lib("libllama.dylib"));
        assert!(is_engine_shared_lib("ggml-base.dll"));
        assert!(is_engine_shared_lib("llama-common.dll"));
        assert!(!is_engine_shared_lib("llama-server"));
        assert!(!is_engine_shared_lib("llama-server.exe"));
        assert!(!is_engine_shared_lib("narrow_tools.json"));
    }

    #[test]
    fn tar_gz_extractor_pulls_binary_libs_and_materializes_symlinks() {
        let dir = std::env::temp_dir().join(format!("kai-reflex-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let binary_body = b"#!/bin/sh\nfake llama-server\n";
        let lib_body = b"fake ggml lib bytes";
        build_tar_with_symlink(&dir, binary_body, lib_body);

        let archive = dir.join("engine.tar.gz");
        let dest = dir.join("llama-server");
        // On Windows the tar.gz path refuses symlink archives (the Windows
        // engine ships as a zip, so this combination never occurs in prod).
        #[cfg(not(unix))]
        {
            let err = extract_engine_from_tar_gz(&archive, &dest)
                .expect_err("non-unix must refuse symlink archives");
            assert!(err.contains("unsupported"), "unexpected error: {err}");
            let _ = std::fs::remove_dir_all(&dir);
        }
        #[cfg(unix)]
        {
            extract_engine_from_tar_gz(&archive, &dest).expect("extraction should succeed");

            assert!(dest.exists(), "binary must be extracted");
            assert_eq!(std::fs::read(&dest).unwrap(), binary_body);
            let lib = dir.join("libggml.so.1.2.0");
            assert!(lib.exists(), "versioned lib must be extracted");
            assert_eq!(std::fs::read(&lib).unwrap(), lib_body);

            // The soname symlink must resolve to the versioned file.
            let link = dir.join("libggml.so");
            assert!(link.is_symlink(), "libggml.so must be a symlink");
            assert_eq!(
                std::fs::read_link(&link).unwrap().to_str().unwrap(),
                "libggml.so.1.2.0"
            );
            assert!(std::fs::read(&link).is_ok(), "symlink must resolve");

            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn tar_gz_extractor_missing_binary_is_an_error() {
        let dir = std::env::temp_dir().join(format!("kai-reflex-nobin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // Archive containing only a lib, no llama-server.
        let tar_path = dir.join("engine.tar");
        let file = std::fs::File::create(&tar_path).unwrap();
        let mut builder = tar::Builder::new(file);
        let mut header = tar::Header::new_gnu();
        let lib_body = b"lib bytes";
        header.set_size(lib_body.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        builder
            .append_data(&mut header, "pkg/libggml.so.1.2.0", &lib_body[..])
            .unwrap();
        builder.finish().unwrap();
        let gz_path = dir.join("engine.tar.gz");
        write_gzip(&gz_path, &std::fs::read(&tar_path).unwrap());

        let dest = dir.join("llama-server");
        let err = extract_engine_from_tar_gz(&gz_path, &dest).expect_err("must fail");
        assert!(err.contains("did not contain"), "unexpected error: {err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_extractor_pulls_binary_and_dlls() {
        let dir = std::env::temp_dir().join(format!("kai-reflex-zip-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let zip_path = dir.join("engine.zip");
        let file = std::fs::File::create(&zip_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts: zip::write::FileOptions<'_, ()> = Default::default();
        zip.start_file(engine_filename(), opts).unwrap();
        zip.write_all(b"fake exe").unwrap();
        zip.start_file("ggml-base.dll", opts).unwrap();
        zip.write_all(b"fake dll").unwrap();
        zip.start_file("README.txt", opts).unwrap();
        zip.write_all(b"ignored").unwrap();
        zip.finish().unwrap();

        let dest = dir.join(engine_filename());
        extract_engine_from_zip(&zip_path, &dest).expect("extraction should succeed");
        assert!(dest.exists());
        assert!(dir.join("ggml-base.dll").exists(), "sibling DLL must be extracted");
        assert!(!dir.join("README.txt").exists(), "non-engine files must be skipped");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_narrow_tools_json_is_healed_from_the_embedded_schema() {
        // 2026-12-21: an older install carried a 29-tool schema (the reverted
        // set_input_text entry) that the TS allowlist rejects. The engine
        // start must rewrite the stale file to the embedded schema.
        let dir = std::env::temp_dir().join(format!("kai-reflex-stale-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let stale = "[\n  {\n    \"name\": \"set_input_text\"\n  }\n]\n";
        std::fs::write(tools_path(&dir), stale).unwrap();
        sync_embedded_tools_if_stale(&dir);
        assert_eq!(
            std::fs::read_to_string(tools_path(&dir)).unwrap(),
            EMBEDDED_NARROW_TOOLS,
            "stale tools file must be replaced by the embedded schema"
        );

        // A manifest-driven tools file (tools_url set) is left alone.
        std::fs::write(tools_path(&dir), stale).unwrap();
        let mut m = ReflexManifest::builtin();
        m.tools_url = Some("https://github.com/Omodaka9375/kai/releases/x.json".into());
        std::fs::write(manifest_path(&dir), serde_json::to_string(&m).unwrap()).unwrap();
        sync_embedded_tools_if_stale(&dir);
        assert_eq!(
            std::fs::read_to_string(tools_path(&dir)).unwrap(),
            stale,
            "manifest-driven tools file must not be overwritten"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
