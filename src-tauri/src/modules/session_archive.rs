//! Append-only, unclipped verbatim transcript archive per chat session.
//!
//! Why: `kai-sessions-<hash>.json` enforces a 512 KB cap per session (to keep
//! webview store hydration fast) and `chunks.bin` clips folded messages at
//! 2,000 chars and evicts past 6,000 rows. On long sessions both stores lose
//! older verbatim turns. This archive keeps an append-only JSONL record of
//! every finalized message per session under
//! `~/.kai/sessions/transcripts/<session-id>.jsonl` — never truncated on
//! message count, credential-scrubbed on write, deduplicated by message id
//! (appends only new or newly-updated tail entries), and deleted alongside
//! the session.
//!
//! Used by `session_search` and `session_read` as the unclipped ground truth
//! when a session outgrows the 512 KB LazyStore window.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::audit::scrub;

static ARCHIVE_LOCK: Mutex<()> = Mutex::new(());

/// Per-session hard ceiling (32 MB) to protect disk against runaway loops
/// while holding tens of thousands of full verbatim turns comfortably.
const MAX_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;

fn archive_dir() -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("KAI_TRANSCRIPT_ARCHIVE_DIR") {
        if !p.trim().is_empty() {
            return Ok(PathBuf::from(p));
        }
    }
    let home = dirs::home_dir().ok_or_else(|| "no home directory".to_string())?;
    Ok(home.join(".kai").join("sessions").join("transcripts"))
}

fn safe_session_file(session_id: &str) -> Result<String, String> {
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveEntry {
    pub id: String,
    pub role: String,
    pub text: String,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub timestamp: Option<String>,
    /// Content fingerprint (length + hash) so updating an in-flight streaming
    /// message appends the finalized version cleanly without duplicating
    /// identical already-archived turns.
    #[serde(default)]
    pub fingerprint: String,
}

fn load_latest_map(path: &PathBuf) -> Vec<ArchiveEntry> {
    let Ok(f) = File::open(path) else {
        return Vec::new();
    };
    let mut ordered: Vec<ArchiveEntry> = Vec::new();
    let mut index_by_id: HashMap<String, usize> = HashMap::new();
    for line in BufReader::new(f).lines() {
        let Ok(line) = line else { continue };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<ArchiveEntry>(&line) else {
            continue;
        };
        if entry.id.is_empty() {
            continue;
        }
        if let Some(&idx) = index_by_id.get(&entry.id) {
            ordered[idx] = entry;
        } else {
            index_by_id.insert(entry.id.clone(), ordered.len());
            ordered.push(entry);
        }
    }
    ordered
}

fn scrub_entry(mut e: ArchiveEntry) -> ArchiveEntry {
    e.role = scrub(&e.role);
    e.text = scrub(&e.text);
    e.tools = e.tools.into_iter().map(|t| scrub(&t)).collect();
    e
}

/// Append newly-seen or updated transcript entries for one session.
/// Fire-and-forget safe: never truncates prior archived history even when the
/// caller's hot UI store trimmed older turns past 512 KB.
///
/// Async (2026-12-03 freeze): this opens + parses the WHOLE archive file to
/// dedupe (load_latest_map). As a SYNC command it ran on the MAIN thread -
/// with a multi-MB archive, every ~300ms streaming persist froze the entire
/// app (Workspaces "stops responding" reports). Async commands run on the
/// runtime worker pool; the JS invoke() side is identical.
#[tauri::command]
pub async fn session_archive_append(
    session_id: String,
    entries_json: String,
) -> Result<usize, String> {
    // Async command body: run the sync core on the runtime worker pool via
    // spawn_blocking? Not needed - Tauri async commands already run OFF the
    // main thread; the body below is plain sync IO executed in the async
    // context, which is exactly the "don't block the main thread" guarantee.
    session_archive_append_core(session_id, entries_json)
}

/// Blocking twin for the unit tests (the command itself is async).
#[cfg(test)]
fn session_archive_append_blocking(
    session_id: String,
    entries_json: String,
) -> Result<usize, String> {
    session_archive_append_core(session_id, entries_json)
}

/// The actual append logic (sync core shared by the async command + tests).
fn session_archive_append_core(
    session_id: String,
    entries_json: String,
) -> Result<usize, String> {
    let file_name = safe_session_file(&session_id)?;
    let incoming: Vec<ArchiveEntry> =
        serde_json::from_str(&entries_json).map_err(|e| format!("decode archive entries: {e}"))?;
    if incoming.is_empty() {
        return Ok(0);
    }

    let dir = archive_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;

    let _guard = crate::modules::lock::mutex_lock(&ARCHIVE_LOCK);
    let path = dir.join(&file_name).with_extension("jsonl");

    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() >= MAX_ARCHIVE_BYTES {
            return Ok(0);
        }
    }

    // Track the latest recorded fingerprint per message id so repeat flushes
    // are O(1) no-ops for already-archived turns while finalized edits/tail
    // updates append once.
    let existing = load_latest_map(&path);
    let mut seen: HashMap<String, String> = HashMap::with_capacity(existing.len());
    for e in existing {
        let fp = if e.fingerprint.is_empty() {
            format!("{}:{}", e.role, e.text.len())
        } else {
            e.fingerprint
        };
        seen.insert(e.id, fp);
    }

    let mut to_write: Vec<ArchiveEntry> = Vec::new();
    for entry in incoming {
        if entry.id.is_empty() {
            continue;
        }
        let fp = if entry.fingerprint.is_empty() {
            format!("{}:{}", entry.role, entry.text.len())
        } else {
            entry.fingerprint.clone()
        };
        if seen.get(&entry.id).map(|s| s.as_str()) == Some(fp.as_str()) {
            continue;
        }
        seen.insert(entry.id.clone(), fp);
        to_write.push(scrub_entry(entry));
    }

    if to_write.is_empty() {
        return Ok(0);
    }

    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("open {}: {e}", path.display()))?;

    for entry in &to_write {
        let line = serde_json::to_string(entry).map_err(|e| format!("encode archive: {e}"))?;
        writeln!(f, "{line}").map_err(|e| format!("append archive: {e}"))?;
    }
    Ok(to_write.len())
}

