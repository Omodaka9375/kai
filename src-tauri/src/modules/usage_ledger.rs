//! API usage ledger — append-only, GLOBAL record of every finished agent
//! request's token usage and the price snapshot used to estimate its cost.
//!
//! Why: the Cost Tracker (Settings → Models) needs HISTORICAL spend that a
//! price-table update cannot rewrite. `estimateCost` reads the live pricing
//! table, so a tracker that recomputes from today's prices silently falsifies
//! history every time a vendor changes rates (or we fix a stale entry). The
//! ledger freezes the per-request price snapshot at write time; totals are
//! sums of stored row costs, never recomputed.
//!
//! Format mirrors `session_journal.rs` (same lessons): one self-contained
//! JSON object per line; a partial trailing line (crash mid-write) is skipped
//! on read; the file is never rewritten in place — it rotates at 2 MB (the
//! ledger is global and unbounded by session lifetime, so the cap is higher
//! than the journal's). File: `~/.kai/usage-ledger.jsonl` (+ `.1` rotation).
//!
//! Content policy: rows are CONTENT-FREE by construction — ids, counts and
//! prices only, no message text — but string values are scrubbed through the
//! same credential-shape scanner the audit trail uses before serialization.

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::audit::{one_line, scrub};

/// Rotate the ledger when it exceeds 2 MB. One row is ~300 bytes, so 2 MB is
/// roughly 7k requests; the `.1` rotation keeps another 2 MB of history.
const ROTATE_BYTES: u64 = 2 * 1024 * 1024;

/// Hard cap on rows returned by one read (the UI aggregates; it never needs
/// the full file in one shot).
const READ_LIMIT: usize = 20_000;

static LEDGER_LOCK: Mutex<()> = Mutex::new(());

fn ledger_path() -> Result<PathBuf, String> {
    // Test/DI override (same pattern as session_journal's KAI_JOURNAL_DIR).
    if let Ok(p) = std::env::var("KAI_USAGE_LEDGER_PATH") {
        if !p.trim().is_empty() {
            return Ok(PathBuf::from(p));
        }
    }
    let home = dirs::home_dir().ok_or_else(|| "no home directory".to_string())?;
    Ok(home.join(".kai").join("usage-ledger.jsonl"))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Scrub every string VALUE in a row (keys are ours; values may carry model
/// ids or session ids adjacent to paths). Newlines flatten so one row stays
/// one line. Mirrors session_journal's scrub_event.
fn scrub_value(v: &mut serde_json::Value) {
    match v {
        serde_json::Value::String(s) => {
            *s = scrub(&one_line(s));
        }
        serde_json::Value::Array(items) => {
            for it in items {
                scrub_value(it);
            }
        }
        serde_json::Value::Object(map) => {
            for (_k, val) in map.iter_mut() {
                scrub_value(val);
            }
        }
        _ => {}
    }
}

/// Append a batch of usage rows. `rows_json` is a JSON array of row objects;
/// each row's `ts` is stamped server-side when absent. Fire-and-forget: a
/// failed append logs a warning and never propagates — the ledger must not
/// break the run it observes.
#[tauri::command]
pub fn usage_ledger_append(rows_json: String) {
    if let Err(e) = usage_ledger_append_inner(&rows_json) {
        log::warn!("usage ledger append failed: {e}");
    }
}

fn usage_ledger_append_inner(rows_json: &str) -> Result<(), String> {
    let parsed: Vec<serde_json::Value> =
        serde_json::from_str(rows_json).map_err(|e| format!("decode: {e}"))?;
    if parsed.is_empty() {
        return Ok(());
    }
    let path = ledger_path()?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    }

    let _guard = crate::modules::lock::mutex_lock(&LEDGER_LOCK);

    rotate_if_needed(&path);

    let ts = now_ms();
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("open {}: {e}", path.display()))?;
    for mut row in parsed {
        let obj = match row.as_object_mut() {
            Some(o) => o,
            None => continue, // skip non-object rows, never fail the batch
        };
        // Stamp when absent OR non-positive: the TS builder deliberately omits
        // `ts`, but a legacy/buggy client that sent `0` must still get a real
        // server stamp (a 0 buckets every request into "1970" in the UI).
        let needs_stamp = obj
            .get("ts")
            .and_then(|v| v.as_i64())
            .map(|t| t <= 0)
            .unwrap_or(true);
        if needs_stamp {
            obj.insert("ts".into(), serde_json::Value::from(ts));
        }
        for (_k, val) in obj.iter_mut() {
            scrub_value(val);
        }
        let line = serde_json::to_string(&serde_json::Value::Object(obj.clone()))
            .map_err(|e| format!("encode: {e}"))?;
        writeln!(f, "{line}").map_err(|e| format!("append: {e}"))?;
    }
    Ok(())
}

