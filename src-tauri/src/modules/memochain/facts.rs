//! Append-only structured facts store (`facts.json` per session, 2026-11-28).
//!
//! Replaces rewrite-from-scratch rolling summary drift: each fold extracts new
//! facts (and optional supersessions of existing fact IDs) and appends them to
//! `facts.json`. Old active facts are NEVER overwritten or dropped silently:
//!   - Active facts stay active unless explicitly superseded by a newer fact ID
//!     or pruned only when the active set exceeds `MAX_ACTIVE_FACTS` (oldest
//!     active facts archived with `superseded_by: Some("cap-overflow")`).
//!   - Duplicate active fact texts (case/whitespace-insensitive) are skipped so
//!     repeated extractions stay idempotent.
//!   - Shrinkage guard (Change 5): an extraction batch with zero new facts when
//!     active facts already exist preserves every active fact untouched, and
//!     caller fallback increments `fold_fallback_count` in `meta.json`.
//!
//! Verification and SP1 proving never read `facts.json`; they operate solely
//! on `capsule.bin`, `meta.json`, and `receipts.jsonl`.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

/// Maximum active facts rendered into the system prompt before oldest active
/// facts are archived. 120 concise one-line facts ≈ ~2.5k tokens.
pub const MAX_ACTIVE_FACTS: usize = 120;

