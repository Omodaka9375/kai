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

use super::audit::scrub_archive;

static ARCHIVE_LOCK: Mutex<()> = Mutex::new(());

/// PER-FILE SEEN-FINGERPRINT CACHE (2026-12-17 perf fix). The append path
/// used to re-parse the WHOLE archive (up to 32 MB) on every persist flush
/// (~300 ms during streaming) just to rebuild the id -> fingerprint dedup
/// map. Now the map is cached per file and reused while the file's
/// (len, mtime) is unchanged - a repeat flush becomes a stat() + O(incoming)
/// hash lookups. Any external change (length or mtime differs) invalidates
/// and reloads.
#[derive(Clone, PartialEq, Eq)]
struct SeenStamp {
    len: u64,
    mtime_nanos: u128,
}
/// Cache entry: file signature + id -> fingerprint map.
struct SeenEntry {
    stamp: SeenStamp,
    map: HashMap<String, String>,
}
static SEEN_CACHE: Mutex<Option<HashMap<PathBuf, SeenEntry>>> = Mutex::new(None);

fn file_stamp(path: &PathBuf) -> SeenStamp {
    let meta = std::fs::metadata(path).ok();
    let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let mtime_nanos = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    SeenStamp { len, mtime_nanos }
}

/// Fingerprint map for a path, loaded from disk only when the cached copy is
/// stale. Caller must hold ARCHIVE_LOCK.
fn load_seen_map(path: &PathBuf) -> HashMap<String, String> {
    let stamp = file_stamp(path);
    if let Ok(guard) = SEEN_CACHE.lock() {
        if let Some(entry) = guard.as_ref().and_then(|m| m.get(path)) {
            if entry.stamp == stamp {
                return entry.map.clone();
            }
        }
    }
    let existing = load_latest_map(path);
    let mut seen: HashMap<String, String> = HashMap::with_capacity(existing.len());
    for e in existing {
        let fp = if e.fingerprint.is_empty() {
            format!("{}:{}", e.role, e.text.len())
        } else {
            e.fingerprint
        };
        seen.insert(e.id, fp);
    }
    seen
}

/// Store the updated fingerprint map after an append (caller holds
/// ARCHIVE_LOCK, after the write completed so the stamp reflects the file).
fn store_seen_map(path: &PathBuf, seen: HashMap<String, String>) {
    if let Ok(mut guard) = SEEN_CACHE.lock() {
        guard.get_or_insert_with(HashMap::new).insert(
            path.clone(),
            SeenEntry { stamp: file_stamp(path), map: seen },
        );
    }
}

/// Drop the cache entry for a path (called on session_archive_clear).
fn forget_seen_map(path: &PathBuf) {
    if let Ok(mut guard) = SEEN_CACHE.lock() {
        if let Some(m) = guard.as_mut() {
            m.remove(path);
        }
    }
}

/// Per-session hard ceiling (32 MB) to protect disk against runaway loops
/// while holding tens of thousands of full verbatim turns comfortably.
const MAX_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;

/// COMPACTION THRESHOLD (2026-12-28 freeze fix). The file is append-only, so
/// an updated message id adds a whole new line. Before the JS streaming-skip
/// guard covered `state === "streaming"`, one assistant message was appended
/// 100-300+ times per session - 80 archives hit the 32 MB ceiling (one id
/// repeated 301x). At the ceiling `session_archive_append` returns Ok(0)
/// silently, so a frozen session stopped recording AND every reader paid the
/// 32 MB parse. Compact (rewrite to latest-version-per-id) once the file
/// passes this size; boot also sweeps anything oversized.
const COMPACT_THRESHOLD_BYTES: u64 = 8 * 1024 * 1024;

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
    Ok(format!("{cleaned}.jsonl"))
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