/// Rotate `<file>` → `<file>.1` when over the cap (best-effort).
fn rotate_if_needed(path: &std::path::Path) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.len() < ROTATE_BYTES {
        return;
    }
    let rotated = {
        let mut p = path.as_os_str().to_os_string();
        p.push(".1");
        PathBuf::from(p)
    };
    let _ = std::fs::remove_file(&rotated);
    let _ = std::fs::rename(path, &rotated);
}

/// Read ledger rows, NEWEST first (capped at READ_LIMIT). Corrupt lines are
/// skipped, not fatal. Folds the `.1` rotation in (oldest first there, then
/// the live file, then reverse — so the newest live row comes first).
#[tauri::command]
pub fn usage_ledger_read(limit: Option<u32>) -> Result<Vec<serde_json::Value>, String> {
    let limit = limit.unwrap_or(2000).clamp(1, READ_LIMIT as u32) as usize;
    let path = ledger_path()?;
    let rotated = {
        let mut p = path.as_os_str().to_os_string();
        p.push(".1");
        PathBuf::from(p)
    };
    let mut rows: Vec<serde_json::Value> = Vec::new();
    for candidate in [&rotated, &path] {
        let Ok(f) = File::open(candidate) else {
            continue;
        };
        for line in BufReader::new(f).lines() {
            let Ok(line) = line else { continue };
            if line.trim().is_empty() {
                continue;
            }
            if let Ok(row) = serde_json::from_str::<serde_json::Value>(&line) {
                rows.push(row);
            }
        }
    }
    rows.reverse(); // file order is oldest→newest; UI wants newest first
    rows.truncate(limit);
    Ok(rows)
}

/// Wipe the ledger (Settings "clear" button). ARCHIVE, don't destroy
/// (2026-12-10, post-incident): the clear used to delete both files
/// outright, which silently destroyed the ONLY per-request cost history
/// (the ledger freezes price snapshots at write time; totals can never be
/// recomputed). The Gemini-4-Neon cost analysis died exactly this way.
/// Now the live file and the `.1` rotation are renamed to
/// `.bak-<YYYYMMDD-HHMMSS>` siblings (best-effort, same directory) before
/// removal - the tracker's view resets, the evidence stays on disk.
#[tauri::command]
pub fn usage_ledger_clear() {
    let Ok(path) = ledger_path() else {
        return;
    };
    let stamp = {
        // UTC stamp (chrono-free): seconds since epoch -> date via
        // days-from-civil, matching the audit trail's approach. (The stamp
        // only disambiguates archives; UTC vs local is a naming nit.)
        let secs = now_ms() / 1000;
        let days = secs.div_euclid(86_400);
        let rem = secs.rem_euclid(86_400);
        let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
        // days-from-civil (Howard Hinnant's algorithm), UTC.
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z.rem_euclid(146_097);
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let y = yoe + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        let year = if month <= 2 { y + 1 } else { y };
        format!("{year:04}{month:02}{d:02}-{h:02}{m:02}{s:02}")
    };
    let mut candidates = vec![path.clone()];
    let mut r = path.as_os_str().to_os_string();
    r.push(".1");
    candidates.push(PathBuf::from(r));
    for p in candidates {
        if !p.exists() {
            continue;
        }
        let mut os = p.as_os_str().to_os_string();
        os.push(format!(".bak-{stamp}"));
        // Stamped names never collide within one clear (seconds resolution),
        // but a stale same-name file from a clock skew would block the
        // rename - remove it first; the archive replaces whatever was there.
        let _ = std::fs::remove_file(PathBuf::from(&os));
        if std::fs::rename(&p, PathBuf::from(&os)).is_err() {
            // Rename failed (locked file, cross-device oddity): fall back to
            // deletion so the clear still resets the view.
            let _ = std::fs::remove_file(&p);
        }
    }
    prune_old_archives(&path);
}

/// RETENTION (2026-12-10 review hardening): every clear leaves up to two
/// `.bak-<stamp>` siblings, and nothing else ever removed them - an
/// unbounded drip of archives in ~/.kai. Keep only the newest
/// `LEDGER_BAK_KEEP` archives of THIS ledger (file stem prefix + `.bak-`
/// marker; the stamp suffix sorts lexicographically, oldest first) and drop
/// the rest. Best-effort: a locked archive just survives one more clear.
const LEDGER_BAK_KEEP: usize = 20;

