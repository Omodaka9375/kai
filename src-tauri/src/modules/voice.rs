//! Local voice engines (Layer: optional user-installed tooling).
//!
//! STT: Windows/Linux shell out to whisper.cpp (`whisper-cli`), the official
//! prebuilt CPU/AVX2 binary from the ggml-org release, with a quantized GGML
//! model. macOS has no standalone CLI bundle upstream, so it runs whisper.cpp
//! IN-PROCESS via `whisper-rs` (see `voice_macos.rs`).
//!
//! TTS: Windows/Linux run the Piper binary (rhasspy v1.2.0, MIT) — binary +
//! espeak-ng data + one voice `.onnx`. macOS's Piper tarballs are broken
//! upstream (missing `libonnxruntime.dylib`), so it runs the SAME voice files
//! through `piper-rs` in-process (ONNX Runtime + espeak-ng built in).
//!
//! Everything downloads ON DEMAND into `app_local_data_dir()/voice/{stt,tts}` —
//! nothing ships in the installer. The download pattern mirrors the sandbox
//! distro (wsl.rs): stream to a `.part` file with progress over a Channel,
//! then extract.
//!
//! Fail-safe contract (same as radio): every command degrades to a clean
//! error state; nothing here can hang or crash the app. The frontend decides
//! what "unavailable" means (fall back to API/Browser STT, disable TTS).

#[cfg(any(windows, target_os = "linux"))]
use std::io::Read;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

// The base64 trait is only used inside the win/linux engine bodies; macOS
// decodes/encodes in voice_macos.rs instead.
#[cfg(any(windows, target_os = "linux"))]
use base64::Engine;
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::Manager;

// ── Pinned artifacts ────────────────────────────────────────────────────────

/// whisper.cpp prebuilt CPU binaries.
/// b5454 = nightly that carries whisper-cli + ggml libs.
/// Windows/Linux only — macOS runs whisper.cpp in-process (voice_macos.rs).
#[cfg(windows)]
const WHISPER_BIN_URL: &str =
    "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-x64.zip";
#[cfg(target_os = "linux")]
const WHISPER_BIN_URL: &str =
    "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-ubuntu-x64.tar.gz";

/// Piper 1.2.0 (last rhasspy release; MIT). Windows/Linux only — the macOS
/// tarballs are broken upstream (libonnxruntime.dylib is missing), so macOS
/// runs the same voice files through piper-rs in-process.
#[cfg(windows)]
const PIPER_BIN_URL: &str =
    "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip";
#[cfg(target_os = "linux")]
const PIPER_BIN_URL: &str =
    "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz";

/// Quantized whisper models on the ggerganov HF repo (verified sizes:
/// tiny.en 32MB, base.en 59.7MB, small.en 190MB).
pub const STT_MODELS: &[(&str, &str, u64)] = &[
    (
        "tiny.en",
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en-q5_1.bin",
        32_166_155,
    ),
    (
        "base.en",
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en-q5_1.bin",
        59_721_011,
    ),
    (
        "small.en",
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en-q5_1.bin",
        190_098_681,
    ),
];

/// Piper voices (en_US; verified: lessac-medium 63.2MB, amy-low 63.1MB).
/// Each voice needs `<id>.onnx` + `<id>.onnx.json` (the .json is tiny).
pub const TTS_VOICES: &[(&str, &str, u64)] = &[
    (
        "en_US-lessac-medium",
        "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx",
        63_201_294,
    ),
    (
        "en_US-amy-low",
        "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/amy/low/en_US-amy-low.onnx",
        63_104_526,
    ),
];

/// Optional Silero VAD (885KB) — improves segmentation on longer clips.
#[cfg(any(windows, target_os = "linux"))]
const SILERO_URL: &str =
    "https://huggingface.co/ggml-org/silero-v5.1.2/resolve/main/ggml-silero-v5.1.2.bin";

static SETUP_RUNNING: AtomicBool = AtomicBool::new(false);

/// Hard cap on one whisper-cli decode. Sits just BELOW the frontend's 120 s
/// `withTimeout` so the kill fires first and the user gets a real error
/// ("timed out ... killed") instead of a promise the UI abandoned while the
/// child kept running. A 1-2 minute dictation on the small.en model finishes
/// well inside this.
#[cfg(any(windows, target_os = "linux"))]
const WHISPER_TIMEOUT_SECS: u64 = 110;

fn voice_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("voice"))
}