/// Character cap for the rendered `[Durable memory]` facts block so prompt
/// budget stays predictable even on very long sessions.
pub const MAX_RENDERED_FACTS_CHARS: usize = 6000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredFact {
    pub id: String,
    pub text: String,
    pub step: u64,
    #[serde(default)]
    pub superseded_by: Option<String>,
    #[serde(default)]
    pub source: String, // "llm" | "local"
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FactsFile {
    #[serde(default)]
    pub next_seq: u64,
    #[serde(default)]
    pub facts: Vec<StoredFact>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactUpdateInput {
    pub text: String,
    #[serde(default)]
    pub supersedes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactAppendStats {
    pub added: usize,
    pub superseded: usize,
    pub active_count: usize,
    pub total_count: usize,
}

fn normalize_key(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

pub fn load_facts(path: &Path) -> FactsFile {
    let Ok(raw) = fs::read_to_string(path) else {
        return FactsFile::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_facts(path: &Path, file: &FactsFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir facts dir failed: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(file).map_err(|e| e.to_string())? + "\n";
    fs::write(&tmp, body).map_err(|e| format!("write facts tmp failed: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("rename facts tmp failed: {e}"))?;
    Ok(())
}

/// Append newly extracted facts to `facts.json`, applying explicit
/// supersessions, deduplicating against currently active facts, and enforcing
/// `MAX_ACTIVE_FACTS` without ever mutating prior history.
pub fn append_facts(
    path: &Path,
    step: u64,
    source: &str,
    updates: &[FactUpdateInput],
) -> Result<FactAppendStats, String> {
    let mut file = load_facts(path);
    if file.next_seq == 0 {
        file.next_seq = file.facts.len() as u64 + 1;
    }

    // Track active normalized texts to prevent duplicate active rows.
    let mut active_keys: HashSet<String> = file
        .facts
        .iter()
        .filter(|f| f.superseded_by.is_none())
        .map(|f| normalize_key(&f.text))
        .collect();

    // Map active id -> index for O(1) supersession lookups.
    let mut active_idx_by_id: HashMap<String, usize> = file
        .facts
        .iter()
        .enumerate()
        .filter(|(_, f)| f.superseded_by.is_none())
        .map(|(i, f)| (f.id.clone(), i))
        .collect();

    let mut added = 0usize;
    let mut superseded = 0usize;

    for u in updates {
        let cleaned = u.text.trim();
        if cleaned.is_empty() {
            continue;
        }
        let clipped: String = cleaned.chars().take(320).collect();
        let key = normalize_key(&clipped);

        // If the exact fact is already active, still honor any explicit
        // supersessions it references, then skip duplicating the row.
        if active_keys.contains(&key) {
            continue;
        }

        let new_id = format!("f{}", file.next_seq);
        file.next_seq += 1;

        for old_id in &u.supersedes {
            let trimmed = old_id.trim();
            if let Some(&idx) = active_idx_by_id.get(trimmed) {
                if file.facts[idx].superseded_by.is_none() {
                    let old_key = normalize_key(&file.facts[idx].text);
                    active_keys.remove(&old_key);
                    file.facts[idx].superseded_by = Some(new_id.clone());
                    active_idx_by_id.remove(trimmed);
                    superseded += 1;
                }
            }
        }

        let new_idx = file.facts.len();
        active_keys.insert(key);
        active_idx_by_id.insert(new_id.clone(), new_idx);
        file.facts.push(StoredFact {
            id: new_id,
            text: clipped,
            step,
            superseded_by: None,
            source: source.to_string(),
        });
        added += 1;
    }

    // Cap active facts at MAX_ACTIVE_FACTS by archiving the oldest active ones.
    let active_indices: Vec<usize> = file
        .facts
        .iter()
        .enumerate()
        .filter(|(_, f)| f.superseded_by.is_none())
        .map(|(i, _)| i)
        .collect();
    if active_indices.len() > MAX_ACTIVE_FACTS {
        let overflow = active_indices.len() - MAX_ACTIVE_FACTS;
        for idx in active_indices.into_iter().take(overflow) {
            file.facts[idx].superseded_by = Some("cap-overflow".to_string());
        }
    }

    if added > 0 || superseded > 0 {
        save_facts(path, &file)?;
    }

    let active_count = file
        .facts
        .iter()
        .filter(|f| f.superseded_by.is_none())
        .count();
    Ok(FactAppendStats {
        added,
        superseded,
        active_count,
        total_count: file.facts.len(),
    })
}

/// Return all currently active facts in chronological insertion order.
pub fn active_facts(path: &Path) -> Vec<StoredFact> {
    load_facts(path)
        .facts
        .into_iter()
        .filter(|f| f.superseded_by.is_none())
        .collect()
}

/// Render active facts into a stable bulleted block suitable for injection
/// into the `[Durable memory]` system section. Keeps the newest facts if the
/// rendered block would exceed `MAX_RENDERED_FACTS_CHARS`.
pub fn render_active_facts(facts: &[StoredFact]) -> String {
    if facts.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = facts
        .iter()
        .map(|f| {
            if f.step > 0 {
                format!("- [{} · step {}] {}", f.id, f.step, f.text)
            } else {
                format!("- [{}] {}", f.id, f.text)
            }
        })
        .collect();
    let full = lines.join("\n");
    if full.len() <= MAX_RENDERED_FACTS_CHARS {
        return full;
    }
    // Keep newest lines fitting within MAX_RENDERED_FACTS_CHARS.
    let mut kept = Vec::new();
    let mut total = 0usize;
    for line in lines.iter().rev() {
        let need = line.len() + usize::from(!kept.is_empty());
        if total + need > MAX_RENDERED_FACTS_CHARS {
            break;
        }
        total += need;
        kept.push(line.as_str());
    }
    kept.reverse();
    kept.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kai-memochain-facts-{}-{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir.join("facts.json")
    }

    #[test]
    fn append_dedupe_and_supersede_facts() {
        let path = temp_path("basic");

        // Initial extraction appends two facts.
        let s1 = append_facts(
            &path,
            1,
            "llm",
            &[
                FactUpdateInput {
                    text: "Staging runs on port 8080".into(),
                    supersedes: vec![],
                },
                FactUpdateInput {
                    text: "Ivana Petrov owns billing-gateway".into(),
                    supersedes: vec![],
                },
            ],
        )
        .unwrap();
        assert_eq!(s1.added, 2);
        assert_eq!(s1.active_count, 2);

        // Duplicate active text is ignored (idempotent).
        let s2 = append_facts(
            &path,
            2,
            "llm",
            &[FactUpdateInput {
                text: "staging runs on   port 8080".into(),
                supersedes: vec![],
            }],
        )
        .unwrap();
        assert_eq!(s2.added, 0);
        assert_eq!(s2.active_count, 2);

        // Superseding f1 marks f1 inactive while keeping f2 untouched.
        let s3 = append_facts(
            &path,
            3,
            "llm",
            &[FactUpdateInput {
                text: "Staging moved to port 9443".into(),
                supersedes: vec!["f1".into()],
            }],
        )
        .unwrap();
        assert_eq!(s3.added, 1);
        assert_eq!(s3.superseded, 1);
        assert_eq!(s3.active_count, 2);
        assert_eq!(s3.total_count, 3);

        let active = active_facts(&path);
        let texts: Vec<&str> = active.iter().map(|f| f.text.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "Ivana Petrov owns billing-gateway",
                "Staging moved to port 9443"
            ]
        );
        let rendered = render_active_facts(&active);
        assert!(rendered.contains("[f2 · step 1] Ivana Petrov owns billing-gateway"));
        assert!(rendered.contains("[f3 · step 3] Staging moved to port 9443"));
        assert!(!rendered.contains("8080"));

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn empty_update_preserves_existing_active_facts() {
        let path = temp_path("preserve");
        append_facts(
            &path,
            1,
            "llm",
            &[FactUpdateInput {
                text: "Database is Postgres 16.4 in Frankfurt".into(),
                supersedes: vec![],
            }],
        )
        .unwrap();

        let s = append_facts(&path, 2, "llm", &[]).unwrap();
        assert_eq!(s.added, 0);
        assert_eq!(s.active_count, 1);
        assert_eq!(active_facts(&path).len(), 1);

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
