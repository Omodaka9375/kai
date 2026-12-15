//! Composer bridge: lets the agent rewrite the user's unsent input text IN
//! PLACE (the AI input field) without submitting it. The command only
//! broadcasts an event to the webview; the composer provider (the single
//! owner of draft state) listens for `composer-set-text` and applies it.
//! Deliberately NO submit path exists here — sending remains user-only.
//!
//! Security posture: text-only, length-capped, no file/process reach. The
//! worst case is overwriting an unsent draft (recoverable by the user).

use tauri::Emitter;

/// Mirrors the frontend MAX_TEXT_INLINE so a tool call can never blow past
/// what the composer would accept anyway.
const MAX_COMPOSER_TEXT: usize = 200_000;

/// Rewrite the text in the user's input field. Does NOT submit.
#[tauri::command]
pub fn composer_set_text(app: tauri::AppHandle, text: String) -> Result<(), String> {
    if text.len() > MAX_COMPOSER_TEXT {
        return Err(format!(
            "text too large for the composer: {} bytes (max {})",
            text.len(),
            MAX_COMPOSER_TEXT
        ));
    }
    app.emit("composer-set-text", text)
        .map_err(|e| e.to_string())
}
