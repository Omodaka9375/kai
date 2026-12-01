//! Pure-Rust per-session verbatim chunk store (int8 unit vectors + hybrid search).
//!
//! Avoids pulling `rusqlite` / C SQLite into `src-tauri` while matching Python
//! MemoChain's hybrid recall scoring (0.65 cosine + 0.35 lexical overlap),
//! 6,000-row cap, insert-time semantic dedupe (cosine > 0.95 against the last
//! 200 chunks), and use-count (`hits`) priority eviction. Verification and SP1
//! proving never read chunks; they operate purely on `capsule.bin`,
//! `meta.json`, and `receipts.jsonl`.

use super::core::{quantize_i8, EMBED_DIM};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

/// Chunk-store row cap (raised from 2000 -> 6000 in 2026-11-28 longevity
/// upgrade: int8 rows are ~2.6 KB each so 6,000 rows ≈ 15 MB per session).
pub const MAX_CHUNKS_DEFAULT: usize = 6000;

/// Window of recent chunks checked for insert-time semantic dedupe.
pub const DEDUPE_RECENT_WINDOW: usize = 200;

/// Cosine similarity threshold above which an older chunk in the recent
/// window is checked with Jaccard token overlap before dedupe replacement.
pub const DEDUPE_COS_THRESHOLD: f64 = 0.95;

/// Lexical Jaccard threshold required alongside `DEDUPE_COS_THRESHOLD` so
/// near-identical boilerplates merge without collapsing distinct short notes
/// that differ on a key identifier (e.g. port 8080 vs port 9443).
pub const DEDUPE_JACCARD_THRESHOLD: f64 = 0.85;

const CHUNKS_MAGIC_V1: [u8; 4] = *b"MCC1";
const CHUNKS_MAGIC_V2: [u8; 4] = *b"MCC2";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredChunk {
    pub step: u64,
    pub msg_hash: String,
    pub role: String,
    pub text: String,
    pub scale: f32,
    pub vec: Vec<i8>,
    /// Number of times this chunk was returned in a recall query. Used by
    /// eviction so frequently recalled early facts survive longer than
    /// unreferenced chatter.
    pub hits: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecalledChunk {
    pub score: f64,
    pub step: u64,
    pub role: String,
    pub text: String,
}

/// Binary layout:
///   v1 ("MCC1", legacy read-only compat):
///     magic(4) | count(u32 LE) |
///     repeated `count` times:
///       step(u64 LE) | hash_len(u32) | hash_utf8 | role_len(u32) | role_utf8 |
///       text_len(u32) | text_utf8 | scale(f32 LE) | dim(u32 LE) | vec_i8[dim]
///   v2 ("MCC2", current write format):
///     same as v1, with `hits(u32 LE)` appended right after `vec_i8[dim]`.
pub fn load_chunks(path: &Path) -> Result<Vec<StoredChunk>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read(path).map_err(|e| format!("read chunks failed: {e}"))?;
    if raw.len() < 8 {
        return Err("chunks file truncated".into());
    }
    let version = if raw[0..4] == CHUNKS_MAGIC_V2 {
        2u8
    } else if raw[0..4] == CHUNKS_MAGIC_V1 {
        1u8
    } else {
        return Err("invalid chunks file magic".into());
    };
    let count = u32::from_le_bytes(raw[4..8].try_into().unwrap()) as usize;
    let mut pos = 8usize;
    let mut out = Vec::with_capacity(count.min(MAX_CHUNKS_DEFAULT));

    for _ in 0..count {
        if pos + 8 > raw.len() {
            return Err("chunks file truncated at step".into());
        }
        let step = u64::from_le_bytes(raw[pos..pos + 8].try_into().unwrap());
        pos += 8;

        let msg_hash = read_str(&raw, &mut pos)?;
        let role = read_str(&raw, &mut pos)?;
        let text = read_str(&raw, &mut pos)?;

        if pos + 8 > raw.len() {
            return Err("chunks file truncated at vec header".into());
        }
        let scale = f32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
        pos += 4;
        let dim = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;

        if pos + dim > raw.len() {
            return Err("chunks file truncated at vec bytes".into());
        }
        let vec: Vec<i8> = raw[pos..pos + dim].iter().map(|&b| b as i8).collect();
        pos += dim;

        let hits = if version >= 2 {
            if pos + 4 > raw.len() {
                return Err("chunks file truncated at hits".into());
            }
            let h = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
            pos += 4;
            h
        } else {
            0
        };

        out.push(StoredChunk {
            step,
            msg_hash,
            role,
            text,
            scale,
            vec,
            hits,
        });
    }
    Ok(out)
}

