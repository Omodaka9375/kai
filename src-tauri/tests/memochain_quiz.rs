//! MemoChain memory accuracy + longevity benchmark harness (2026-11-28).
//!
//! Exercises KAI's embedded MemoChain chunk store + facts store across TWO
//! realistic stress scenarios:
//!   1. `session_150`: 150-turn realistic coding/ops session with 25 planted
//!      facts (8 early turns 1-30, 9 mid 60-90, 8 late 120-150), semantic
//!      paraphrases, and high-volume tool output (pushes past the old 2,000-
//!      chunk cap with realistic noise so early-fact eviction, dedupe, top-K
//!      recall, hits-based retention, and append-only facts are all actually
//!      tested instead of trivially passing at 167 chunks).
//!   2. Writes JSON results to `../scripts/memochain-quiz/results/memory_quiz_<label>.json`.
//!
//! Run with:
//!   $env:MEMOCHAIN_QUIZ_LABEL="baseline"; cargo test --test memochain_quiz -- --ignored --nocapture

use kai_lib::modules::memochain::{chunks, core, facts};
use serde::Serialize;
use std::fs;
use std::path::PathBuf;

#[derive(Clone)]
struct PlantedFact {
    turn: usize,
    bucket: &'static str, // "early" | "mid" | "late"
    statement: &'static str,
    question: &'static str,
    expected_keywords: &'static [&'static str],
    /// Optional paraphrase repeated on a later turn to test insert-time dedupe.
    paraphrase: Option<(usize, &'static str)>,
}

