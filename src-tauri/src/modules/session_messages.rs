//! Per-session message blobs on disk, outside the `kai-sessions-<hash>.json`
//! stores.
//!
//! Why (2026-12-24 freeze): every session's `messages:<id>` blob lived as one
//! key in the project's shared JSON store. `tauri-plugin-store` rewrites the
//! WHOLE store file on every `save()` (serialize the entire map + `fs::write`),
//! and a project with 50 sessions hit 20-53 MB. Background projects streaming
//! in Workspaces triggered a full rewrite every ~300 ms each - with several
//! projects running, the IPC worker threads were permanently busy and the app
//! stalled ("KAI not responding"). One file per session means a persist writes
//! only that session's bytes, and the shared store stays a few KB (session
//! meta list + activeId).
//!
//! One file per session: `<app_local_data_dir>/session-messages/<id>.json`.
//! Writes are atomic (temp file + rename) so a crash mid-write cannot leave a
//! truncated transcript. Size cap is enforced here as a backstop; the frontend
//! already trims to 512 KB per session before calling.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use tauri::Manager;

/// Backstop cap for one session blob (the frontend trims to 512 KB first).
const MAX_BLOB_BYTES: usize = 8 * 1024 * 1024;

/// Monotonic counter for unique temp-file names. A FIXED temp name per session
/// was the bug (2026-12-24 "rename ... os error 2"): two overlapping flushes of
/// the same session (a debounced persist racing a hydrate or a merge) wrote the
/// same `<id>.json.tmp`; the first rename consumed it and the second found it
/// gone. Each write now gets its own temp file.
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Per-session write locks: overlapping writes of the SAME session are
/// serialized (no interleaved write+rename, no lost update); different
/// sessions stay parallel.
static WRITE_LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn session_lock(path: &Path) -> Arc<Mutex<()>> {
    let mut map = WRITE_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    let lock = map
        .entry(path.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone();
    // 2026-12-30 review: entries are never removed, so deleted sessions leak
    // one empty Mutex each, forever. Sweep when the map grows large: an
    // entry is only reachable from this lookup and the Arc clones held by
    // live callers, so strong_count > 1 means "in use - keep".
    if map.len() > 512 {
        map.retain(|_, v| Arc::strong_count(v) > 1);
    }
    lock
}

fn messages_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?;
    Ok(dir.join("session-messages"))
}

/// A session id is user/model-adjacent: keep only filename-safe chars and
/// reject traversal outright (same rule as the session journal).
fn safe_file_name(session_id: &str) -> Result<String, String> {
    let cleaned: String = session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned.chars().all(|c| c == '.') || cleaned.starts_with('.') {
        return Err(format!("unsafe session id: {session_id:?}"));
    }
    Ok(cleaned)
}

fn blob_path(dir: &Path, session_id: &str) -> Result<PathBuf, String> {
    let name = safe_file_name(session_id)?;
    Ok(dir.join(format!("{name}.json")))
}

/// Keep the newest messages that fit under MAX_BLOB_BYTES.
///
/// An OVERSIZED blob used to be rejected outright. That left the legacy
/// `messages:<id>` keys of big pre-split sessions inside the shared store
/// forever (2026-12-28: three blobs of 9/15/19 MB in one 43 MB store file —
/// every `set()` rewrote all 43 MB and stalled parallel runs). Trimming to
/// the newest suffix lets the write succeed so the legacy key can be dropped.
///
/// The newest message is ALWAYS kept, even when it alone exceeds the cap —
/// same contract as the JS persist trim (`slice(-lo || -1)`). Dropping it
/// would migrate a one-message session to `[]` and lose the history.
fn trim_array_to_cap(value: &serde_json::Value) -> serde_json::Value {
    let Some(items) = value.as_array() else {
        return value.clone();
    };
    if items.is_empty() {
        return value.clone();
    }
    let item_len = |idx: usize| -> usize {
        serde_json::to_string(&items[idx])
            .map(|s| s.len())
            .unwrap_or(usize::MAX)
    };
    let mut start = items.len() - 1;
    let mut total = 2usize; // '[' + ']'
    let mut sep = 0usize;
    total = total.saturating_add(item_len(start));
    while start > 0 {
        let next_len = item_len(start - 1);
        let candidate = total.saturating_add(next_len).saturating_add(sep.max(1));
        if candidate > MAX_BLOB_BYTES {
            break;
        }
        total = candidate;
        sep = 1;
        start -= 1;
    }
    serde_json::Value::Array(items[start..].to_vec())
}