/// Rewrite an archive as one line per message id (latest version, original
/// order). A no-op for a small file. Returns true when a rewrite landed.
/// Caller must hold ARCHIVE_LOCK.
fn compact_archive_if_bloated(path: &PathBuf) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if meta.len() < COMPACT_THRESHOLD_BYTES {
        return false;
    }
    let latest = load_latest_map(path);
    if latest.is_empty() {
        return false;
    }
    let mut out = String::new();
    for entry in &latest {
        match serde_json::to_string(entry) {
            Ok(line) => {
                out.push_str(&line);
                out.push('\n');
            }
            Err(_) => return false,
        }
    }
    let tmp = path.with_file_name(format!(
        "{}.{}.compact.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("archive.jsonl"),
        std::process::id()
    ));
    if std::fs::write(&tmp, out.as_bytes()).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    // Atomic-ish replace with a recovery path (2026-12-30 review): the old
    // code removed the ORIGINAL before the retry rename - if that second
    // rename failed too, the transcript was gone. Keep a backup copy of the
    // original until the new file is in place; restore it if the retry
    // fails. Data loss must not be possible from a failed compaction.
    let backup = path.with_file_name(format!(
        "{}.{}.compact.bak",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("archive.jsonl"),
        std::process::id()
    ));
    let have_backup = std::fs::rename(path, &backup).is_ok();
    let renamed = if have_backup {
        std::fs::rename(&tmp, path).is_ok()
    } else {
        // Could not move the original away (locked?): fall back to the old
        // try-replace dance, minus the destructive pre-delete when the first
        // rename already told us the target is problematic.
        std::fs::rename(&tmp, path).is_ok()
    };
    if !renamed && have_backup {
        // Restore the original transcript.
        let _ = std::fs::rename(&backup, path);
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    if !renamed {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    let _ = std::fs::remove_file(&backup);
    forget_seen_map(path);
    true
}

/// Boot sweep (2026-12-28 freeze fix): compact every transcript that ballooned
/// past COMPACT_THRESHOLD_BYTES. 80 archives left by the pre-fix streaming
/// archive (one message id repeated 100-300x, up to the 32 MB ceiling) stop
/// costing a full parse on every read and stop silently refusing appends.
pub fn compact_bloated_archives() {
    let Ok(dir) = archive_dir() else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    // 2026-12-30 review: lock PER FILE, not for the whole sweep. Holding
    // ARCHIVE_LOCK across every archive blocks all session appends for the
    // entire boot sweep - the very freeze compaction was written to fix.
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if meta.len() < COMPACT_THRESHOLD_BYTES {
            continue;
        }
        let compacted = {
            let _guard = crate::modules::lock::mutex_lock(&ARCHIVE_LOCK);
            compact_archive_if_bloated(&path)
        };
        if compacted {
            log::info!(
                "session archive: compacted {} ({} -> {} bytes)",
                path.display(),
                meta.len(),
                std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0)
            );
        }
    }
}



fn scrub_entry_archive(mut e: ArchiveEntry) -> ArchiveEntry {
    e.role = scrub_archive(&e.role);
    e.text = scrub_archive(&e.text);
    e.tools = e.tools.into_iter().map(|t| scrub_archive(&t)).collect();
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
    // SCRUB BEFORE THE LOCK (2026-12-28): scrubbing is a full text pass over
    // every changed turn. Doing it inside ARCHIVE_LOCK serialized ALL sessions
    // behind the slowest one (a second project's chat stalled while another
    // project's 600 KB reply was being archived). Pure CPU, no shared state —
    // run it outside the critical section.
    let incoming: Vec<ArchiveEntry> = incoming
        .into_iter()
        .filter(|e| !e.id.is_empty())
        .map(scrub_entry_archive)
        .collect();
    if incoming.is_empty() {
        return Ok(0);
    }

    let dir = archive_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;

    let _guard = crate::modules::lock::mutex_lock(&ARCHIVE_LOCK);
    let path = dir.join(&file_name);

    // Self-heal: a bloated archive is compacted to latest-per-id before the
    // size cap is checked, so the cap can never silently freeze appends.
    compact_archive_if_bloated(&path);

    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() >= MAX_ARCHIVE_BYTES {
            return Ok(0);
        }
    }

    // Track the latest recorded fingerprint per message id so repeat flushes
    // are O(1) no-ops for already-archived turns while finalized edits/tail
    // updates append once. CACHED (2026-12-17): the map is only rebuilt from
    // disk when the file's stamp changed.
    let mut seen: HashMap<String, String> = load_seen_map(&path);

    let mut to_write: Vec<ArchiveEntry> = Vec::new();
    for entry in incoming {
        let fp = if entry.fingerprint.is_empty() {
            format!("{}:{}", entry.role, entry.text.len())
        } else {
            entry.fingerprint.clone()
        };
        if seen.get(&entry.id).map(|s| s.as_str()) == Some(fp.as_str()) {
            continue;
        }
        seen.insert(entry.id.clone(), fp);
        to_write.push(entry);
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
    // Refresh the cache stamp AFTER the write so the next flush is O(incoming).
    store_seen_map(&path, seen);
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
    let path = dir.join(&file_name);
    Ok(load_latest_map(&path))
}