fn stt_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(voice_dir(app)?.join("stt"))
}

fn tts_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(voice_dir(app)?.join("tts"))
}

fn model_path(dir: &Path, model: &str) -> PathBuf {
    dir.join(format!("ggml-{model}.bin"))
}

fn voice_paths(dir: &Path, voice: &str) -> (PathBuf, PathBuf) {
    let base = dir.join(voice);
    (
        base.with_extension("onnx"),
        format!("{}.onnx.json", base.display()).into(),
    )
}

/// macOS runs the voice through piper-rs, which needs BOTH the ONNX model and
/// its JSON config — a voice with only the model cannot be synthesized.
/// Apple Silicon ONLY: `piper-rs` pulls `ort-sys` (ONNX Runtime), which ships
/// no prebuilt binaries for `x86_64-apple-darwin` (see Cargo.toml), so Intel
/// macOS has no local TTS backend at all.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
fn voice_ready(dir: &Path, voice: &str) -> bool {
    let (onnx, json) = voice_paths(dir, voice);
    onnx.exists() && json.exists()
}

#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
fn voice_ready(_dir: &Path, _voice: &str) -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
fn whisper_cli_path(dir: &Path) -> PathBuf {
    // The win zip extracts to whisper/Release/whisper-cli.exe; we FLATTEN at
    // extract time into stt/ so this is just stt/whisper-cli(.exe).
    #[cfg(windows)]
    return dir.join("whisper-cli.exe");
    #[cfg(not(windows))]
    dir.join("whisper-cli")
}

#[cfg(not(target_os = "macos"))]
fn piper_path(dir: &Path) -> PathBuf {
    // Flattened at extract time into tts/.
    #[cfg(windows)]
    return dir.join("piper.exe");
    #[cfg(not(windows))]
    dir.join("piper")
}

// ── Status ─────────────────────────────────────────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatus {
    pub stt_installed: bool,
    pub tts_installed: bool,
    pub stt_model: Option<String>,
    /// First installed TTS voice (legacy single-field view).
    pub tts_voice: Option<String>,
    /// Every voice currently on disk. The UI must check membership here —
    /// a `find`-first report made the second-installed voice show "Install"
    /// forever, and the runtime used it too (picked Amy, heard Lessac).
    pub tts_voices: Vec<String>,
}

#[tauri::command]
pub fn voice_status(app: tauri::AppHandle) -> Result<VoiceStatus, String> {
    let stt = stt_dir(&app)?;
    let tts = tts_dir(&app)?;
    let stt_installed = {
        #[cfg(target_os = "macos")]
        {
            STT_MODELS
                .iter()
                .any(|(name, _, _)| model_path(&stt, name).exists())
        }
        #[cfg(not(target_os = "macos"))]
        {
            whisper_cli_path(&stt).exists()
        }
    };
    let tts_installed = {
        #[cfg(target_os = "macos")]
        {
            TTS_VOICES
                .iter()
                .any(|(name, _, _)| voice_ready(&tts, name))
        }
        #[cfg(not(target_os = "macos"))]
        {
            piper_path(&tts).exists()
        }
    };
    let stt_model = STT_MODELS
        .iter()
        .find(|(name, _, _)| model_path(&stt, name).exists())
        .map(|(name, _, _)| name.to_string());
    let installed_voices: Vec<String> = TTS_VOICES
        .iter()
        .filter(|(name, _, _)| {
            #[cfg(target_os = "macos")]
            {
                voice_ready(&tts, name)
            }
            #[cfg(not(target_os = "macos"))]
            {
                voice_paths(&tts, name).0.exists()
            }
        })
        .map(|(name, _, _)| name.to_string())
        .collect();
    let first = installed_voices.first().cloned();
    Ok(VoiceStatus {
        stt_installed,
        tts_installed,
        stt_model,
        tts_voice: first,
        tts_voices: installed_voices,
    })
}

// ── Download with progress ────────────────────────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSetupEvent {
    pub phase: String,
    pub downloaded: u64,
    pub total: u64,
    pub message: Option<String>,
}

