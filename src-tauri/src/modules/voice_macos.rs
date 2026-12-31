//! macOS voice engines, implemented in-process with whisper.cpp and Piper ONNX.
//!
//! The frontend already records 16 kHz mono WAV. Keeping inference in the Rust
//! process avoids the unavailable standalone CLI downloads and the broken macOS
//! Piper binary archive.

use std::io::Cursor;
use std::path::Path;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;

use base64::Engine as _;
#[cfg(target_arch = "aarch64")]
use piper_rs::Piper;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

static WHISPER_CONTEXT: OnceLock<Mutex<Option<(std::path::PathBuf, Arc<WhisperContext>)>>> = OnceLock::new();
static WHISPER_DECODE: Mutex<()> = Mutex::new(());

/// Hard cap on one in-process decode. Mirrors the CLI path's
/// WHISPER_TIMEOUT_SECS (110 s) so the UI gets the same "timed out" error
/// instead of a promise it abandons at its own 120 s guard.
const TRANSCRIBE_TIMEOUT_SECS: u64 = 110;

pub fn transcribe(wav_base64: &str, model_path: &Path) -> Result<String, String> {
    let wav_base64 = wav_base64.to_string();
    let model_path = model_path.to_path_buf();
    // whisper-rs 0.16's abort callback is unsound (it boxes the closure twice
    // and reads it back as the concrete type), so we do not use it. The decode
    // runs on its own thread and we stop WAITING at the deadline: the UI
    // thread is freed and the app stays responsive even if a decode is slow.
    // whisper always terminates on its own (it caps tokens per 30 s window).
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(transcribe_inner(&wav_base64, &model_path));
    });
    match rx.recv_timeout(Duration::from_secs(TRANSCRIBE_TIMEOUT_SECS)) {
        Ok(result) => result,
        Err(_) => Err(format!(
            "local STT timed out after {TRANSCRIBE_TIMEOUT_SECS}s"
        )),
    }
}

fn transcribe_inner(wav_base64: &str, model_path: &Path) -> Result<String, String> {
    let wav = base64::engine::general_purpose::STANDARD
        .decode(wav_base64)
        .map_err(|e| format!("invalid WAV data: {e}"))?;
    let reader =
        hound::WavReader::new(Cursor::new(wav)).map_err(|e| format!("invalid WAV: {e}"))?;
    let spec = reader.spec();
    if spec.sample_rate != 16_000 || spec.channels != 1 || spec.bits_per_sample != 16 {
        return Err("local STT expects 16-bit PCM, 16 kHz mono WAV".into());
    }
    let samples: Vec<i16> = reader
        .into_samples::<i16>()
        .collect::<Result<_, _>>()
        .map_err(|e| format!("invalid WAV samples: {e}"))?;
    if samples.is_empty() {
        return Err("recording is empty".into());
    }
    // 2026-12-30 review: bound the decode input. A pathological WAV (hours of
    // samples) holds WHISPER_DECODE for the whole decode - every later
    // transcription queues behind it. 5 minutes of 16 kHz mono is far past
    // any voice-note use case.
    const MAX_SAMPLES: usize = 16_000 * 300;
    if samples.len() > MAX_SAMPLES {
        return Err("recording is longer than 5 minutes".into());
    }
    let mut audio = vec![0.0_f32; samples.len()];
    whisper_rs::convert_integer_to_float_audio(&samples, &mut audio)
        .map_err(|e| format!("WAV conversion failed: {e}"))?;

    let cache = WHISPER_CONTEXT.get_or_init(|| Mutex::new(None));
    let context = {
        let mut guard = cache.lock().map_err(|_| "whisper model cache poisoned".to_string())?;
        let needs_load = guard
            .as_ref()
            .map(|(path, _)| path != model_path)
            .unwrap_or(true);
        if needs_load {
            let loaded = WhisperContext::new_with_params(
                model_path,
                WhisperContextParameters::default(),
            )
            .map_err(|e| format!("failed to load whisper model: {e}"))?;
            *guard = Some((model_path.to_path_buf(), Arc::new(loaded)));
        }
        guard.as_ref().map(|(_, context)| Arc::clone(context)).expect("whisper context loaded")
    };
    let _decode = WHISPER_DECODE
        .lock()
        .map_err(|_| "whisper decoder lock poisoned".to_string())?;
    let mut state = context
        .create_state()
        .map_err(|e| format!("failed to create whisper state: {e}"))?;
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 0 });
    params.set_language(Some("en"));
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    state
        .full(params, &audio)
        .map_err(|e| format!("whisper transcription failed: {e}"))?;
    let text = state
        .as_iter()
        .map(|segment| segment.to_string())
        .collect::<Vec<_>>()
        .join(" ");
    Ok(text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string())
}

#[cfg(target_arch = "aarch64")]
pub fn synthesize(text: &str, model_path: &Path, config_path: &Path) -> Result<String, String> {
    let mut piper = Piper::new(model_path, config_path)
        .map_err(|e| format!("failed to load Piper voice: {e}"))?;
    let (samples, sample_rate) = piper
        .create(text, false, None, None, None, None)
        .map_err(|e| format!("Piper synthesis failed: {e}"))?;
    if samples.is_empty() {
        return Err("Piper produced no audio".into());
    }
    let wav = encode_wav(&samples, sample_rate);
    Ok(base64::engine::general_purpose::STANDARD.encode(wav))
}

/// Intel macOS has no Piper backend: `piper-rs` pulls `ort-sys`, which ships
/// no prebuilt ONNX Runtime for `x86_64-apple-darwin`, so the crate is only
/// linked on aarch64 (see Cargo.toml). Local TTS stays Apple-Silicon-only.
#[cfg(not(target_arch = "aarch64"))]
pub fn synthesize(_text: &str, _model_path: &Path, _config_path: &Path) -> Result<String, String> {
    Err("local TTS is not available on Intel macOS - use API TTS".into())
}

#[cfg_attr(not(target_arch = "aarch64"), allow(dead_code))]
fn encode_wav(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let data_size = (samples.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_size as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_size).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16_u32.to_le_bytes());
    wav.extend_from_slice(&1_u16.to_le_bytes());
    wav.extend_from_slice(&1_u16.to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    wav.extend_from_slice(&2_u16.to_le_bytes());
    wav.extend_from_slice(&16_u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_size.to_le_bytes());
    for sample in samples {
        let value = sample.clamp(-1.0, 1.0);
        let pcm = if value < 0.0 {
            (value * 32_768.0) as i16
        } else {
            (value * 32_767.0) as i16
        };
        wav.extend_from_slice(&pcm.to_le_bytes());
    }
    wav
}

#[cfg(test)]
mod tests {
    use super::encode_wav;

    #[test]
    fn wav_header_is_pcm_mono() {
        let wav = encode_wav(&[0.0, 1.0, -1.0], 22_050);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[20..22], &1_u16.to_le_bytes());
        assert_eq!(&wav[22..24], &1_u16.to_le_bytes());
        assert_eq!(&wav[24..28], &22_050_u32.to_le_bytes());
        assert_eq!(wav.len(), 50);
    }
}