/// Blocking twin of session_archive_read for the unit tests.
#[cfg(test)]
fn session_archive_read_blocking(session_id: String) -> Result<Vec<ArchiveEntry>, String> {
    let file_name = safe_session_file(&session_id)?;
    let dir = archive_dir()?;
    let _guard = crate::modules::lock::mutex_lock(&ARCHIVE_LOCK);
    let path = dir.join(&file_name);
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
    let path = dir.join(&file_name);
    forget_seen_map(&path);
    let _ = std::fs::remove_file(&path);
}

// ── BOUNDED SEARCH (2026-12-17 perf fix) ───────────────────────────────────
// `session_search` used to pull the WHOLE archive of every project session
// across IPC and tokenize it in the webview. One project with a handful of
// 32 MB archives froze the whole app per search (10k+ turns x full text
// tokenization on the JS main thread). This command scans the archive in
// Rust (fast lowercase substring matching, no full-file retention), returns
// ONLY the matching latest-version entries plus the deduped id order so the
// caller can rebuild exact turn indices, and honors a byte budget so a huge
// project can never stall a search.

/// One matched archive entry + its position in the deduped archive order.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveGrepHit {
    /// Index of this entry's id in the deduped archive order (first-seen
    /// position, matches `load_latest_map` ordering) = the turn index.
    pub seq: usize,
    pub entry: ArchiveEntry,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveGrepResult {
    /// Matched entries (latest version per id), sorted by `seq`.
    pub hits: Vec<ArchiveGrepHit>,
    /// Deduped id order of the scanned portion (id list = turn index → id).
    pub order: Vec<String>,
    /// Total bytes of the archive file.
    pub total_bytes: u64,
    /// Bytes actually scanned (may be < total_bytes when truncated).
    pub scanned_bytes: u64,
    /// True when the byte budget (or the hit cap) stopped the scan early.
    pub truncated: bool,
}

/// Hard cap on matched entries returned per session (a wildcard-ish term on a
/// huge archive cannot blow the IPC payload).
const MAX_GREP_HITS: usize = 2_000;
/// Cap on the TOTAL text of returned hits (2026-12-17): one 34 MB archive has
/// ~300 turns averaging >100 KB each; a common word like "the" would match
/// nearly all of them. Stop adding hits past ~4 MB of returned text
/// (truncated = true) so a single search can never ship a huge payload.
const MAX_GREP_RETURN_CHARS: usize = 4_000_000;

/// Scan one session archive for entries whose LATEST version contains ANY of
/// the (already lowercased) terms. Byte-budgeted: `max_bytes` > 0 stops the
/// scan early (truncated = true). Never returns the whole archive.
///
/// No ARCHIVE_LOCK here: the scan is READ-ONLY, and append writes complete
/// lines under the lock - a torn trailing line just fails to parse and is
/// skipped. Keeping it lock-free lets a multi-session search run its scans
/// in parallel instead of serializing behind the append mutex.
#[tauri::command]
pub async fn session_archive_grep(
    session_id: String,
    terms: Vec<String>,
    max_bytes: u64,
) -> Result<ArchiveGrepResult, String> {
    session_archive_grep_core(session_id, terms, max_bytes)
}