fn prune_old_archives(path: &Path) {
    let Some(dir) = path.parent() else {
        return;
    };
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut baks: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            (n.starts_with(stem) && n.contains(".bak-")).then_some(n)
        })
        .collect();
    if baks.len() <= LEDGER_BAK_KEEP {
        return;
    }
    baks.sort();
    let excess = baks.len() - LEDGER_BAK_KEEP;
    for name in baks.into_iter().take(excess) {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn temp_path(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "kai-usage-ledger-{tag}-{}.jsonl",
            std::process::id()
        ))
    }

    #[test]
    fn rows_roundtrip_newest_first_with_server_ts() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let p = temp_path("rt");
        let _ = std::fs::remove_file(&p);
        std::env::set_var("KAI_USAGE_LEDGER_PATH", &p);
        usage_ledger_append(
            serde_json::to_string(&vec![
                serde_json::json!({"kind": "usage", "sessionId": "s-1", "modelId": "m-a"}),
                serde_json::json!({"kind": "usage", "sessionId": "s-1", "modelId": "m-b"}),
            ])
            .unwrap(),
        );
        let rows = usage_ledger_read(Some(10)).unwrap();
        assert_eq!(rows.len(), 2);
        // newest first
        assert_eq!(rows[0]["modelId"], "m-b");
        assert_eq!(rows[1]["modelId"], "m-a");
        assert!(rows[0]["ts"].is_number());
        std::env::remove_var("KAI_USAGE_LEDGER_PATH");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn positive_client_ts_is_preserved_zero_is_replaced() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let p = temp_path("ts");
        let _ = std::fs::remove_file(&p);
        std::env::set_var("KAI_USAGE_LEDGER_PATH", &p);
        usage_ledger_append(
            serde_json::to_string(&vec![
                serde_json::json!({"ts": 123, "modelId": "m-a"}), // real client ts → kept
                serde_json::json!({"modelId": "m-b"}),            // absent → server-stamped
                serde_json::json!({"ts": 0, "modelId": "m-c"}),   // legacy bug value → replaced
            ])
            .unwrap(),
        );
        let rows = usage_ledger_read(Some(10)).unwrap();
        assert_eq!(rows.len(), 3); // newest first: m-c, m-b, m-a
        assert_eq!(rows[2]["ts"], 123); // preserved
        // m-b and m-c both get the server stamp (> any plausible client 0/absent)
        assert!(rows[1]["ts"].as_i64().unwrap() > 123);
        assert!(rows[0]["ts"].as_i64().unwrap() > 123);
        assert_ne!(rows[0]["ts"], 0);
        std::env::remove_var("KAI_USAGE_LEDGER_PATH");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn clear_archives_instead_of_deleting() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let p = temp_path("clear");
        let _ = std::fs::remove_file(&p);
        std::env::set_var("KAI_USAGE_LEDGER_PATH", &p);
        usage_ledger_append(serde_json::to_string(&vec![
            serde_json::json!({"modelId": "m-a"}),
        ])
        .unwrap());
        usage_ledger_clear();
        // The view resets...
        let rows = usage_ledger_read(Some(10)).unwrap();
        assert!(rows.is_empty());
        // ...but the history survives as a dated .bak sibling (2026-12-10:
        // the clear used to destroy the only frozen price-snapshot history;
        // the Gemini cost analysis died on exactly that).
        let baks: Vec<_> = std::fs::read_dir(p.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                n.starts_with("kai-usage-ledger-clear-")
                    && n.contains(".jsonl.bak-")
                    && !n.ends_with(".jsonl")
            })
            .collect();
        assert!(!baks.is_empty(), "clear must leave a .bak-<stamp> archive");
        std::env::remove_var("KAI_USAGE_LEDGER_PATH");
        let _ = std::fs::remove_file(&p);
        for e in baks {
            let _ = std::fs::remove_file(e.path());
        }
    }

    #[test]
    fn clear_prunes_archives_beyond_retention_cap() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let p = temp_path("retain");
        let _ = std::fs::remove_file(&p);
        std::env::set_var("KAI_USAGE_LEDGER_PATH", &p);
        // Seed 25 old archives next to the ledger (same stem, `.bak-` marker,
        // zero-padded stamps so lexicographic == chronological).
        let dir = p.parent().unwrap();
        let mut seeded: Vec<PathBuf> = Vec::new();
        for i in 0..25 {
            let f = dir.join(format!("{}.bak-20260101-{:04}", p.file_name().unwrap().to_string_lossy(), i));
            std::fs::write(&f, b"[]").unwrap();
            seeded.push(f);
        }
        // One live row so the clear actually archives something.
        std::fs::write(&p, b"{\"modelId\":\"m-a\"}\n").unwrap();
        usage_ledger_clear();
        let mut remaining: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                (n.starts_with(&*p.file_stem().unwrap().to_string_lossy()) && n.contains(".bak-"))
                    .then_some(n)
            })
            .collect();
        remaining.sort();
        assert_eq!(
            remaining.len(),
            LEDGER_BAK_KEEP,
            "retention must cap archives at {LEDGER_BAK_KEEP}"
        );
        // The newest seed survives; the oldest was dropped.
        assert!(remaining.iter().any(|n| n.ends_with("-0024")));
        assert!(!remaining.iter().any(|n| n.ends_with("-0000")));
        std::env::remove_var("KAI_USAGE_LEDGER_PATH");
        let _ = std::fs::remove_file(&p);
        for i in 0..25 {
            let _ = std::fs::remove_file(dir.join(format!(
                "{}.bak-20260101-{:04}",
                p.file_name().unwrap().to_string_lossy(),
                i
            )));
        }
    }
}
