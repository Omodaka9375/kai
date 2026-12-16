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

/// Rotate the ledger when it exceeds 2 MB. One row is ~430 bytes, so 2 MB is
/// roughly 5k requests. Up to `GENERATIONS` rotated files are kept (32 MB
/// total ≈ 75k rows ≈ 30+ days of heavy use) so the Cost Tracker's 30d/6mo
/// ranges have real data behind them instead of the newest couple of days.
const ROTATE_BYTES: u64 = 2 * 1024 * 1024;

/// Rotated generations kept on disk: `.1` (newest) … `.16` (oldest), plus
/// the live file. Raised from a single `.1` sibling (2026-12-16): one
/// rotation kept only ~4 MB, so any range longer than a few days truncated.
const GENERATIONS: usize = 16;

/// Hard cap on rows returned by one read. Sized above the full retention
/// (17 × 2 MB ≈ 80k rows) so a 30-day read never truncates on the cap.
const READ_LIMIT: usize = 100_000;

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

/// Rotate `<file>` → `<file>.1` when over the cap (best-effort), shifting
/// older generations down and dropping the oldest past `GENERATIONS`.
fn rotate_if_needed(path: &std::path::Path) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.len() < ROTATE_BYTES {
        return;
    }
    rotate_now(path);
}

/// Path of generation `n`: 0 is the live file, n >= 1 is the rotated
/// sibling `<file>.n` (1 = newest rotation).
fn generation_path(path: &Path, n: usize) -> PathBuf {
    if n == 0 {
        return path.to_path_buf();
    }
    let mut p = path.as_os_str().to_os_string();
    p.push(format!(".{n}"));
    PathBuf::from(p)
}

/// Shift `.n` → `.n+1` (dropping the oldest past `GENERATIONS`) and move
/// the live file into `.1`. Best-effort: a locked file just stays put.
fn rotate_now(path: &Path) {
    let _ = std::fs::remove_file(generation_path(path, GENERATIONS));
    for n in (1..GENERATIONS).rev() {
        let from = generation_path(path, n);
        if !from.exists() {
            continue;
        }
        let to = generation_path(path, n + 1);
        // rename fails on an existing target on Windows - remove first.
        // NOTE: the removed target is delete-pending until the reader's
        // handle closes, so the rename below can legitimately fail with
        // ACCESS_DENIED on Windows. In that case the SOURCE STAYS PUT - a
        // generation is never deleted as a fallback (the ledger is
        // unreconstructable history; the rotation can retry next append).
        let _ = std::fs::remove_file(&to);
        let _ = std::fs::rename(&from, &to);
    }
    let first = generation_path(path, 1);
    let _ = std::fs::remove_file(&first);
    let _ = std::fs::rename(path, &first);
}