/// Read all archived turns for a session in chronological order (latest
/// version per message id). Returns an empty vec if no archive exists yet.
/// Async: same main-thread rationale as session_archive_append.
#[tauri::command]
pub async fn session_archive_read(
    session_id: String,
) -> Result<Vec<ArchiveEntry>, String> {
    let file_name = safe_session_file(&session_id)?;
    let dir = archive_dir()?;
    let _guard = crate::modules::lock::mutex_lock(&ARCHIVE_LOCK);
    let path = dir.join(&file_name).with_extension("jsonl");
    Ok(load_latest_map(&path))
}

/// Blocking twin of session_archive_read for the unit tests.
#[cfg(test)]
fn session_archive_read_blocking(session_id: String) -> Result<Vec<ArchiveEntry>, String> {
    let file_name = safe_session_file(&session_id)?;
    let dir = archive_dir()?;
    let _guard = crate::modules::lock::mutex_lock(&ARCHIVE_LOCK);
    let path = dir.join(&file_name).with_extension("jsonl");
    Ok(load_latest_map(&path))
}

/// Delete a session's transcript archive when the session is deleted.
#[tauri::command]
pub fn session_archive_clear(session_id: String) {
    let Ok(file_name) = safe_session_file(&session_id) else {
        return;
    };
    let Ok(dir) = archive_dir() else {
        return;
    };
    let _guard = crate::modules::lock::mutex_lock(&ARCHIVE_LOCK);
    let path = dir.join(&file_name).with_extension("jsonl");
    let _ = std::fs::remove_file(&path);
}

#[cfg(test)]
mod tests {
    use super::*;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kai-transcript-archive-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn append_dedupes_updates_and_preserves_older_turns() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let dir = temp_dir("append");
        std::env::set_var("KAI_TRANSCRIPT_ARCHIVE_DIR", &dir);

        let batch1 = vec![
            ArchiveEntry {
                id: "m1".into(),
                role: "user".into(),
                text: "First turn from 200 messages ago".into(),
                tools: vec![],
                timestamp: Some("2026-12-01T10:00:00Z".into()),
                fingerprint: "fp1".into(),
            },
            ArchiveEntry {
                id: "m2".into(),
                role: "assistant".into(),
                text: "Draft".into(),
                tools: vec!["read_file".into()],
                timestamp: None,
                fingerprint: "fp2a".into(),
            },
        ];
        let written1 = session_archive_append_blocking(
            "s-arch-1".into(),
            serde_json::to_string(&batch1).unwrap(),
        )
        .unwrap();
        assert_eq!(written1, 2);

        // Second flush simulates 512 KB LazyStore trimming m1 while updating m2 and adding m3.
        let batch2 = vec![
            ArchiveEntry {
                id: "m2".into(),
                role: "assistant".into(),
                text: "Final complete answer with port 5433".into(),
                tools: vec!["read_file".into(), "grep".into()],
                timestamp: None,
                fingerprint: "fp2b".into(),
            },
            ArchiveEntry {
                id: "m3".into(),
                role: "user".into(),
                text: "Follow up".into(),
                tools: vec![],
                timestamp: None,
                fingerprint: "fp3".into(),
            },
        ];
        let written2 = session_archive_append_blocking(
            "s-arch-1".into(),
            serde_json::to_string(&batch2).unwrap(),
        )
        .unwrap();
        assert_eq!(written2, 2);

        // Repeat identical flush is a no-op.
        let written3 = session_archive_append_blocking(
            "s-arch-1".into(),
            serde_json::to_string(&batch2).unwrap(),
        )
        .unwrap();
        assert_eq!(written3, 0);

        let all = session_archive_read_blocking("s-arch-1".into()).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].id, "m1");
        assert_eq!(all[0].text, "First turn from 200 messages ago");
        assert_eq!(all[1].id, "m2");
        assert_eq!(all[1].text, "Final complete answer with port 5433");
        assert_eq!(all[2].id, "m3");

        session_archive_clear("s-arch-1".into());
        assert!(session_archive_read_blocking("s-arch-1".into()).unwrap().is_empty());

        std::env::remove_var("KAI_TRANSCRIPT_ARCHIVE_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn archive_scrubs_credentials_and_rejects_traversal() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let dir = temp_dir("scrub");
        std::env::set_var("KAI_TRANSCRIPT_ARCHIVE_DIR", &dir);

        assert!(session_archive_append_blocking("../../evil".into(), "[]".into()).is_err());

        let batch = vec![ArchiveEntry {
            id: "m1".into(),
            role: "user".into(),
            text: "use password=supersecretvalue123 on host".into(),
            tools: vec![],
            timestamp: None,
            fingerprint: "fp1".into(),
        }];
        session_archive_append_blocking(
            "s-arch-2".into(),
            serde_json::to_string(&batch).unwrap(),
        )
        .unwrap();

        let all = session_archive_read_blocking("s-arch-2".into()).unwrap();
        assert_eq!(all.len(), 1);
        assert!(!all[0].text.contains("supersecretvalue123"));

        std::env::remove_var("KAI_TRANSCRIPT_ARCHIVE_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