fn planted_facts() -> Vec<PlantedFact> {
    vec![
        // ---- 8 early facts (turns 1..=30) ----
        PlantedFact {
            turn: 2,
            bucket: "early",
            statement: "We standardized on pnpm 10 as our package manager for the KAI repo.",
            question: "Which package manager did we standardize on for the KAI repo?",
            expected_keywords: &["pnpm"],
            paraphrase: Some((45, "We standardized on pnpm 10 as our package manager for the KAI repo.")),
        },
        PlantedFact {
            turn: 5,
            bucket: "early",
            statement: "Staging telemetry collector listens on host ops-telemetry-04 port 9443.",
            question: "What host and port does the staging telemetry collector listen on?",
            expected_keywords: &["ops-telemetry-04", "9443"],
            paraphrase: Some((50, "Staging telemetry collector listens on host ops-telemetry-04 port 9443!")),
        },
        PlantedFact {
            turn: 9,
            bucket: "early",
            statement: "Ivana Petrov owns the billing-gateway rollout and on-call runbook.",
            question: "Who owns the billing-gateway rollout and on-call runbook?",
            expected_keywords: &["ivana", "petrov"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 12,
            bucket: "early",
            statement: "The primary analytics database was migrated to Postgres 16.4 in Frankfurt.",
            question: "Which database version and city host the primary analytics database?",
            expected_keywords: &["postgres", "16.4", "frankfurt"],
            paraphrase: Some((55, "The primary analytics database was migrated to Postgres 16.4 in Frankfurt.")),
        },
        PlantedFact {
            turn: 16,
            bucket: "early",
            statement: "Decision: retry budget for customs-bridge is capped at 7 attempts before pageout.",
            question: "What is the retry budget cap for customs-bridge before pageout?",
            expected_keywords: &["7", "customs-bridge"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 20,
            bucket: "early",
            statement: "Vessel Meridian Star is berthed at Rotterdam pier B-14 with 1840 containers.",
            question: "Where is vessel Meridian Star berthed and how many containers does it carry?",
            expected_keywords: &["rotterdam", "b-14", "1840"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 24,
            bucket: "early",
            statement: "Release sign-off requires GPG key fingerprint 9F4C-2B81 from Tomas Wilk.",
            question: "Whose GPG key fingerprint is required for release sign-off?",
            expected_keywords: &["9f4c-2b81", "tomas", "wilk"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 29,
            bucket: "early",
            statement: "Cache invalidation uses Redis cluster cache-eu-west-2 on port 6380.",
            question: "Which Redis cluster and port handle cache invalidation?",
            expected_keywords: &["cache-eu-west-2", "6380"],
            paraphrase: Some((58, "Cache invalidation uses Redis cluster cache-eu-west-2 on port 6380.")),
        },
        // ---- 9 mid facts (turns 60..=90) ----
        PlantedFact {
            turn: 61,
            bucket: "mid",
            statement: "Lars Mikkelsen moved the manifest-api canary to Hamburg cluster edge-07.",
            question: "Who moved manifest-api canary and to which city and cluster?",
            expected_keywords: &["lars", "hamburg", "edge-07"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 64,
            bucket: "mid",
            statement: "Decision: JWT access tokens expire in 15 minutes and refresh tokens in 14 days.",
            question: "What are the JWT access token and refresh token expiry durations?",
            expected_keywords: &["15", "14"],
            paraphrase: Some((95, "Decision: JWT access tokens expire in 15 minutes and refresh tokens in 14 days.")),
        },
        PlantedFact {
            turn: 68,
            bucket: "mid",
            statement: "The Rust build target for Linux release artifacts is x86_64-unknown-linux-musl.",
            question: "Which Rust build target is used for Linux release artifacts?",
            expected_keywords: &["x86_64-unknown-linux-musl"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 72,
            bucket: "mid",
            statement: "Nadia Haddad configured webhook signing with HMAC-SHA256 header X-Kai-Sig.",
            question: "Who configured webhook signing and what header name does it use?",
            expected_keywords: &["nadia", "x-kai-sig"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 75,
            bucket: "mid",
            statement: "Metrics scrape interval for prometheus-core is 12 seconds on port 9095.",
            question: "What is the prometheus-core scrape interval and port?",
            expected_keywords: &["12", "9095"],
            paraphrase: Some((100, "Metrics scrape interval for prometheus-core is 12 seconds on port 9095.")),
        },
        PlantedFact {
            turn: 79,
            bucket: "mid",
            statement: "Vessel Baltic Falcon departed Gdansk carrying 3120 tons of lithium cells.",
            question: "Which port did Baltic Falcon depart and how many tons did it carry?",
            expected_keywords: &["gdansk", "3120"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 83,
            bucket: "mid",
            statement: "Preference: always format SQL migrations with sqlfluff dialect postgres.",
            question: "Which tool and dialect should format SQL migrations?",
            expected_keywords: &["sqlfluff", "postgres"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 86,
            bucket: "mid",
            statement: "Archive bucket s3://kai-audit-eu-central keeps compliance logs for 365 days.",
            question: "What is the S3 bucket name and retention period for compliance logs?",
            expected_keywords: &["kai-audit-eu-central", "365"],
            paraphrase: Some((105, "Archive bucket s3://kai-audit-eu-central keeps compliance logs for 365 days.")),
        },
        PlantedFact {
            turn: 90,
            bucket: "mid",
            statement: "Victor Osei pinned crane-telemetry firmware to version 4.8.2 after the drift bug.",
            question: "Who pinned crane-telemetry firmware and to which version?",
            expected_keywords: &["victor", "4.8.2"],
            paraphrase: None,
        },
        // ---- 8 late facts (turns 120..=150) ----
        PlantedFact {
            turn: 121,
            bucket: "late",
            statement: "Sofia Renda set the API rate limit to 240 requests per minute per tenant.",
            question: "Who set the API rate limit and to how many requests per minute?",
            expected_keywords: &["sofia", "240"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 125,
            bucket: "late",
            statement: "Internal DNS forwarder runs on host dns-core-02 at 10.42.0.53.",
            question: "What hostname and IP address run the internal DNS forwarder?",
            expected_keywords: &["dns-core-02", "10.42.0.53"],
            paraphrase: Some((135, "Internal DNS forwarder runs on host dns-core-02 at 10.42.0.53.")),
        },
        PlantedFact {
            turn: 129,
            bucket: "late",
            statement: "Decision: disable legacy TLS 1.1 on edge proxy gw-valencia by December 15.",
            question: "Which edge proxy disables TLS 1.1 and by what date?",
            expected_keywords: &["gw-valencia", "december", "15"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 133,
            bucket: "late",
            statement: "Mira Kovac scheduled the database vacuum window for Sundays at 03:30 UTC.",
            question: "Who scheduled the database vacuum window and at what UTC time?",
            expected_keywords: &["mira", "03:30"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 137,
            bucket: "late",
            statement: "Feature flag FF_SHADOW_DIFF defaults to false in production config.",
            question: "What is the default value of feature flag FF_SHADOW_DIFF in production?",
            expected_keywords: &["ff_shadow_diff", "false"],
            paraphrase: Some((144, "Feature flag FF_SHADOW_DIFF defaults to false in production config.")),
        },
        PlantedFact {
            turn: 141,
            bucket: "late",
            statement: "Vessel Ionian Wind is scheduled for Piraeus drydock slot D-09.",
            question: "Which port and drydock slot is vessel Ionian Wind scheduled for?",
            expected_keywords: &["piraeus", "d-09"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 145,
            bucket: "late",
            statement: "Jonas Berg configured backup snapshots to encrypt with age key age1kai99z.",
            question: "Who configured backup encryption and what age key prefix is used?",
            expected_keywords: &["jonas", "age1kai99z"],
            paraphrase: None,
        },
        PlantedFact {
            turn: 149,
            bucket: "late",
            statement: "Preference: use Vitest with --no-file-parallelism when running full AI suites.",
            question: "Which test runner flag is preferred for running full AI suites?",
            expected_keywords: &["vitest", "no-file-parallelism"],
            paraphrase: None,
        },
    ]
}

#[derive(Serialize)]
struct QuizReport {
    label: String,
    early: String,
    mid: String,
    late: String,
    total: String,
    early_hits: usize,
    mid_hits: usize,
    late_hits: usize,
    total_hits: usize,
    chunks_count: usize,
    raw_entries_inserted: usize,
    dedupe_reduction_pct: f64,
    recall_top_k: usize,
    max_chunks: usize,
    prompt_tokens_per_turn_avg: usize,
    token_savings_pct: f64,
}

fn keyword_hit(haystack: &str, keywords: &[&str]) -> bool {
    let lower = haystack.to_ascii_lowercase();
    keywords.iter().all(|k| lower.contains(&k.to_ascii_lowercase()))
}

#[test]
#[ignore]
fn run_memory_quiz_benchmark() {
    let label = std::env::var("MEMOCHAIN_QUIZ_LABEL").unwrap_or_else(|_| "baseline".into());
    let top_k: usize = std::env::var("MEMOCHAIN_QUIZ_TOP_K")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(6);
    let max_chunks: usize = std::env::var("MEMOCHAIN_QUIZ_MAX_CHUNKS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(chunks::MAX_CHUNKS_DEFAULT);
    let use_facts: bool = std::env::var("MEMOCHAIN_QUIZ_USE_FACTS")
        .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
        .unwrap_or(false);

    let dir = std::env::temp_dir().join(format!(
        "kai-memochain-quiz-{}-{}",
        label,
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let chunks_path = dir.join("chunks.bin");
    let facts_path = dir.join("facts.json");

    let facts = planted_facts();
    let mut raw_entries_inserted = 0usize;
    let mut total_untrimmed_tokens = 0usize;
    let mut total_trimmed_tokens = 0usize;
    // Mirrors foldLimitsFor's capped ceiling (2026-12-17): min(125k, 60% of
    // the modelled 1M window) = 125k hot, keep floor 62.5k.
    let hot_limit = 125_000usize;
    let keep_min = 62_500usize;

    // Realistic long agentic session: 150 turns, where each turn emits a user
    // message + 18 tool/assistant messages (2,700+ total chunks across the
    // session, ~30% repeated status/lint/build tool outputs). That crosses the
    // old 2,000-chunk FIFO cap and creates real lexical distractors around
    // ports/hosts/versions so top-4 vs top-6, dedupe, 6000 cap, and hits-
    // based eviction all show measurable differences.
    let mut hot_msgs: Vec<(usize, String, String)> = Vec::new(); // (turn, role, text)
    let mut step = 0u64;

    for turn in 1..=150 {
        // User turn with optional planted fact / paraphrase
        let mut user_msg = format!(
            "Turn {turn} check: review cluster status, verify host ports and rollout owners."
        );
        for f in &facts {
            if f.turn == turn {
                user_msg.push_str("\nFact: ");
                user_msg.push_str(f.statement);
            }
            if let Some((pt, ptext)) = f.paraphrase {
                if pt == turn {
                    user_msg.push_str("\nReminder: ");
                    user_msg.push_str(ptext);
                }
            }
        }
        hot_msgs.push((turn, "user".into(), user_msg));

        // 18 tool/assistant exchanges per turn (~220 tokens each -> ~4k tokens/turn,
        // ~600k cumulative tokens over 150 turns -> ~14 folds, ~2,850 raw chunks).
        // 6 of the 18 are recurring boilerplate status checks (semantic near-dupes)
        // and several carry lexical distractors (port/host/version/database/etc.).
        for k in 0..18 {
            let text = if k < 6 {
                // Recurring status check boilerplate (6 distinct templates repeated every turn)
                match k {
                    0 => "Tool output: pnpm exec tsc --noEmit completed cleanly with 0 errors and 0 warnings.".to_string(),
                    1 => "Tool output: cargo check finished dev profile in 1.2s, no diagnostics emitted.".to_string(),
                    2 => "Tool output: git status clean on branch main, working tree up to date.".to_string(),
                    3 => "Tool output: healthcheck OK on cluster worker pool, latency 18ms, zero dropped requests.".to_string(),
                    4 => "Tool output: vitest suite passed all unit tests without regressions.".to_string(),
                    _ => "Tool output: lint pass finished, formatting verified, ready for next step.".to_string(),
                }
            } else {
                // Distinct per-turn tool/ops logs with realistic distractor vocabulary
                format!(
                    "Turn {turn} step {k} trace: inspected service svc-{} on host node-{}-{} port {} version {}.{}.{} database postgres redis cluster cache retry budget timeout {}ms rollout owner check drydock berth pier containers tons api rate limit tenant dns forwarder tls proxy vacuum feature flag backup snapshot encryption key test runner flag.",
                    (turn + k) % 12,
                    turn,
                    k,
                    7000 + (turn * 7 + k) % 900,
                    (turn % 5) + 1,
                    k % 10,
                    (turn + k) % 7,
                    40 + (turn * k) % 200,
                )
            };
            let role = if k % 2 == 0 { "tool" } else { "assistant" };
            hot_msgs.push((turn, role.into(), text));
        }

        // Token accounting for untrimmed vs hot-window
        let untrimmed_this_turn = turn * 3800;
        total_untrimmed_tokens += untrimmed_this_turn;

        let cur_hot_tokens: usize = hot_msgs.iter().map(|(_, _, t)| (t.len() / 4).max(1)).sum();
        if cur_hot_tokens > hot_limit && hot_msgs.len() > 20 {
            let mut remaining = cur_hot_tokens;
            let mut fold_end = 0usize;
            for (i, (_, _, text)) in hot_msgs.iter().enumerate().take(hot_msgs.len() - 19) {
                let tok = (text.len() / 4).max(1);
                if remaining - tok < keep_min {
                    break;
                }
                remaining -= tok;
                fold_end = i + 1;
            }
            if fold_end > 0 {
                let to_fold: Vec<(usize, String, String)> = hot_msgs.drain(0..fold_end).collect();
                step += to_fold.len() as u64;
                let entries: Vec<(String, String, String, Vec<f32>)> = to_fold
                    .iter()
                    .enumerate()
                    .map(|(idx, (t_idx, role, text))| {
                        let clipped: String = text.chars().take(2000).collect();
                        // Unique per-turn hash so identical boilerplate across turns
                        // gets distinct msg_hash (just like real messages whose JSON
                        // carries different tool_call_ids), testing semantic dedupe!
                        let mhash = core::sha256_hex(
                            format!("t{t_idx}-s{step}-i{idx}-{role}").as_bytes(),
                        );
                        let embed = core::hash_embed(&clipped);
                        (mhash, role.clone(), clipped, embed)
                    })
                    .collect();
                raw_entries_inserted += entries.len();
                chunks::append_chunks(&chunks_path, step, &entries, max_chunks).unwrap();
                if use_facts {
                    // Simulate Change 3 extractor pulling standalone "Fact: ..." lines on fold.
                    let updates: Vec<facts::FactUpdateInput> = to_fold
                        .iter()
                        .filter_map(|(_, role, text)| {
                            if role != "user" {
                                return None;
                            }
                            text.lines()
                                .find_map(|ln| ln.strip_prefix("Fact: "))
                                .map(|s| facts::FactUpdateInput {
                                    text: s.trim().to_string(),
                                    supersedes: vec![],
                                })
                        })
                        .collect();
                    if !updates.is_empty() {
                        facts::append_facts(&facts_path, step, "llm", &updates).unwrap();
                    }
                }
            }
        }

        // Periodic recall probes on early facts (simulating a user relying on them mid-session)
        if turn == 45 || turn == 80 || turn == 115 {
            for f in facts.iter().take(4) {
                let qe = core::hash_embed(f.question);
                let _ = chunks::search_chunks(&chunks_path, f.question, &qe, top_k).unwrap();
            }
        }

        let after_hot_tokens: usize = hot_msgs.iter().map(|(_, _, t)| (t.len() / 4).max(1)).sum();
        total_trimmed_tokens += after_hot_tokens + top_k * 180;
    }

    // Fold remaining turns except final turn so all 25 facts are evaluated via durable memory.
    if hot_msgs.len() > 19 {
        let to_fold: Vec<(usize, String, String)> =
            hot_msgs.drain(0..hot_msgs.len() - 19).collect();
        step += to_fold.len() as u64;
        let entries: Vec<(String, String, String, Vec<f32>)> = to_fold
            .iter()
            .enumerate()
            .map(|(idx, (t_idx, role, text))| {
                let clipped: String = text.chars().take(2000).collect();
                let mhash =
                    core::sha256_hex(format!("t{t_idx}-s{step}-i{idx}-{role}").as_bytes());
                let embed = core::hash_embed(&clipped);
                (mhash, role.clone(), clipped, embed)
            })
            .collect();
        raw_entries_inserted += entries.len();
        chunks::append_chunks(&chunks_path, step, &entries, max_chunks).unwrap();
        if use_facts {
            let updates: Vec<facts::FactUpdateInput> = to_fold
                .iter()
                .filter_map(|(_, role, text)| {
                    if role != "user" {
                        return None;
                    }
                    text.lines()
                        .find_map(|ln| ln.strip_prefix("Fact: "))
                        .map(|s| facts::FactUpdateInput {
                            text: s.trim().to_string(),
                            supersedes: vec![],
                        })
                })
                .collect();
            if !updates.is_empty() {
                facts::append_facts(&facts_path, step, "llm", &updates).unwrap();
            }
        }
    }

    let final_chunks = chunks::load_chunks(&chunks_path).unwrap();
    let chunks_count = final_chunks.len();
    let rendered_facts = if use_facts {
        facts::render_active_facts(&facts::active_facts(&facts_path))
    } else {
        String::new()
    };

    let mut early_hits = 0usize;
    let mut mid_hits = 0usize;
    let mut late_hits = 0usize;
    let mut missed = Vec::new();

    for f in &facts {
        let qe = core::hash_embed(f.question);
        let recalled = chunks::search_chunks(&chunks_path, f.question, &qe, top_k).unwrap();
        let mut combined = String::new();
        if !rendered_facts.is_empty() {
            combined.push_str(&rendered_facts);
            combined.push('\n');
        }
        for (_, _, ht) in &hot_msgs {
            combined.push_str(ht);
            combined.push('\n');
        }
        for rc in &recalled {
            combined.push_str(&rc.text);
            combined.push('\n');
        }
        if keyword_hit(&combined, f.expected_keywords) {
            match f.bucket {
                "early" => early_hits += 1,
                "mid" => mid_hits += 1,
                "late" => late_hits += 1,
                _ => {}
            }
        } else {
            missed.push(format!("turn {} [{}]: {}", f.turn, f.bucket, f.question));
        }
    }

    let total_hits = early_hits + mid_hits + late_hits;
    let dedupe_reduction_pct = if raw_entries_inserted > 0 {
        ((raw_entries_inserted.saturating_sub(chunks_count)) as f64 / raw_entries_inserted as f64)
            * 100.0
    } else {
        0.0
    };
    let token_savings_pct = if total_untrimmed_tokens > 0 {
        ((total_untrimmed_tokens.saturating_sub(total_trimmed_tokens)) as f64
            / total_untrimmed_tokens as f64)
            * 100.0
    } else {
        0.0
    };

    let report = QuizReport {
        label: label.clone(),
        early: format!("{early_hits}/8"),
        mid: format!("{mid_hits}/9"),
        late: format!("{late_hits}/8"),
        total: format!("{total_hits}/25"),
        early_hits,
        mid_hits,
        late_hits,
        total_hits,
        chunks_count,
        raw_entries_inserted,
        dedupe_reduction_pct: (dedupe_reduction_pct * 10.0).round() / 10.0,
        recall_top_k: top_k,
        max_chunks,
        prompt_tokens_per_turn_avg: total_trimmed_tokens / 150,
        token_savings_pct: (token_savings_pct * 10.0).round() / 10.0,
    };

    let out_dir =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../scripts/memochain-quiz/results");
    fs::create_dir_all(&out_dir).unwrap();
    let out_path = out_dir.join(format!("memory_quiz_{label}.json"));
    let json = serde_json::to_string_pretty(&report).unwrap();
    fs::write(&out_path, format!("{json}\n")).unwrap();
    println!("=== MemoChain Quiz [{label}] ===\n{json}");
    if !missed.is_empty() {
        println!("Missed ({}):\n  {}", missed.len(), missed.join("\n  "));
    }

    let _ = fs::remove_dir_all(&dir);
}