pub fn save_chunks(path: &Path, chunks: &[StoredChunk]) -> Result<(), String> {
    let mut buf = Vec::with_capacity(8 + chunks.len() * (EMBED_DIM + 132));
    buf.extend_from_slice(&CHUNKS_MAGIC_V2);
    buf.extend_from_slice(&(chunks.len() as u32).to_le_bytes());

    for c in chunks {
        buf.extend_from_slice(&c.step.to_le_bytes());
        write_str(&mut buf, &c.msg_hash);
        write_str(&mut buf, &c.role);
        write_str(&mut buf, &c.text);
        buf.extend_from_slice(&c.scale.to_le_bytes());
        buf.extend_from_slice(&(c.vec.len() as u32).to_le_bytes());
        buf.extend(c.vec.iter().map(|&v| v as u8));
        buf.extend_from_slice(&c.hits.to_le_bytes());
    }

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let tmp = path.with_extension("bin.tmp");
    fs::write(&tmp, &buf).map_err(|e| format!("write chunks tmp failed: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("rename chunks tmp failed: {e}"))?;
    Ok(())
}

/// Normalize an f32 vector to unit length.
fn normalize_f32(embed: &[f32]) -> Vec<f32> {
    let norm = embed.iter().map(|&v| v * v).sum::<f32>().sqrt();
    if norm > 0.0 {
        embed.iter().map(|&v| v / norm).collect()
    } else {
        embed.to_vec()
    }
}

/// Cosine similarity between a unit-norm f32 query vector and a stored int8
/// unit-vector chunk.
#[inline]
fn cos_unit_vs_stored(q_unit: &[f32], c: &StoredChunk) -> f64 {
    if c.vec.len() != q_unit.len() || c.scale <= 0.0 {
        return 0.0;
    }
    let mut dot = 0.0f32;
    for (&qv, &cv) in q_unit.iter().zip(c.vec.iter()) {
        dot += qv * (cv as f32);
    }
    (dot * c.scale) as f64
}

/// Append new entries:
/// 1. Exact `msg_hash` dedupe (unchanged).
/// 2. Insert-time semantic dedupe (Change 2): check cosine similarity against
///    the last `DEDUPE_RECENT_WINDOW` (200) chunks; any match with
///    `cos > DEDUPE_COS_THRESHOLD` (0.95) is deleted so the newer statement
///    wins (carrying forward the replaced chunk's max hit count so an updated
///    heavily-used fact does not lose its priority).
/// 3. Use-count priority eviction (Change 4): when `chunks.len() > max_chunks`,
///    evict lowest `hits` first, breaking ties by oldest index (instead of
///    pure FIFO).
pub fn append_chunks(
    path: &Path,
    step: u64,
    entries: &[(String, String, String, Vec<f32>)],
    max_chunks: usize,
) -> Result<usize, String> {
    let mut chunks = load_chunks(path).unwrap_or_default();
    let mut seen: HashSet<String> = chunks.iter().map(|c| c.msg_hash.clone()).collect();

    for (msg_hash, role, text, embed) in entries {
        if !seen.insert(msg_hash.clone()) {
            continue;
        }
        let unit = normalize_f32(embed);
        let (vec, scale) = quantize_i8(embed);

        // Insert-time semantic dedupe against the last DEDUPE_RECENT_WINDOW chunks
        // (same role, cosine >= threshold AND lexical Jaccard >= 0.85, matching
        // MemoChain v0.2.0 so distinct identifier variants never collapse).
        let win_start = chunks.len().saturating_sub(DEDUPE_RECENT_WINDOW);
        let mut carried_hits = 0u32;
        if scale > 0.0 {
            let new_toks = lexical_tokens(text);
            let mut drop_indices: Vec<usize> = Vec::new();
            for (idx, chunk) in chunks.iter().enumerate().skip(win_start) {
                if chunk.role != *role {
                    continue;
                }
                if cos_unit_vs_stored(&unit, chunk) >= DEDUPE_COS_THRESHOLD {
                    let old_toks = lexical_tokens(&chunk.text);
                    let union_len = new_toks.union(&old_toks).count();
                    let jaccard = if union_len == 0 {
                        1.0
                    } else {
                        new_toks.intersection(&old_toks).count() as f64 / union_len as f64
                    };
                    if jaccard >= DEDUPE_JACCARD_THRESHOLD {
                        carried_hits = carried_hits.max(chunk.hits);
                        drop_indices.push(idx);
                    }
                }
            }
            for idx in drop_indices.into_iter().rev() {
                let removed = chunks.remove(idx);
                seen.remove(&removed.msg_hash);
            }
        }

        chunks.push(StoredChunk {
            step,
            msg_hash: msg_hash.clone(),
            role: role.clone(),
            text: text.clone(),
            scale,
            vec,
            hits: carried_hits,
        });
    }

    // Use-count eviction: drop lowest-hit rows first, breaking ties by oldest
    // position (smallest original index). Preserves relative insertion order
    // for all surviving chunks.
    if max_chunks > 0 && chunks.len() > max_chunks {
        let drop_n = chunks.len() - max_chunks;
        let mut order: Vec<(u32, usize)> = chunks
            .iter()
            .enumerate()
            .map(|(i, c)| (c.hits, i))
            .collect();
        order.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        let evict_set: HashSet<usize> = order.into_iter().take(drop_n).map(|(_, i)| i).collect();
        let mut idx = 0usize;
        chunks.retain(|_| {
            let keep = !evict_set.contains(&idx);
            idx += 1;
            keep
        });
    }

    save_chunks(path, &chunks)?;
    Ok(chunks.len())
}

/// True when a token carries identifier structure (digit or path/code/key punctuation).
fn is_ident_token(tok: &str) -> bool {
    tok.chars()
        .any(|ch| ch.is_ascii_digit() || matches!(ch, '_' | '.' | '/' | ':' | '-'))
}

/// Identifier-aware tokenizer (MemoChain v0.2.0 parity + 2026-12-01
/// single-digit fix, proxy ablation bug 2):
/// - extracts `[a-z0-9_./:-]` spans
/// - keeps single-character spans when they carry a digit ("turn 1", "step 5")
///   - before the fix these were silently dropped, so "turn 1"-style
///     questions could never retrieve the right chunk (the same top-K came
///     back for every question)
/// - strips outer punctuation (`._:/-`) so `TK-1005:` matches `tk-1005`
/// - splits on `:` so `host:5433` matches `host`, `5433`, AND `host:5433`
/// - indexes ADJACENT word+number pairs as `word#number` ("turn 1" ->
///   `turn#1`, "port 8080" -> `port#8080`) and they carry identifier
///   structure via `is_ident_token`, so "what happened in turn 1" boosts the
///   turn-1 chunk over turn-2/turn-3 chunks on the exact-identifier score.
fn lexical_tokens(text: &str) -> HashSet<String> {
    // Pass 1: ordered raw spans. Order + adjacency are needed for the
    // word#number pair synthesis below, so this pass collects a Vec instead
    // of building the set directly.
    let mut spans: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in text.chars() {
        let lc = ch.to_ascii_lowercase();
        let ok = lc.is_ascii_alphanumeric() || matches!(lc, '_' | '.' | '/' | ':' | '-');
        if ok {
            cur.push(lc);
        } else if !cur.is_empty() {
            spans.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        spans.push(cur);
    }

    let strip = |s: &str| s.trim_matches(|c| matches!(c, '.' | '_' | ':' | '/' | '-')).to_string();
    let is_digit_span = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit());

    // Pass 2: stripped tokens + colon-split pieces. A token is kept when it
    // has >= 2 chars OR carries a digit - the digit rule is what keeps "1"
    // alive. Single letters without digits stay dropped (noise).
    let mut set = HashSet::new();
    let mut stripped: Vec<String> = Vec::with_capacity(spans.len());
    for raw in &spans {
        let s = strip(raw);
        if s.is_empty() {
            continue;
        }
        if s.chars().any(|c| c.is_ascii_digit()) {
            stripped.push(s.clone());
            set.insert(s);
            if raw.contains(':') {
                for piece in raw.split(':') {
                    let p = strip(piece);
                    if !p.is_empty() && (p.len() >= 2 || p.chars().any(|c| c.is_ascii_digit())) {
                        set.insert(p);
                    }
                }
            }
        } else if s.len() >= 2 {
            stripped.push(s.clone());
            set.insert(s);
        }
    }

    // Pass 3: adjacent word+number pair tokens. The `#` separator is
    // SYNTHESIZED here only - it is not in the span charset, so a pair token
    // can never collide with a token parsed out of real text. Query and
    // chunk sides run the same tokenizer, so "turn 1" in a question matches
    // "turn 1" in a chunk exactly, independent of the surrounding prose.
    for pair in stripped.windows(2) {
        let (a, b) = (pair[0].as_str(), pair[1].as_str());
        let a_num = is_digit_span(a);
        let b_num = is_digit_span(b);
        if a_num && !b_num {
            set.insert(format!("{b}#{a}"));
        } else if b_num && !a_num {
            set.insert(format!("{a}#{b}"));
        }
    }
    set
}

/// Hybrid RRF + exact-identifier search (MemoChain v0.2.0 parity):
/// fuses dense cosine ranks with lexical overlap ranks via Reciprocal Rank
/// Fusion (k=60), plus direct cosine, lexical overlap, and a 0.30 exact-
/// identifier boost whenever the query contains codes/paths/ports/keys
/// (e.g. `TK-1005:`, `svc_node_05`, `db.internal:5433`). Increments `hits`
/// on every returned chunk and persists the updated hit counts back to
/// `chunks.bin`.
pub fn search_chunks(
    path: &Path,
    query_text: &str,
    query_embed: &[f32],
    top_k: usize,
) -> Result<Vec<RecalledChunk>, String> {
    if top_k == 0 || !path.exists() {
        return Ok(Vec::new());
    }
    let mut chunks = load_chunks(path)?;
    if chunks.is_empty() {
        return Ok(Vec::new());
    }

    let q = normalize_f32(query_embed);
    let q_toks = lexical_tokens(query_text);
    let q_ident_toks: HashSet<&String> = q_toks.iter().filter(|t| is_ident_token(t)).collect();

    let n = chunks.len();
    let mut cos_scores = vec![0.0f64; n];
    let mut lex_scores = vec![0.0f64; n];
    let mut ident_scores = vec![0.0f64; n];

    for (idx, c) in chunks.iter().enumerate() {
        cos_scores[idx] = cos_unit_vs_stored(&q, c);
        if !q_toks.is_empty() {
            let c_toks = lexical_tokens(&c.text);
            if !c_toks.is_empty() {
                let overlap = q_toks.intersection(&c_toks).count();
                lex_scores[idx] = overlap as f64 / q_toks.len() as f64;
                if !q_ident_toks.is_empty() {
                    let ident_hits = q_ident_toks
                        .iter()
                        .filter(|t| c_toks.contains(t.as_str()))
                        .count();
                    ident_scores[idx] = ident_hits as f64 / q_ident_toks.len() as f64;
                }
            }
        }
    }

    // Dense ranks (1-based, positive cosine only)
    let mut dense_order: Vec<usize> = (0..n).filter(|&i| cos_scores[i] > 0.0).collect();
    dense_order.sort_by(|&a, &b| cos_scores[b].total_cmp(&cos_scores[a]));
    let mut dense_ranks = vec![0usize; n];
    for (rank, &idx) in dense_order.iter().enumerate() {
        dense_ranks[idx] = rank + 1;
    }

    // Lexical ranks (1-based, positive overlap only, weighting identifier hits first)
    let mut lex_order: Vec<usize> = (0..n)
        .filter(|&i| lex_scores[i] > 0.0 || ident_scores[i] > 0.0)
        .collect();
    lex_order.sort_by(|&a, &b| {
        let sa = ident_scores[a] * 2.0 + lex_scores[a];
        let sb = ident_scores[b] * 2.0 + lex_scores[b];
        sb.total_cmp(&sa)
    });
    let mut lex_ranks = vec![0usize; n];
    for (rank, &idx) in lex_order.iter().enumerate() {
        lex_ranks[idx] = rank + 1;
    }

    const RRF_K: f64 = 60.0;
    let rrf_max = 2.0 / (RRF_K + 1.0);
    let has_ident = !q_ident_toks.is_empty();

    let mut scored: Vec<(f64, usize)> = Vec::with_capacity(n);
    for idx in 0..n {
        let mut rrf = 0.0;
        if dense_ranks[idx] > 0 {
            rrf += 1.0 / (RRF_K + dense_ranks[idx] as f64);
        }
        if lex_ranks[idx] > 0 {
            rrf += 1.0 / (RRF_K + lex_ranks[idx] as f64);
        }
        let rrf_norm = rrf / rrf_max;
        let cos_pos = cos_scores[idx].max(0.0);
        let lex = lex_scores[idx];
        let ident = ident_scores[idx];
        let score = if has_ident {
            0.35 * rrf_norm + 0.25 * cos_pos + 0.10 * lex + 0.30 * ident
        } else {
            0.50 * rrf_norm + 0.35 * cos_pos + 0.15 * lex
        };
        scored.push((score, idx));
    }

    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    let top: Vec<(f64, usize)> = scored.into_iter().take(top_k).collect();

    let mut results = Vec::with_capacity(top.len());
    for (score, idx) in &top {
        chunks[*idx].hits = chunks[*idx].hits.saturating_add(1);
        let c = &chunks[*idx];
        results.push(RecalledChunk {
            score: (score * 10_000.0).round() / 10_000.0,
            step: c.step,
            role: c.role.clone(),
            text: c.text.clone(),
        });
    }

    // Best-effort hit-count persistence: never fail a recall if disk write fails.
    let _ = save_chunks(path, &chunks);

    Ok(results)
}

fn write_str(buf: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    buf.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    buf.extend_from_slice(bytes);
}

fn read_str(raw: &[u8], pos: &mut usize) -> Result<String, String> {
    if *pos + 4 > raw.len() {
        return Err("chunks file truncated at string len".into());
    }
    let len = u32::from_le_bytes(raw[*pos..*pos + 4].try_into().unwrap()) as usize;
    *pos += 4;
    if *pos + len > raw.len() {
        return Err("chunks file truncated at string bytes".into());
    }
    let s = String::from_utf8(raw[*pos..*pos + len].to_vec())
        .map_err(|e| format!("invalid utf8 in chunks: {e}"))?;
    *pos += len;
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::memochain::core::hash_embed;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kai-memochain-chunks-{}-{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn chunk_store_roundtrip_dedup_fifo_and_search() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("chunks.bin");

        let e1 = (
            "h1".into(),
            "user".into(),
            "deploy api server on port 8080".into(),
            hash_embed("deploy api server on port 8080"),
        );
        let e2 = (
            "h2".into(),
            "assistant".into(),
            "switched database to postgres 16".into(),
            hash_embed("switched database to postgres 16"),
        );
        let e1_dup = e1.clone();

        let count = append_chunks(&path, 1, &[e1, e2, e1_dup], 6000).unwrap();
        assert_eq!(count, 2);

        let hits = search_chunks(
            &path,
            "which port is the api server",
            &hash_embed("which port is the api server"),
            2,
        )
        .unwrap();
        assert_eq!(hits.len(), 2);
        assert!(
            hits[0].text.contains("8080"),
            "expected port 8080 hit first, got {:?}",
            hits
        );

        // Both chunks were recalled once -> tie on hits (1 vs 1), so cap=2
        // with a fresh 0-hit entry evicts the 0-hit entry? Wait: let's test
        // pure zero-hit FIFO tie-break separately and hits priority below.
        let loaded = load_chunks(&path).unwrap();
        assert_eq!(loaded[0].hits, 1);
        assert_eq!(loaded[1].hits, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn insert_time_semantic_dedupe_replaces_near_duplicate_and_keeps_distinct() {
        let dir = temp_dir("dedupe");
        let path = dir.join("chunks.bin");

        let original = "Tool output: pnpm exec tsc --noEmit completed cleanly with 0 errors and 0 warnings across all modules in the workspace build.";
        let near_dup = "Tool output: pnpm exec tsc --noEmit completed cleanly with 0 errors and 0 warnings across all modules in the workspace build!";
        let distinct = "Staging telemetry collector listens on host ops-telemetry-04 port 9443.";

        let e1 = ("h1".into(), "tool".into(), original.into(), hash_embed(original));
        let e2 = ("h2".into(), "user".into(), distinct.into(), hash_embed(distinct));
        append_chunks(&path, 1, &[e1, e2], 6000).unwrap();
        assert_eq!(load_chunks(&path).unwrap().len(), 2);

        // Insert near-duplicate with a DIFFERENT msg_hash: cosine > 0.95 -> replaces h1.
        let e3 = ("h3".into(), "tool".into(), near_dup.into(), hash_embed(near_dup));
        let count = append_chunks(&path, 2, &[e3], 6000).unwrap();
        assert_eq!(count, 2, "near-duplicate should replace older row, not grow store");
        let loaded = load_chunks(&path).unwrap();
        assert_eq!(loaded[0].msg_hash, "h2");
        assert_eq!(loaded[1].msg_hash, "h3");
        assert_eq!(loaded[1].text, near_dup);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hits_eviction_keeps_recalled_early_chunk_over_unreferenced_newer_chunks() {
        let dir = temp_dir("hits-evict");
        let path = dir.join("chunks.bin");

        let early = (
            "h_early".into(),
            "user".into(),
            "production database runs postgres 16 in frankfurt".into(),
            hash_embed("production database runs postgres 16 in frankfurt"),
        );
        let mid1 = (
            "h_mid1".into(),
            "tool".into(),
            "random build log line alpha bravo charlie".into(),
            hash_embed("random build log line alpha bravo charlie"),
        );
        let mid2 = (
            "h_mid2".into(),
            "tool".into(),
            "another unrelated compiler notice delta echo".into(),
            hash_embed("another unrelated compiler notice delta echo"),
        );
        append_chunks(&path, 1, &[early, mid1, mid2], 10).unwrap();

        // Recall the early chunk so its hits becomes 1 while mid1/mid2 stay 0.
        let found = search_chunks(
            &path,
            "postgres frankfurt database",
            &hash_embed("postgres frankfurt database"),
            1,
        )
        .unwrap();
        assert_eq!(found[0].text, "production database runs postgres 16 in frankfurt");

        // Now append a 4th chunk with max_chunks=3: mid1 (hits=0, oldest) MUST
        // be evicted instead of h_early (hits=1).
        let late = (
            "h_late".into(),
            "user".into(),
            "new deployment pipeline uses cargo nextest".into(),
            hash_embed("new deployment pipeline uses cargo nextest"),
        );
        let count = append_chunks(&path, 2, &[late], 3).unwrap();
        assert_eq!(count, 3);
        let hashes: Vec<String> = load_chunks(&path).unwrap().into_iter().map(|c| c.msg_hash).collect();
        assert!(hashes.contains(&"h_early".to_string()), "recalled early chunk must survive eviction: {hashes:?}");
        assert!(!hashes.contains(&"h_mid1".to_string()), "oldest 0-hit chunk should be evicted first: {hashes:?}");
        assert!(hashes.contains(&"h_mid2".to_string()));
        assert!(hashes.contains(&"h_late".to_string()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_mcc1_file_loads_with_zero_hits_and_upgrades_on_save() {
        let dir = temp_dir("mcc1-compat");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("chunks.bin");

        // Hand-craft a valid MCC1 v1 binary file (no trailing hits u32).
        let embed = hash_embed("legacy session memory entry");
        let (vec, scale) = quantize_i8(&embed);
        let mut buf = Vec::new();
        buf.extend_from_slice(&CHUNKS_MAGIC_V1);
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&7u64.to_le_bytes());
        write_str(&mut buf, "legacy_hash");
        write_str(&mut buf, "user");
        write_str(&mut buf, "legacy session memory entry");
        buf.extend_from_slice(&scale.to_le_bytes());
        buf.extend_from_slice(&(vec.len() as u32).to_le_bytes());
        buf.extend(vec.iter().map(|&v| v as u8));
        fs::write(&path, &buf).unwrap();

        let loaded = load_chunks(&path).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].msg_hash, "legacy_hash");
        assert_eq!(loaded[0].step, 7);
        assert_eq!(loaded[0].hits, 0);

        // Searching increments hits and writes MCC2.
        let hits = search_chunks(&path, "legacy session", &hash_embed("legacy session"), 1).unwrap();
        assert_eq!(hits.len(), 1);
        let raw = fs::read(&path).unwrap();
        assert_eq!(&raw[0..4], &CHUNKS_MAGIC_V2);
        assert_eq!(load_chunks(&path).unwrap()[0].hits, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn identifier_aware_recall_matches_colon_and_punctuated_tokens() {
        let dir = temp_dir("ident-recall");
        let path = dir.join("chunks.bin");

        let noise1 = (
            "n1".into(),
            "assistant".into(),
            "Discussing general ticket routing and database connection status across environments.".into(),
            hash_embed("Discussing general ticket routing and database connection status across environments."),
        );
        let target_ticket = (
            "t1".into(),
            "user".into(),
            "Tracked under TK-1005: rotate credentials on db.internal:5433 before Friday.".into(),
            hash_embed("Tracked under TK-1005: rotate credentials on db.internal:5433 before Friday."),
        );
        let noise2 = (
            "n2".into(),
            "assistant".into(),
            "Ticket TK-2099 was closed after updating cache.internal:6379.".into(),
            hash_embed("Ticket TK-2099 was closed after updating cache.internal:6379."),
        );
        append_chunks(&path, 1, &[noise1, target_ticket, noise2], 6000).unwrap();

        // Query with trailing punctuation on identifier (`TK-1005?`) must rank t1 #1.
        let hits = search_chunks(
            &path,
            "What is the status of TK-1005?",
            &hash_embed("What is the status of TK-1005?"),
            2,
        )
        .unwrap();
        assert!(
            hits[0].text.contains("TK-1005"),
            "expected TK-1005 chunk #1, got {:?}",
            hits
        );

        // Query with port split on `:` (`5433`) must match `db.internal:5433`.
        let port_hits = search_chunks(
            &path,
            "Which host uses port 5433?",
            &hash_embed("Which host uses port 5433?"),
            2,
        )
        .unwrap();
        assert!(
            port_hits[0].text.contains("db.internal:5433"),
            "expected db.internal:5433 chunk #1, got {:?}",
            port_hits
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn single_digit_turn_number_recall_ranks_the_right_turn_first() {
        // Proxy ablation bug 2 (2026-12-01): retrieval dropped single-digit
        // tokens, so "turn 1"-style questions returned the same top chunks for
        // every question. Digit-span retention + word#number pair tokens must
        // rank the RIGHT turn first for each question.
        let dir = temp_dir("turn-numbers");
        let path = dir.join("chunks.bin");

        let t1 = "In turn 1 the team chose Postgres 16 for the ledger service.";
        let t2 = "In turn 2 the team switched the cache to Redis 7.";
        let t3 = "In turn 3 the team renamed the staging cluster.";
        append_chunks(
            &path,
            1,
            &[
                ("h1".into(), "user".into(), t1.into(), hash_embed(t1)),
                ("h2".into(), "user".into(), t2.into(), hash_embed(t2)),
                ("h3".into(), "user".into(), t3.into(), hash_embed(t3)),
            ],
            6000,
        )
        .unwrap();

        for (query, want) in [
            ("what did we decide in turn 1", t1),
            ("what happened in turn 2", t2),
            ("turn 3 summary", t3),
        ] {
            let hits = search_chunks(&path, query, &hash_embed(query), 3).unwrap();
            assert!(
                hits[0].text == want,
                "query {query:?} ranked {:?} first, wanted {want:?}",
                hits.iter().map(|h| h.text.as_str()).collect::<Vec<_>>()
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn semantic_dedupe_preserves_distinct_identifier_variants() {
        let dir = temp_dir("dedupe-jaccard");
        let path = dir.join("chunks.bin");

        let a = "Service svc_node_01 listens on port 5433.";
        let b = "Service svc_node_02 listens on port 5434.";
        append_chunks(
            &path,
            1,
            &[
                ("h1".into(), "user".into(), a.into(), hash_embed(a)),
                ("h2".into(), "user".into(), b.into(), hash_embed(b)),
            ],
            6000,
        )
        .unwrap();
        // Low Jaccard overlap (different node + port) -> both must survive.
        let loaded = load_chunks(&path).unwrap();
        assert_eq!(loaded.len(), 2, "distinct identifier variants must not collapse");

        let _ = fs::remove_dir_all(&dir);
    }
}