fn session_archive_grep_core(
    session_id: String,
    terms: Vec<String>,
    max_bytes: u64,
) -> Result<ArchiveGrepResult, String> {
    let terms: Vec<String> = terms
        .into_iter()
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    let empty = || ArchiveGrepResult {
        hits: Vec::new(),
        order: Vec::new(),
        total_bytes: 0,
        scanned_bytes: 0,
        truncated: false,
    };
    if terms.is_empty() {
        return Ok(empty());
    }
    let file_name = safe_session_file(&session_id)?;
    let dir = archive_dir()?;
    let path = dir.join(&file_name);
    let total_bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let Ok(f) = File::open(&path) else {
        return Ok(empty());
    };

    let mut order: Vec<String> = Vec::new();
    let mut index_of: HashMap<String, usize> = HashMap::new();
    // Only entries whose LATEST version matches are retained (a later
    // non-matching version of the same id removes the earlier match).
    let mut matched: HashMap<String, ArchiveEntry> = HashMap::new();
    let mut returned_chars: usize = 0;
    let mut scanned: u64 = 0;
    let mut truncated = false;

    let mut reader = BufReader::new(f);
    let mut line = String::new();
    loop {
        line.clear();
        let n = match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(n) => n as u64,
            Err(_) => break,
        };
        scanned += n;
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            if let Ok(entry) = serde_json::from_str::<ArchiveEntry>(trimmed) {
                if !entry.id.is_empty() {
                    let id = entry.id.clone();
                    if !index_of.contains_key(&id) {
                        let i = order.len();
                        index_of.insert(id.clone(), i);
                        order.push(id.clone());
                    }
                    let is_match = {
                        let lower = entry.text.to_lowercase();
                        terms.iter().any(|t| lower.contains(t))
                    };
                    if is_match {
                        let prev_chars = matched
                            .get(&id)
                            .map(|e| e.text.len())
                            .unwrap_or(0);
                        let next_chars = returned_chars - prev_chars + entry.text.len();
                        if matched.contains_key(&id)
                            || (matched.len() < MAX_GREP_HITS
                                && next_chars <= MAX_GREP_RETURN_CHARS)
                        {
                            returned_chars = next_chars;
                            matched.insert(id.clone(), entry);
                        } else {
                            truncated = true;
                        }
                    } else {
                        if let Some(old) = matched.remove(&id) {
                            returned_chars = returned_chars.saturating_sub(old.text.len());
                        }
                    }
                }
            }
        }
        if max_bytes > 0 && scanned >= max_bytes {
            truncated = true;
            break;
        }
    }

    let mut hits: Vec<ArchiveGrepHit> = matched
        .into_iter()
        .filter_map(|(id, entry)| {
            index_of.get(&id).map(|&seq| ArchiveGrepHit { seq, entry })
        })
        .collect();
    hits.sort_by_key(|h| h.seq);
    Ok(ArchiveGrepResult {
        hits,
        order,
        total_bytes,
        scanned_bytes: scanned.min(total_bytes),
        truncated,
    })
}