/// Read ledger rows, NEWEST first (capped at READ_LIMIT). Corrupt lines are
/// skipped, not fatal. Walks the live file, then `.1`, `.2`, … `.GENERATIONS`
/// — within a file lines are oldest→newest, so each file is walked in
/// reverse. Stops as soon as `limit` rows are collected, so a small limit
/// never parses older generations.
#[tauri::command]
pub fn usage_ledger_read(limit: Option<u32>) -> Result<Vec<serde_json::Value>, String> {
    let limit = limit.unwrap_or(2000).clamp(1, READ_LIMIT as u32) as usize;
    let path = ledger_path()?;
    let mut rows: Vec<serde_json::Value> = Vec::new();
    for n in 0..=GENERATIONS {
        let candidate = generation_path(&path, n);
        let Ok(f) = File::open(&candidate) else {
            continue;
        };
        let mut file_rows: Vec<serde_json::Value> = Vec::new();
        for line in BufReader::new(f).lines() {
            let Ok(line) = line else { continue };
            if line.trim().is_empty() {
                continue;
            }
            if let Ok(row) = serde_json::from_str::<serde_json::Value>(&line) {
                file_rows.push(row);
            }
        }
        for row in file_rows.into_iter().rev() {
            rows.push(row);
            if rows.len() >= limit {
                return Ok(rows);
            }
        }
    }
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
    // LOCK: clear runs on the settings webview while appends run on the
    // main window - the two are genuinely concurrent (per-webview IPC
    // ordering does NOT serialize them). Without this lock an append in
    // flight during the renames lands in the archive (or on a
    // delete-pending handle) and its rows silently vanish from history.
    let _guard = crate::modules::lock::mutex_lock(&LEDGER_LOCK);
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
    let mut candidates = Vec::with_capacity(GENERATIONS + 1);
    for n in 0..=GENERATIONS {
        candidates.push(generation_path(&path, n));
    }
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

/// RETENTION (2026-12-10 review hardening): every clear leaves up to 18
/// `.bak-<stamp>` siblings (one per generation, 0..=16, plus clear-time
/// rotations), and nothing else ever removed them - an unbounded drip of
/// archives in ~/.kai. Keep only the newest `LEDGER_BAK_KEEP` archives of
/// THIS ledger and drop the rest. Best-effort: a locked archive just
/// survives one more clear.
///
/// SORT KEY (2026-12-16 review fix): the stamp lives AFTER `.bak-`, but the
/// names mix generation suffixes (`usage-ledger.jsonl.3.bak-S` vs the live
/// `usage-ledger.jsonl.bak-S`), so a plain byte sort of the full name does
/// NOT order chronologically - every generation archive sorts before the
/// live archive (digit < letter at the `.jsonl.` boundary) and `.10` sorts
/// before `.2` inside a generation. The old `baks.sort()` therefore pruned
/// the NEWEST generation archives while keeping older ones - retention
/// deleted the history it existed to preserve. Sort ascending by the STAMP
/// (oldest clear first - the ones to prune), with a numeric generation
/// tiebreak within the same stamp (higher generation = older rows = drop
/// first among equals).
const LEDGER_BAK_KEEP: usize = 20;

fn archive_sort_key(name: &str) -> (String, u32) {
    // name = "<stem>[.<gen>].bak-<stamp>"
    let (base, stamp) = match name.rsplit_once(".bak-") {
        Some((b, s)) => (b, s.to_string()),
        None => (name, String::new()),
    };
    // Generation: the digits after the final '.' in the base (absent = live).
    let gen = base
        .rsplit('.')
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    (stamp, gen)
}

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
    baks.sort_by_cached_key(|name| archive_sort_key(name));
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
    fn read_walks_all_rotated_generations_newest_first() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let p = temp_path("gens");
        let _ = std::fs::remove_file(&p);
        for n in 1..=GENERATIONS {
            let _ = std::fs::remove_file(generation_path(&p, n));
        }
        std::env::set_var("KAI_USAGE_LEDGER_PATH", &p);
        // Live file: rows 100..102 (newest last). Generation .1: 90..92.
        // Generation .2: 80..82. Older-than-limit rows must stay unreachable
        // in order: newest-first across generations.
        std::fs::write(&p, b"{\"modelId\":\"live-0\",\"ts\":100}\n{\"modelId\":\"live-1\",\"ts\":101}\n").unwrap();
        std::fs::write(generation_path(&p, 1), b"{\"modelId\":\"gen1-0\",\"ts\":90}\n{\"modelId\":\"gen1-1\",\"ts\":91}\n").unwrap();
        std::fs::write(generation_path(&p, 2), b"{\"modelId\":\"gen2-0\",\"ts\":80}\n").unwrap();
        let rows = usage_ledger_read(Some(10)).unwrap();
        let ids: Vec<&str> = rows.iter().filter_map(|r| r["modelId"].as_str()).collect();
        assert_eq!(ids, vec!["live-1", "live-0", "gen1-1", "gen1-0", "gen2-0"]);
        // A small limit stops inside the live file without touching older gens.
        let rows = usage_ledger_read(Some(1)).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["modelId"], "live-1");
        for n in 1..=GENERATIONS {
            let _ = std::fs::remove_file(generation_path(&p, n));
        }
        std::env::remove_var("KAI_USAGE_LEDGER_PATH");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn rotate_shifts_generations_and_drops_the_oldest() {
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let p = temp_path("rot");
        let _ = std::fs::remove_file(&p);
        for n in 1..=GENERATIONS {
            let _ = std::fs::remove_file(generation_path(&p, n));
        }
        // Seed a full generation stack + a live file over the rotate cap.
        for n in 1..=GENERATIONS {
            std::fs::write(generation_path(&p, n), format!("{{\"modelId\":\"gen{n}\"}}\n")).unwrap();
        }
        let big = vec![b'x'; ROTATE_BYTES as usize + 16];
        std::fs::write(&p, &big).unwrap();
        rotate_if_needed(&p);
        // The live file became .1, old .1 became .2, ... old .16 was dropped.
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(
                &std::fs::read_to_string(generation_path(&p, 2)).unwrap()
            )
            .unwrap()["modelId"],
            "gen1"
        );
        assert!(!generation_path(&p, GENERATIONS + 1).exists());
        for n in 1..=GENERATIONS {
            let _ = std::fs::remove_file(generation_path(&p, n));
        }
        std::env::remove_var("KAI_USAGE_LEDGER_PATH");
        let _ = std::fs::remove_file(&p);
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

    #[test]
    fn prune_oldest_stamp_first_across_mixed_generations() {
        // REGRESSION PIN (2026-12-16 review): archive names mix generation
        // suffixes with the stamp, so a full-name byte sort put every
        // generation archive before the live archive and pruned the NEWEST
        // history. The sort key must be the stamp, not the full name.
        let _lock = crate::modules::lock::mutex_lock(&ENV_LOCK);
        let p = temp_path("mixgen");
        let _ = std::fs::remove_file(&p);
        std::env::set_var("KAI_USAGE_LEDGER_PATH", &p);
        let dir = p.parent().unwrap();
        let name = p.file_name().unwrap().to_string_lossy().to_string();
        // Pre-clean stale seeds from a previously aborted run (temp dir is
        // shared; a crashed earlier binary leaves files whose pid differs
        // but whose prefix this test's own cleanup glob wouldn't cover).
        for e in std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()) {
            let n = e.file_name().to_string_lossy().to_string();
            if n.starts_with("kai-usage-ledger-") && n.contains(".bak-") {
                let _ = std::fs::remove_file(e.path());
            }
        }
        // 10 clears' worth of mixed archives: per stamp, gen .10 .2 and the
        // live file. Also a generation whose number sorts BEFORE another's
        // digits (".10" < ".2" byte-wise) to pin the numeric tiebreak.
        let stamps = [
            "20260101-000000", "20260102-000000", "20260103-000000",
            "20260104-000000", "20260105-000000", "20260106-000000",
            "20260107-000000", "20260108-000000", "20260109-000000",
            "20260110-000000",
        ];
        for (i, stamp) in stamps.iter().enumerate() {
            for suffix in ["", ".2", ".10"] {
                let f = dir.join(format!("{name}{suffix}.bak-{stamp}"));
                std::fs::write(&f, b"[]").unwrap();
                let _ = i; // stamps already encode order
            }
        }
        // 30 archives > 20 cap: 10 must be dropped, and they must be the
        // OLDEST STAMPS (all generations of 20260101..20260103 minus 6).
        // With (stamp asc, gen desc) the dropped set is exactly: the 3
        // oldest stamps' 9 archives sorted gen-desc, i.e. every archive of
        // stamps 0 and 1 (6 files) plus gen-.10 and gen-.2 of stamp 2 (2),
        // plus gen-.10 of stamp 3 (1) - any way you cut it, stamp 0's live
        // archive ("...-000000" no suffix) must be GONE and stamp 9's
        // archives must ALL survive.
        let excess = 30 - LEDGER_BAK_KEEP;
        assert_eq!(excess, 10);
        // Simulate the prune directly (clear() would also rename a live
        // file; here we only exercise prune_old_archives).
        prune_old_archives(&p);
        let remaining: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".bak-"))
            .collect();
        assert_eq!(
            remaining.len(),
            LEDGER_BAK_KEEP,
            "unexpected prune outcome: {remaining:?}"
        );
        assert!(
            !remaining
                .iter()
                .any(|n| n.ends_with(".bak-20260101-000000")),
            "oldest stamp's archives must be pruned first"
        );
        for stamp in stamps.iter().skip(4) {
            let live = format!("{name}.bak-{stamp}");
            assert!(
                remaining.iter().any(|n| *n == live),
                "newest stamps' live archives must survive: {live}"
            );
        }
        std::env::remove_var("KAI_USAGE_LEDGER_PATH");
        let _ = std::fs::remove_file(&p);
        for stamp in stamps {
            for suffix in ["", ".2", ".10"] {
                let _ = std::fs::remove_file(dir.join(format!("{name}{suffix}.bak-{stamp}")));
            }
        }
    }
}