async fn download_with_progress(
    url: &str,
    dest: &Path,
    on_event: &Channel<VoiceSetupEvent>,
    phase: &str,
) -> Result<u64, String> {
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = (url, dest, on_event, phase);
        unreachable!()
    }
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(600))
            .build()
            .map_err(|e| e.to_string())?;
        let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!(
                "download failed: HTTP {} from {url}",
                resp.status()
            ));
        }
        let total = resp.content_length().unwrap_or(0);
        use futures_util::StreamExt;
        let mut file = std::fs::File::create(dest).map_err(|e| e.to_string())?;
        let mut downloaded: u64 = 0;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| e.to_string())?;
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            downloaded += chunk.len() as u64;
            let _ = on_event.send(VoiceSetupEvent {
                phase: phase.to_string(),
                downloaded,
                total,
                message: None,
            });
        }
        file.flush().map_err(|e| e.to_string())?;
        Ok(downloaded)
    }
}

/// Download to `<dest>.part`, then rename into place. A `.part` name is the
/// one `sweep_stale_voice_parts` cleans at boot, and the atomic rename keeps a
/// half-downloaded model/voice from ever reading as installed (macOS loads
/// these files directly — a truncated .bin fails at inference time, not here).
async fn download_atomic(
    url: &str,
    dest: &Path,
    on_event: &Channel<VoiceSetupEvent>,
    phase: &str,
    expected_size: Option<u64>,
) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut part = dest.as_os_str().to_os_string();
    part.push(".part");
    let part = PathBuf::from(part);
    let downloaded = download_with_progress(url, &part, on_event, phase).await;
    let size = match downloaded {
        Ok(size) => size,
        Err(err) => {
            let _ = std::fs::remove_file(&part);
            return Err(err);
        }
    };
    if let Some(expected) = expected_size {
        if size != expected {
            let _ = std::fs::remove_file(&part);
            return Err(format!(
                "download size mismatch: expected {expected} bytes, got {size}"
            ));
        }
    }
    std::fs::rename(&part, dest).map_err(|e| e.to_string())
}