fn fit_blob_json(json: &str) -> Result<String, String> {
    if json.len() <= MAX_BLOB_BYTES {
        return Ok(json.to_string());
    }
    match serde_json::from_str::<serde_json::Value>(json) {
        Ok(value) if value.is_array() => serde_json::to_string(&trim_array_to_cap(&value))
            .map_err(|e| format!("encode: {e}")),
        // Not a JSON array (garbage payload) — refuse as before.
        _ => Err(format!(
            "session messages too large: {} bytes (limit {MAX_BLOB_BYTES})",
            json.len()
        )),
    }
}

fn write_core(dir: &Path, session_id: &str, json: &str) -> Result<(), String> {
    let fitted = fit_blob_json(json)?;
    let json = fitted.as_str();
    let name = safe_file_name(session_id)?;
    let path = blob_path(dir, session_id)?;
    let lock = session_lock(&path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    std::fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    // Unique per write: a shared `<id>.json.tmp` let two concurrent flushes of
    // the same session consume each other's temp file (rename -> os error 2).
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!("{name}.{}.{seq}.tmp", std::process::id()));
    std::fs::write(&tmp, json.as_bytes()).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("write {}: {e}", tmp.display())
    })?;
    // Atomic swap with a short retry: on Windows a rename can be refused while
    // a reader or an AV scanner holds the target for a few ms.
    let mut last = String::new();
    for attempt in 0..5u64 {
        match std::fs::rename(&tmp, &path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = e.to_string();
                std::thread::sleep(std::time::Duration::from_millis(10 * (attempt + 1)));
            }
        }
    }
    let _ = std::fs::remove_file(&tmp);
    Err(format!("rename {}: {last}", path.display()))
}

fn read_core(dir: &Path, session_id: &str) -> Result<Option<String>, String> {
    let path = blob_path(dir, session_id)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("read {}: {e}", path.display())),
    }
}

fn delete_core(dir: &Path, session_id: &str) -> Result<(), String> {
    let path = blob_path(dir, session_id)?;
    let lock = session_lock(&path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("delete {}: {e}", path.display())),
    }
}