#[cfg(test)]
fn session_archive_grep_blocking(
    session_id: String,
    terms: Vec<String>,
    max_bytes: u64,
) -> Result<ArchiveGrepResult, String> {
    session_archive_grep_core(session_id, terms, max_bytes)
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

    /// 2026-12-28 freeze regression: an archive ballooned by repeated
    /// appends of ONE id (the pre-fix streaming loop) must compact back to a
    /// single latest line, keep every distinct id, and leave the file small.
    #[test]
    fn compact_bloated_archive_keeps_only_latest_per_id() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let dir = temp_dir("compact");
        std::env::set_var("KAI_TRANSCRIPT_ARCHIVE_DIR", &dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s-bloat.jsonl");
        let mut lines = String::new();
        // One id appended 200 times with growing text: far over threshold.
        for i in 0..200 {
            let entry = ArchiveEntry {
                id: "hot".into(),
                role: "assistant".into(),
                text: format!("grow {i} {}", "x".repeat(60_000)),
                tools: vec![],
                timestamp: None,
                fingerprint: format!("fp{i}"),
            };
            lines.push_str(&serde_json::to_string(&entry).unwrap());
            lines.push('\n');
        }
        let cold = ArchiveEntry {
            id: "cold".into(),
            role: "user".into(),
            text: "kept".into(),
            tools: vec![],
            timestamp: None,
            fingerprint: "c1".into(),
        };
        lines.push_str(&serde_json::to_string(&cold).unwrap());
        lines.push('\n');
        std::fs::write(&path, lines).unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() > COMPACT_THRESHOLD_BYTES);

        compact_bloated_archives();
        let after = std::fs::metadata(&path).unwrap().len();
        assert!(after < 200_000, "bloated archive must shrink, got {after}");
        let latest = session_archive_read_blocking("s-bloat".into()).unwrap();
        assert_eq!(latest.len(), 2, "one line per id after compaction");
        assert_eq!(latest[0].id, "hot");
        assert!(latest[0].text.contains("grow 199"), "latest version wins");
        assert_eq!(latest[1].id, "cold");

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

        // Ordinary git SHAs and digests in transcripts must survive archive scrubbing.
        let batch = vec![ArchiveEntry {
            id: "m2".into(),
            role: "assistant".into(),
            text: "commit 0123456789abcdef0123456789abcdef01234567".into(),
            tools: vec![],
            timestamp: None,
            fingerprint: "fp2".into(),
        }];
        session_archive_append_blocking(
            "s-arch-2".into(),
            serde_json::to_string(&batch).unwrap(),
        )
        .unwrap();
        let all = session_archive_read_blocking("s-arch-2".into()).unwrap();
        assert!(all.iter().any(|e| e.text.contains("0123456789abcdef0123456789abcdef01234567")));

        std::env::remove_var("KAI_TRANSCRIPT_ARCHIVE_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn grep_returns_only_matched_latest_entries_with_sequence_order() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let dir = temp_dir("grep");
        std::env::set_var("KAI_TRANSCRIPT_ARCHIVE_DIR", &dir);

        let mk = |id: &str, text: &str, fp: &str| ArchiveEntry {
            id: id.into(),
            role: "user".into(),
            text: text.into(),
            tools: vec![],
            timestamp: None,
            fingerprint: fp.into(),
        };
        let batch = vec![
            mk("m1", "alpha needle token one", "fp1"),
            mk("m2", "unrelated filler text", "fp2"),
            mk("m3", "alpha needle token three", "fp3"),
        ];
        session_archive_append_blocking(
            "s-grep".into(),
            serde_json::to_string(&batch).unwrap(),
        )
        .unwrap();

        // Terms are matched case-insensitively against the LATEST version.
        let r = session_archive_grep_blocking(
            "s-grep".into(),
            vec!["ALPHA".into(), "needle".into()],
            0,
        )
        .unwrap();
        assert_eq!(r.hits.len(), 2);
        assert_eq!(r.hits[0].entry.id, "m1");
        assert_eq!(r.hits[0].seq, 0);
        assert_eq!(r.hits[1].entry.id, "m3");
        assert_eq!(r.hits[1].seq, 2);
        // The full deduped id order is returned (turn index -> id).
        assert_eq!(r.order, vec!["m1", "m2", "m3"]);
        assert!(!r.truncated);

        // A later version of m1 that no longer matches REMOVES the old hit.
        let upd = vec![mk("m1", "rewritten text without the term", "fp1b")];
        session_archive_append_blocking("s-grep".into(), serde_json::to_string(&upd).unwrap())
            .unwrap();
        let r2 = session_archive_grep_blocking(
            "s-grep".into(),
            vec!["needle".into()],
            0,
        )
        .unwrap();
        assert_eq!(r2.hits.len(), 1);
        assert_eq!(r2.hits[0].entry.id, "m3");

        // Byte budget: tiny max_bytes truncates instead of scanning forever.
        let r3 = session_archive_grep_blocking(
            "s-grep".into(),
            vec!["alpha".into()],
            64,
        )
        .unwrap();
        assert!(r3.scanned_bytes <= r3.total_bytes);
        assert!(r3.truncated);

        std::env::remove_var("KAI_TRANSCRIPT_ARCHIVE_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