/// Extract a .zip, flattening nested `whisper/Release/` or `piper/piper/`
/// prefixes, keeping only the files the engines need.
#[cfg(windows)]
fn extract_zip_flat(zip_path: &Path, dest: &Path, keep: &[&str]) -> Result<(), String> {
    let f = std::fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(f).map_err(|e| e.to_string())?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().replace('\\', "/");
        let file_name = name.rsplit('/').next().unwrap_or("").to_string();
        // Keep by name/extension (win zips carry many test exes we don't want).
        // NOTE: espeak-ng-data must match on the FULL path — the basename
        // ("en_dict") never contains the prefix.
        let keep_it = keep.iter().any(|k| file_name == *k)
            || file_name.ends_with(".dll")
            || name.contains("espeak-ng-data/");
        if !keep_it {
            continue;
        }
        let out_path = if name.contains("espeak-ng-data/") {
            // Preserve the espeak-ng-data/ tree structure relative to the dir.
            let idx = name.find("espeak-ng-data/").unwrap_or(0);
            dest.join(&name[idx..])
        } else {
            dest.join(&file_name)
        };
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = std::fs::File::create(&out_path).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Extract a .tar.gz (linux piper / linux whisper). Handles the real-world
/// layouts: versioned shared libs (libwhisper.so.1.9.5) + their unversioned
/// SYMLINKS, the espeak-ng-data tree, and exec bits for engine binaries.
#[cfg(target_os = "linux")]
fn extract_tgz(tgz_path: &Path, dest: &Path, bins: &[&str]) -> Result<(), String> {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let f = std::fs::File::open(tgz_path).map_err(|e| e.to_string())?;
    let gz = flate2::read::GzDecoder::new(f);
    let mut archive = tar::Archive::new(gz);
    for entry in archive.entries().map_err(|e| e.to_string())? {
        let mut entry = entry.map_err(|e| e.to_string())?;
        let is_dir = entry.header().entry_type().is_dir();
        let name = entry
            .path()
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        let file_name = name.rsplit('/').next().unwrap_or("").to_string();
        // Keep: engine binaries, shared libs (incl. versioned .so.N.N and
        // their symlink names), and the espeak-ng-data tree. Skip dirs,
        // test/bench binaries, .dSYM debug bundles, pkgconfig.
        let keep_it = !is_dir
            && (bins.contains(&file_name.as_str())
                || (file_name.starts_with("lib") && file_name.contains(".so"))
                || name.contains("espeak-ng-data/"));
        if !keep_it {
            continue;
        }
        let out_path = if let Some(idx) = name.find("espeak-ng-data/") {
            dest.join(&name[idx..])
        } else {
            dest.join(&file_name)
        };
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        // Symlinks (e.g. libwhisper.so -> libwhisper.so.1): recreate, don't
        // copy — a copied symlink is an empty file and breaks the loader.
        let link = entry
            .link_name()
            .ok()
            .flatten()
            .map(|p| p.to_string_lossy().to_string());
        if let Some(target) = link {
            let _ = std::fs::remove_file(&out_path);
            symlink(&target, &out_path).map_err(|e| e.to_string())?;
            continue;
        }
        let mut out = std::fs::File::create(&out_path).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        // Engine binaries need the exec bit (tar mode doesn't survive our
        // manual copy — files default to 0644 under umask).
        if bins.contains(&file_name.as_str()) {
            std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

// ── Setup commands ────────────────────────────────────────────────────────

/// Install the whisper.cpp binary + a chosen model (+ optional Silero VAD).
#[tauri::command]
pub async fn voice_setup_stt(
    app: tauri::AppHandle,
    model: String,
    on_event: Channel<VoiceSetupEvent>,
) -> Result<(), String> {
    if SETUP_RUNNING.swap(true, Ordering::SeqCst) {
        return Err("voice setup already in progress".into());
    }
    let result = setup_stt_inner(&app, &model, &on_event).await;
    SETUP_RUNNING.store(false, Ordering::SeqCst);
    result
}

async fn setup_stt_inner(
    app: &tauri::AppHandle,
    model: &str,
    on_event: &Channel<VoiceSetupEvent>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let (_, url, size) = STT_MODELS
            .iter()
            .find(|(name, _, _)| name == &model)
            .ok_or_else(|| format!("unknown model \"{model}\""))?;
        let dir = stt_dir(app)?;
        let mpath = model_path(&dir, model);
        if !mpath.exists() {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let _ = on_event.send(VoiceSetupEvent {
                phase: "stt-model".into(),
                downloaded: 0,
                total: *size,
                message: Some(format!("downloading {model} model…")),
            });
            download_atomic(url, &mpath, on_event, "stt-model", Some(*size)).await?;
        }
        let _ = on_event.send(VoiceSetupEvent {
            phase: "done".into(),
            downloaded: 0,
            total: 0,
            message: Some("local STT ready (whisper.cpp with Metal)".into()),
        });
        Ok(())
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        let (_, url, size) = STT_MODELS
            .iter()
            .find(|(n, _, _)| n == &model)
            .ok_or_else(|| format!("unknown model \"{model}\""))?;
        let dir = stt_dir(app)?;
        let tmp = dir.join("download.part");

        // 1. Binary (skip if present).
        if !whisper_cli_path(&dir).exists() {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let _ = on_event.send(VoiceSetupEvent {
                phase: "stt-bin".into(),
                downloaded: 0,
                total: 0,
                message: Some("downloading whisper.cpp…".into()),
            });
            download_with_progress(WHISPER_BIN_URL, &tmp, on_event, "stt-bin").await?;
            #[cfg(windows)]
            extract_zip_flat(
                &tmp,
                &dir,
                &["whisper-cli.exe", "ggml.dll", "whisper.dll", "SDL2.dll"],
            )?;
            #[cfg(target_os = "linux")]
            extract_tgz(&tmp, &dir, &["whisper-cli"])?;
            let _ = std::fs::remove_file(&tmp);
        }

        // 2. Model.
        let mpath = model_path(&dir, model);
        if !mpath.exists() {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let _ = on_event.send(VoiceSetupEvent {
                phase: "stt-model".into(),
                downloaded: 0,
                total: *size,
                message: Some(format!("downloading {model} model…")),
            });
            download_atomic(url, &mpath, on_event, "stt-model", Some(*size)).await?;
        }

        // 3. Silero VAD (tiny, 885KB — always install; improves segmentation).
        let vad = dir.join("ggml-silero-v5.1.2.bin");
        if !vad.exists() {
            let _ = download_atomic(SILERO_URL, &vad, on_event, "stt-vad", None).await;
        }

        let _ = on_event.send(VoiceSetupEvent {
            phase: "done".into(),
            downloaded: 0,
            total: 0,
            message: Some("local STT ready".into()),
        });
        Ok(())
    }
}

/// Install Piper + a chosen voice.
#[tauri::command]
pub async fn voice_setup_tts(
    app: tauri::AppHandle,
    voice: String,
    on_event: Channel<VoiceSetupEvent>,
) -> Result<(), String> {
    if SETUP_RUNNING.swap(true, Ordering::SeqCst) {
        return Err("voice setup already in progress".into());
    }
    let result = setup_tts_inner(&app, &voice, &on_event).await;
    SETUP_RUNNING.store(false, Ordering::SeqCst);
    result
}

async fn setup_tts_inner(
    app: &tauri::AppHandle,
    voice: &str,
    on_event: &Channel<VoiceSetupEvent>,
) -> Result<(), String> {
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        let _ = (app, voice, on_event);
        return Err("local TTS is not available on Intel macOS - use API TTS".into());
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        let (_, url, size) = TTS_VOICES
            .iter()
            .find(|(name, _, _)| name == &voice)
            .ok_or_else(|| format!("unknown voice \"{voice}\""))?;
        let dir = tts_dir(app)?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let (vonnx, vjson) = voice_paths(&dir, voice);
        if !vonnx.exists() {
            let _ = on_event.send(VoiceSetupEvent {
                phase: "tts-voice".into(),
                downloaded: 0,
                total: *size,
                message: Some(format!("downloading {voice} voice…")),
            });
            download_atomic(url, &vonnx, on_event, "tts-voice", Some(*size)).await?;
        }
        let json_url = format!("{url}.json");
        if !vjson.exists() {
            download_atomic(&json_url, &vjson, on_event, "tts-voice-json", None).await?;
        }
        let _ = on_event.send(VoiceSetupEvent {
            phase: "done".into(),
            downloaded: 0,
            total: 0,
            message: Some("local TTS ready (Piper with ONNX Runtime)".into()),
        });
        Ok(())
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        let (_, url, size) = TTS_VOICES
            .iter()
            .find(|(n, _, _)| n == &voice)
            .ok_or_else(|| format!("unknown voice \"{voice}\""))?;
        let dir = tts_dir(app)?;
        let tmp = dir.join("download.part");

        // 1. Binary + espeak data (skip if present).
        if !piper_path(&dir).exists() {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let _ = on_event.send(VoiceSetupEvent {
                phase: "tts-bin".into(),
                downloaded: 0,
                total: 0,
                message: Some("downloading Piper…".into()),
            });
            download_with_progress(PIPER_BIN_URL, &tmp, on_event, "tts-bin").await?;
            #[cfg(windows)]
            extract_zip_flat(
                &tmp,
                &dir,
                &[
                    "piper.exe",
                    "espeak-ng.dll",
                    "onnxruntime.dll",
                    "onnxruntime_providers_shared.dll",
                    "piper_phonemize.dll",
                    "libtashkeel_model.ort",
                ],
            )?;
            #[cfg(target_os = "linux")]
            extract_tgz(&tmp, &dir, &["piper"])?;
            let _ = std::fs::remove_file(&tmp);
        }

        // 2. Voice (onnx + onnx.json).
        let (vonnx, vjson) = voice_paths(&dir, voice);
        if !vonnx.exists() {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let _ = on_event.send(VoiceSetupEvent {
                phase: "tts-voice".into(),
                downloaded: 0,
                total: *size,
                message: Some(format!("downloading {voice} voice…")),
            });
            download_atomic(url, &vonnx, on_event, "tts-voice", Some(*size)).await?;
        }
        let json_url = format!("{url}.json");
        if !vjson.exists() {
            let _ = download_atomic(&json_url, &vjson, on_event, "tts-voice-json", None).await;
        }

        let _ = on_event.send(VoiceSetupEvent {
            phase: "done".into(),
            downloaded: 0,
            total: 0,
            message: Some("local TTS ready".into()),
        });
        Ok(())
    }
}

/// Remove both engines and all models (~150MB freed).
#[tauri::command]
pub fn voice_remove_local(app: tauri::AppHandle) -> Result<(), String> {
    let dir = voice_dir(&app)?;
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── Runtime: transcribe / synthesize ──────────────────────────────────────

/// Transcribe WAV bytes. `audio_base64` is raw WAV (16-bit PCM 16kHz mono —
/// the frontend records this format). Windows/Linux shell out to whisper-cli
/// (-nt for plain stdout); macOS runs whisper.cpp in-process.
#[tauri::command]
pub async fn voice_transcribe(
    app: tauri::AppHandle,
    audio_base64: String,
) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        let dir = stt_dir(&app)?;
        let model = STT_MODELS
            .iter()
            .find(|(name, _, _)| model_path(&dir, name).exists())
            .map(|(name, _, _)| name)
            .ok_or_else(|| "no whisper model installed".to_string())?;
        let path = model_path(&dir, model);
        tokio::task::spawn_blocking(move || super::voice_macos::transcribe(&audio_base64, &path))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        let dir = stt_dir(&app)?;
        let cli = whisper_cli_path(&dir);
        if !cli.exists() {
            return Err("local STT not installed — run setup in Settings → Voice".into());
        }
        let model = STT_MODELS
            .iter()
            .find(|(n, _, _)| model_path(&dir, n).exists())
            .map(|(n, _, _)| n.to_string())
            .ok_or_else(|| "no whisper model installed".to_string())?;
        let mpath = model_path(&dir, &model);
        let vad = dir.join("ggml-silero-v5.1.2.bin");

        let bytes = base64::engine::general_purpose::STANDARD
            .decode(audio_base64.as_bytes())
            .map_err(|e| format!("bad audio base64: {e}"))?;

        // Write the WAV to a temp file instead of piping to stdin: whisper-cli
        // b5454's stdin path is broken on Windows — it reads the bytes but the
        // transcript never reaches stdout (unless -of is also passed). File
        // input transcribes correctly (verified end-to-end).
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_wav =
            std::env::temp_dir().join(format!("kai-stt-{}-{nanos}.wav", std::process::id()));
        std::fs::write(&tmp_wav, &bytes).map_err(|e| format!("temp wav write: {e}"))?;

        let mut cmd = std::process::Command::new(&cli);
        cmd.arg("-m")
            .arg(&mpath)
            .arg("-nt") // no timestamps on stdout
            .arg("-np") // no prints (loading bar)
            .arg("-l")
            .arg("en")
            .arg("-f")
            .arg(&tmp_wav); // file input (stdin path is broken, see above)
                            // VAD improves long-clip segmentation (whisper.cpp ≥1.9, verified flags:
                            // --vad + --vad-model).
        if vad.exists() {
            cmd.arg("--vad").arg("--vad-model").arg(&vad);
        }
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }

        let run = tokio::task::spawn_blocking(move || -> Result<String, String> {
            let result = (|| -> Result<String, String> {
                let mut child = cmd.spawn().map_err(|e| format!("spawn whisper-cli: {e}"))?;
                // Drain BOTH pipes on reader threads so a chatty stderr can never
                // block the child while we poll for exit (the classic pipe
                // deadlock of "wait without reading").
                let mut out_pipe = child.stdout.take();
                let mut err_pipe = child.stderr.take();
                let out_thread = std::thread::spawn(move || {
                    let mut buf = Vec::new();
                    if let Some(p) = out_pipe.as_mut() {
                        let _ = p.read_to_end(&mut buf);
                    }
                    buf
                });
                let err_thread = std::thread::spawn(move || {
                    let mut buf = Vec::new();
                    if let Some(p) = err_pipe.as_mut() {
                        let _ = p.read_to_end(&mut buf);
                    }
                    buf
                });
                // WHISPER TIMEOUT (2026-12-24): wait_with_output() had no deadline.
                // A runaway decode kept the child + this blocking thread alive
                // forever (the frontend gave up at 120 s but the process leaked and
                // the temp WAV stayed on disk). Poll with a hard cap, then KILL the
                // child so the threads unwind and the file is removed.
                let deadline =
                    std::time::Instant::now() + Duration::from_secs(WHISPER_TIMEOUT_SECS);
                let status = loop {
                    match child
                        .try_wait()
                        .map_err(|e| format!("whisper-cli wait: {e}"))?
                    {
                        Some(st) => break st,
                        None => {
                            if std::time::Instant::now() >= deadline {
                                let _ = child.kill();
                                let _ = child.wait();
                                return Err(format!(
                                    "whisper-cli timed out after {WHISPER_TIMEOUT_SECS}s (killed)"
                                ));
                            }
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                };
                let out_bytes = out_thread.join().unwrap_or_default();
                let err_bytes = err_thread.join().unwrap_or_default();
                if !status.success() {
                    let err = String::from_utf8_lossy(&err_bytes);
                    return Err(format!(
                        "whisper-cli failed: {}",
                        err.trim().chars().take(400).collect::<String>()
                    ));
                }
                Ok(String::from_utf8_lossy(&out_bytes).trim().to_string())
            })();
            let _ = std::fs::remove_file(&tmp_wav);
            result
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(run)
    }
}

/// Synthesize speech with Piper (binary on Windows/Linux, `piper-rs` on macOS).
/// Returns WAV bytes (base64) for the frontend to play via a blob URL.
#[tauri::command]
pub async fn voice_tts(
    app: tauri::AppHandle,
    text: String,
    // Param name MUST stay `voice` — the frontend invoke passes the key
    // `voice`, and Tauri's camelCase→snake_case conversion only maps
    // voiceArg→voice_arg, never voice→voice_arg. A name mismatch here is
    // SILENT: Option falls back to None and the first installed voice plays
    // regardless of the user's selection (the Amy/Lessac bug).
    voice: Option<String>,
) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        let dir = tts_dir(&app)?;
        let installed: Vec<String> = TTS_VOICES
            .iter()
            .filter(|(name, _, _)| voice_ready(&dir, name))
            .map(|(name, _, _)| name.to_string())
            .collect();
        let selected = match voice.as_deref() {
            Some(name) if installed.iter().any(|item| item == name) => name.to_string(),
            _ => installed
                .first()
                .cloned()
                .ok_or_else(|| "no piper voice installed".to_string())?,
        };
        let (vonnx, vjson) = voice_paths(&dir, &selected);
        tokio::task::spawn_blocking(move || super::voice_macos::synthesize(&text, &vonnx, &vjson))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        let dir = tts_dir(&app)?;
        let piper = piper_path(&dir);
        if !piper.exists() {
            return Err("local TTS not installed — run setup in Settings → Voice".into());
        }
        // Honor the caller's requested voice when it is actually installed.
        // (Previously this picked the FIRST installed voice regardless of the
        // user's selection — picking Amy with Lessac also on disk played Lessac.)
        let installed: Vec<String> = TTS_VOICES
            .iter()
            .filter(|(n, _, _)| voice_paths(&dir, n).0.exists())
            .map(|(n, _, _)| n.to_string())
            .collect();
        let selected = match voice.as_deref() {
            Some(v) if installed.iter().any(|i| i == v) => v.to_string(),
            _ => installed
                .first()
                .cloned()
                .ok_or_else(|| "no piper voice installed".to_string())?,
        };
        let (vonnx, _) = voice_paths(&dir, &selected);
        let espeak = dir.join("espeak-ng-data");

        // Piper must write to a real FILE, not stdout: on Windows its `-f -`
        // stdout stream is opened in text mode and every 0x0A byte becomes
        // 0x0D 0x0A — the WAV arrives as full-scale static. Same text to `-f
        // <file>` transcribes perfectly through whisper (verified).
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_out =
            std::env::temp_dir().join(format!("kai-tts-{}-{nanos}.wav", std::process::id()));

        let mut cmd = std::process::Command::new(&piper);
        cmd.arg("--model")
            .arg(&vonnx)
            .arg("--espeak_data")
            .arg(&espeak)
            .arg("-q")
            .arg("-f")
            .arg(&tmp_out);
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }

        let run = tokio::task::spawn_blocking(move || -> Result<String, String> {
            use std::io::Write as _;
            let result = (|| -> Result<String, String> {
                let mut child = cmd.spawn().map_err(|e| format!("spawn piper: {e}"))?;
                {
                    let mut stdin = child.stdin.take().ok_or("no stdin")?;
                    let _ = stdin.write_all(text.as_bytes());
                }
                let out = child
                    .wait_with_output()
                    .map_err(|e| format!("piper run: {e}"))?;
                if !out.status.success() {
                    let err = String::from_utf8_lossy(&out.stderr);
                    return Err(format!(
                        "piper failed: {}",
                        err.trim().chars().take(400).collect::<String>()
                    ));
                }
                let wav =
                    std::fs::read(&tmp_out).map_err(|e| format!("piper output missing: {e}"))?;
                Ok(base64::engine::general_purpose::STANDARD.encode(&wav))
            })();
            let _ = std::fs::remove_file(&tmp_out);
            result
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(run)
    }
}

/// Sweep stale download .part files (crash leftovers) at boot. Public so
/// lib.rs setup calls it; no-op when the dir doesn't exist.
pub fn sweep_stale_voice_parts(app: &tauri::AppHandle) {
    let Ok(dir) = voice_dir(app) else { return };
    for sub in [dir.join("stt"), dir.join("tts")] {
        for entry in std::fs::read_dir(&sub).into_iter().flatten().flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("part") {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}