/// Read a session's persisted message array as raw JSON text. `None` when the
/// session has no blob yet (new session, or a legacy blob still in the store).
#[tauri::command]
pub async fn session_messages_read(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<Option<String>, String> {
    let dir = messages_dir(&app)?;
    read_core(&dir, &session_id)
}

/// Write a session's prepared message array. `json` is the serialized array.
#[tauri::command]
pub async fn session_messages_write(
    app: tauri::AppHandle,
    session_id: String,
    json: String,
) -> Result<(), String> {
    let dir = messages_dir(&app)?;
    write_core(&dir, &session_id, &json)
}

/// Delete a session's blob (session delete / merge source cleanup).
#[tauri::command]
pub async fn session_messages_delete(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<(), String> {
    let dir = messages_dir(&app)?;
    delete_core(&dir, &session_id)
}

/// Strip dead media base64 from a legacy message array before migrating it.
///
/// 2026-12-28: three legacy blobs in one 43 MB store file carried 9-19 MB of
/// media base64 each (generate_video mirrors base64 twice: top-level and in
/// `videos[]`). `write_core` kept the single oversized message whole (by
/// design), so the migrated per-session file stayed 9-19 MB and the 43 MB
/// store never shrank. The base64 is dead weight when `savedPath` exists -
/// the durable copy lives at ~/.kai/media/ - so drop it (marks
/// `base64Removed: true`), matching the JS `stripMediaBase64InPlace`.
fn slim_media_base64(value: &mut serde_json::Value) {
    const MIN_CHARS: usize = 256 * 1024;
    fn strip_entry(entry: &mut serde_json::Value) {
        let Some(obj) = entry.as_object_mut() else {
            return;
        };
        let long_b64 = obj
            .get("base64")
            .and_then(|v| v.as_str())
            .map(|s| s.len() > MIN_CHARS)
            .unwrap_or(false);
        let has_saved = obj
            .get("savedPath")
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        if !long_b64 || !has_saved {
            return;
        }
        let chars = obj.remove("base64").and_then(|v| v.as_str().map(|s| s.len()));
        obj.insert("base64Removed".into(), serde_json::Value::Bool(true));
        if let Some(n) = chars {
            obj.insert("base64Chars".into(), serde_json::Value::from(n));
        }
    }
    let Some(items) = value.as_array_mut() else {
        return;
    };
    for msg in items.iter_mut() {
        let Some(parts) = msg.get_mut("parts").and_then(|p| p.as_array_mut()) else {
            continue;
        };
        for part in parts.iter_mut() {
            let is_tool = part
                .get("type")
                .and_then(|t| t.as_str())
                .map(|t| t.starts_with("tool-"))
                .unwrap_or(false);
            if !is_tool {
                continue;
            }
            let Some(output) = part.get_mut("output") else {
                continue;
            };
            let media_type = output
                .get("type")
                .and_then(|t| t.as_str())
                .map(|t| t == "image" || t == "video")
                .unwrap_or(false);
            if !media_type {
                continue;
            }
            strip_entry(output);
            for key in ["images", "videos"] {
                if let Some(arr) = output.get_mut(key).and_then(|a| a.as_array_mut()) {
                    for e in arr.iter_mut() {
                        strip_entry(e);
                    }
                }
            }
        }
    }
}

/// ONE-TIME LEGACY SPLIT (2026-12-24). Older builds kept every session's
/// `messages:<id>` blob INSIDE the shared store file (`kai-sessions-<hash>.json`
/// in app data). Those files reached 20-53 MB, and every `save()` rewrote the
/// whole thing. Split them out at boot: every `messages:*` value moves to
/// `session-messages/<id>.json` and the key is dropped from the store, so the
/// shared store returns to a few KB (session meta list + activeId).
///
/// Runs before the webview loads (no store is open yet, so no writer can race
/// it). Idempotent: a store with no `messages:` key is skipped untouched, and a
/// session whose per-session file already exists is not overwritten.
pub fn sweep_legacy_store_blobs(app: &tauri::AppHandle) {
    let Ok(local) = messages_dir(app) else { return };
    // Drop temp files a crash (or the pre-fix temp-name race) left behind.
    for entry in std::fs::read_dir(&local).into_iter().flatten().flatten() {
        if entry
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    let Ok(data_dir) = app.path().app_data_dir() else { return };
    let Ok(entries) = std::fs::read_dir(&data_dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if !name.starts_with("kai-sessions") || !name.ends_with(".json") {
            continue;
        }
        // Never touch backups / repair snapshots.
        if name.contains("backup") || name.contains("repair") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let Ok(mut map) = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&text)
        else {
            continue;
        };
        let legacy_keys: Vec<String> = map
            .keys()
            .filter(|k| k.starts_with("messages:"))
            .cloned()
            .collect();
        if legacy_keys.is_empty() {
            continue;
        }
        let mut migrated = 0usize;
        for key in legacy_keys {
            let Some(id) = key.strip_prefix("messages:") else { continue };
            let value = map.get(&key).cloned();
            let Some(mut value) = value else { continue };
            if !value.is_array() {
                continue; // unrecognized shape: leave it alone
            }
            slim_media_base64(&mut value);
            let Ok(dest) = blob_path(&local, id) else { continue };
            let already = dest.exists();
            let json = serde_json::to_string(&value).unwrap_or_default();
            if already || write_core(&local, id, &json).is_ok() {
                map.remove(&key);
                migrated += 1;
            }
        }
        if migrated == 0 {
            continue;
        }
        let ok = serde_json::to_string(&serde_json::Value::Object(map))
            .map_err(|e| e.to_string())
            .and_then(|out| {
                let tmp = path.with_extension("json.tmp");
                std::fs::write(&tmp, out.as_bytes())
                    .map_err(|e| e.to_string())
                    .and_then(|_| {
                        // 2026-12-30 review: never delete the original before
                        // the replacement is in place - a failed second rename
                        // would destroy the shared store. Move the original
                        // aside as a backup, then swap in the tmp; restore on
                        // failure.
                        let backup = path.with_extension("json.bak");
                        if std::fs::rename(&path, &backup).is_ok() {
                            match std::fs::rename(&tmp, &path) {
                                Ok(()) => {
                                    let _ = std::fs::remove_file(&backup);
                                    Ok(())
                                }
                                Err(e) => {
                                    let _ = std::fs::rename(&backup, &path);
                                    let _ = std::fs::remove_file(&tmp);
                                    Err(e.to_string())
                                }
                            }
                        } else {
                            // Could not move the original (locked): old dance,
                            // but only AFTER the plain rename refused.
                            std::fs::rename(&tmp, &path)
                                .or_else(|_| {
                                    let _ = std::fs::remove_file(&path);
                                    std::fs::rename(&tmp, &path)
                                })
                                .map_err(|e| e.to_string())
                        }
                    })
            });
        if ok.is_ok() {
            log::info!(
                "session messages: migrated {migrated} legacy blob(s) out of {name}"
            );
        } else {
            log::warn!(
                "session messages: failed to rewrite {name} after migrating {migrated} blob(s)"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kai-session-messages-test-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn write_then_read_round_trips() {
        let dir = temp_dir("roundtrip");
        write_core(&dir, "s-abc-123", "[{\"id\":\"m1\"}]").expect("write");
        let got = read_core(&dir, "s-abc-123").expect("read");
        assert_eq!(got.as_deref(), Some("[{\"id\":\"m1\"}]"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn overwrite_replaces_the_previous_blob() {
        let dir = temp_dir("overwrite");
        write_core(&dir, "s-over", "[1]").expect("write 1");
        write_core(&dir, "s-over", "[2]").expect("write 2");
        assert_eq!(read_core(&dir, "s-over").unwrap().as_deref(), Some("[2]"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_blob_reads_as_none() {
        let dir = temp_dir("missing");
        assert_eq!(read_core(&dir, "s-none").unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn delete_removes_the_file_and_is_idempotent() {
        let dir = temp_dir("delete");
        write_core(&dir, "s-del", "[]").expect("write");
        delete_core(&dir, "s-del").expect("delete");
        assert_eq!(read_core(&dir, "s-del").unwrap(), None);
        delete_core(&dir, "s-del").expect("second delete is a no-op");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 2026-12-28: legacy media base64 (kept only when a savedPath exists)
    /// is stripped before migration so the 43 MB store can shrink.
    #[test]
    fn slim_media_base64_drops_dead_payloads_only() {
        let big = "A".repeat(300 * 1024);
        let mut value = serde_json::json!([
            {
                "id": "a",
                "role": "assistant",
                "parts": [{
                    "type": "tool-generate_video",
                    "state": "output-available",
                    "output": {
                        "type": "video",
                        "base64": big,
                        "savedPath": "C:/media/v.mp4",
                        "videos": [{ "base64": big, "savedPath": "C:/media/v.mp4" }]
                    }
                }]
            },
            {
                "id": "b",
                "role": "assistant",
                "parts": [{
                    "type": "tool-generate_video",
                    "output": { "type": "video", "base64": big }
                }]
            }
        ]);
        slim_media_base64(&mut value);
        let first = &value[0]["parts"][0]["output"];
        assert!(first.get("base64").is_none(), "saved media base64 must go");
        assert_eq!(first["base64Removed"], serde_json::json!(true));
        assert!(first["videos"][0].get("base64").is_none());
        let second = &value[1]["parts"][0]["output"];
        assert!(second.get("base64").is_some(), "no savedPath = only copy, keep it");
    }

    #[test]
    fn rejects_unsafe_ids_and_oversized_payloads() {
        let dir = temp_dir("guards");
        assert!(safe_file_name("../escape").is_err());
        assert!(safe_file_name("..").is_err());
        assert!(safe_file_name("").is_err());
        let big = "x".repeat(MAX_BLOB_BYTES + 1);
        assert!(write_core(&dir, "s-big", &big).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 2026-12-28: a legacy `messages:<id>` blob over the cap used to make the
    /// whole write fail, which kept the shared store file at 43 MB forever.
    /// Oversized ARRAYS are trimmed to the newest messages instead.
    #[test]
    fn oversized_array_is_trimmed_to_the_newest_messages() {
        let dir = temp_dir("trim");
        let chunk = "y".repeat(1024 * 1024);
        let items: Vec<serde_json::Value> = (0..12)
            .map(|i| serde_json::json!({ "id": i, "body": chunk }))
            .collect();
        let big = serde_json::to_string(&items).unwrap();
        assert!(big.len() > MAX_BLOB_BYTES);
        write_core(&dir, "s-trim", &big).expect("oversized array must shrink, not fail");
        let got = read_core(&dir, "s-trim").unwrap().unwrap();
        assert!(got.len() <= MAX_BLOB_BYTES);
        let parsed: Vec<serde_json::Value> = serde_json::from_str(&got).unwrap();
        assert!(!parsed.is_empty());
        let last = parsed.last().unwrap()["id"].as_u64().unwrap();
        assert_eq!(last, 11, "newest message must survive");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A single message bigger than the cap must still be kept — dropping it
    /// would migrate the session to `[]` and lose the history.
    #[test]
    fn single_message_over_the_cap_is_still_kept() {
        let dir = temp_dir("trim-single");
        let msg = serde_json::json!({ "id": 7, "body": "z".repeat(MAX_BLOB_BYTES + 1024) });
        let big = serde_json::to_string(&vec![msg]).unwrap();
        assert!(big.len() > MAX_BLOB_BYTES);
        write_core(&dir, "s-single", &big).expect("single oversized message is kept");
        let got = read_core(&dir, "s-single").unwrap().unwrap();
        let parsed: Vec<serde_json::Value> = serde_json::from_str(&got).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["id"].as_u64().unwrap(), 7);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_temp_file_is_left_behind() {
        let dir = temp_dir("tmp");
        write_core(&dir, "s-tmp", "[1]").expect("write");
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp file leaked: {leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 2026-12-24 "rename ... os error 2": concurrent flushes of the SAME
    /// session must all succeed (unique temp names + per-session lock).
    #[test]
    fn concurrent_writes_of_one_session_never_collide() {
        let dir = temp_dir("concurrent");
        let mut handles = Vec::new();
        for i in 0..16 {
            let d = dir.clone();
            handles.push(std::thread::spawn(move || {
                write_core(&d, "s-race", &format!("[{i}]"))
            }));
        }
        for h in handles {
            h.join().unwrap().expect("concurrent write must succeed");
        }
        let got = read_core(&dir, "s-race").unwrap().unwrap();
        assert!(got.starts_with('[') && got.ends_with(']'));
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp file leaked: {leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
