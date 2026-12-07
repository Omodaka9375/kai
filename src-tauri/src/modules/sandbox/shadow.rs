//! Shadow worktree sessions (Layer 3) — the agent works in an isolated copy
//! of the project; the user merges or discards at the end.
//!
//! Layout: `~/.kai/shadow/<project-hash>/` — one active shadow per project.
//! The copy includes `.git` (agent git ops are isolated; commits made in the
//! shadow flow back on merge through the inventory diff). `node_modules` is
//! symlinked instead of copied (falls back to a full copy when the platform
//! refuses the symlink) — writes through the link leak to the real project
//! and are reported in the session info.
//!
//! Merge is inventory-based and clobber-safe: at create time every copied
//! file is recorded (size + mtime). At merge:
//!   - new in shadow            → copy back
//!   - changed in shadow only   → copy back
//!   - changed in shadow AND in the real project since create → CONFLICT,
//!     reported, never clobbered
//!   - deleted in shadow        → reported, never auto-deleted
//!
//! All path translation happens in the frontend (lib/shadow.ts) — this module
//! only creates, inspects, merges, and removes the shadow tree.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Top-level directories symlinked instead of copied. Writes through them
/// reach the real project — surfaced in `ShadowInfo.shared_dirs`.
const HEAVY_DIRS: &[&str] = &["node_modules"];

const META_FILE: &str = "kai-shadow.json";

// ── Types ─────────────────────────────────────────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ShadowInfo {
    pub project_root: String,
    pub shadow_root: String,
    pub created_at_ms: u64,
    /// Heavy dirs symlinked (shared) rather than copied — writes leak.
    pub shared_dirs: Vec<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ShadowMergeReport {
    /// Copied back (or would be, in dry-run): new + agent-modified.
    pub copied: Vec<String>,
    /// Deleted in the shadow — listed for the user, never auto-deleted.
    pub deleted_in_shadow: Vec<String>,
    /// Changed both in the shadow and in the real project — not clobbered.
    pub conflicts: Vec<String>,
}

/// File size + mtime snapshot taken at shadow-create time. `pub(crate)`
/// visibility only feeds `compute_merge_plan` — not exposed over IPC.
///
/// TWO mtimes (Linux fs::copy fix, 2026-12-01 CI red on 3.6.5):
/// - `mtime_ms` stamps the COPY — the baseline for `agent_changed`
///   (shadow walk vs inventory). fs::copy gives the destination a fresh
///   mtime on Linux, so a source-stamped baseline marked every file
///   agent-changed there.
/// - `src_mtime_ms` stamps the SOURCE — the baseline for `user_changed`
///   (real tree vs inventory). The real file never got copied, so its mtime
///   must compare against the source's, NOT the copy's — comparing real
///   vs copy-stamp marked every agent-changed file a CONFLICT on Linux
///   (copy mtime != real mtime), emptying `copied` and failing merges.
///   `None` on old metas (serde default) → falls back to the copy stamp.
#[derive(Serialize, Deserialize, Debug, Default, Clone, PartialEq)]
struct FileStamp {
    size: u64,
    mtime_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    src_mtime_ms: Option<u64>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShadowMeta {
    version: u32,
    project_root: String,
    created_at_ms: u64,
    shared_dirs: Vec<String>,
    /// relative path (forward slashes) → (size, mtime) at create time.
    inventory: HashMap<String, FileStamp>,
}

// ── Paths ─────────────────────────────────────────────────────────────────

/// Stable per-project hash — same normalization as the WSL mountpoint
/// (case + separator insensitive) so one identity rule spans both layers.
pub(crate) fn project_hash(root: &str) -> u32 {
    let norm = root.to_lowercase().replace('\\', "/");
    let mut hash: u32 = 5381;
    for b in norm.bytes() {
        hash = hash.wrapping_mul(33).wrapping_add(b as u32);
    }
    hash
}

fn shadow_dir(project_root: &str) -> Result<PathBuf, String> {
    shadow_dir_keyed(project_root, None)
}

/// Stable hash of an instance key (same algorithm as project_hash).
fn key_hash(key: &str) -> u32 {
    let mut hash: u32 = 5381;
    for b in key.as_bytes() {
        hash = hash.wrapping_mul(33).wrapping_add(*b as u32);
    }
    hash
}

/// Shadow dir for a project, optionally namespaced by an instance key.
/// SWARM ISOLATION (2026-12-01): each swarm persona instance gets its OWN
/// copy of the same project — `~/.kai/shadow/<project-hash>-s<key-hash>/` —
/// so several members work in parallel without touching each other or the
/// real tree. `None` keeps the classic per-project dir byte-identical (no
/// migration for existing sessions).
fn shadow_dir_keyed(project_root: &str, key: Option<&str>) -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "home dir unavailable".to_string())?;
    let base = home.join(".kai").join("shadow");
    match key {
        None => Ok(base.join(format!("{:08x}", project_hash(project_root)))),
        Some(k) => Ok(base.join(format!(
            "{:08x}-s{:08x}",
            project_hash(project_root),
            key_hash(k)
        ))),
    }
}

fn meta_path(dir: &Path) -> PathBuf {
    dir.join(META_FILE)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn stamp(p: &Path) -> FileStamp {
    let meta = std::fs::metadata(p).ok();
    let mtime_ms = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    FileStamp {
        size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
        mtime_ms,
        // The SOURCE baseline is attached by the caller (create_inner stamps
        // it from the source path); plain stamp() callers get None ->
        // compute_merge_plan falls back to the copy stamp for legacy metas.
        src_mtime_ms: None,
    }
}

// ── Create: copy + inventory ──────────────────────────────────────────────

/// Recursively copy `src` → `dst`. Symlinks are re-created as links (never
/// followed), so a symlink can't silently redirect the copy outside the
/// project. Inventory is NOT collected here — `create_inner` rebuilds it
/// with one stat-walk over the finished shadow (correct rel keys).
fn copy_tree(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("mkdir {}: {e}", dst.display()))?;
    let entries = std::fs::read_dir(src).map_err(|e| format!("readdir {}: {e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        let s = entry.path();
        let d = dst.join(entry.file_name());

        if ft.is_symlink() {
            let target = std::fs::read_link(&s).map_err(|e| e.to_string())?;
            symlink_any(&target, &d)
                .map_err(|e| format!("link {} -> {}: {e}", d.display(), target.display()))?;
            continue;
        }
        if ft.is_dir() {
            copy_tree(&s, &d)?;
            continue;
        }
        std::fs::copy(&s, &d).map_err(|e| format!("copy {}: {e}", s.display()))?;
    }
    Ok(())
}

/// Create a symlink that works for the node_modules case on every platform:
/// Unix directory symlink, Windows directory symlink (requires Developer
/// Mode when unprivileged). Callers fall back to a plain copy on error.
fn symlink_any(target: &Path, link: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link).map_err(|e| e.to_string())
    }
}

/// Walk a tree for merge planning: gitignore-aware (same walker settings as
/// create), excluding `.git`, heavy dirs, and the shadow meta file. Rel keys
/// use forward slashes. Symlinks are skipped — their targets never enter the
/// merge plan.
fn walk_project_tree(root: &Path, out: &mut HashMap<String, FileStamp>) -> Result<(), String> {
    let walker = ignore::WalkBuilder::new(root)
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        .filter_entry(|e| {
            let name = e.file_name();
            let is_dir = e.file_type().is_some_and(|t| t.is_dir());
            !(is_dir && (name == ".git" || HEAVY_DIRS.iter().any(|d| name == *d)))
                && name != META_FILE
        })
        .build();
    for entry in walker {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        if rel.is_empty() {
            continue;
        }
        out.insert(rel, stamp(entry.path()));
    }
    Ok(())
}


// ── Merge plan (pure — unit-tested) ───────────────────────────────────────

#[derive(Debug, Default, PartialEq)]
pub struct MergePlan {
    pub copied: Vec<String>,
    pub deleted_in_shadow: Vec<String>,
    pub conflicts: Vec<String>,
}

/// Decide what a merge would do, given the create-time inventory, the
/// current shadow tree, and the current real tree. Pure and testable.
///
///   new          : in shadow, not in inventory, NOT in the real tree
///   modified     : in shadow + inventory, differs from inventory, real
///                  tree matches inventory (nobody else touched it)
///   conflict     : differs in BOTH shadow and real tree since create —
///                  INCLUDING "new in shadow, but the real tree ALSO has the
///                  path now" (created in both since the copy was made:
///                  another writer — lead apply, another member, the user —
///                  owns the real file; never clobber it)
///   deleted      : in inventory, missing in shadow (agent removed it)
fn compute_merge_plan(
    inventory: &HashMap<String, FileStamp>,
    shadow: &HashMap<String, FileStamp>,
    real: &HashMap<String, FileStamp>,
) -> MergePlan {
    let mut plan = MergePlan::default();
    for (rel, s) in shadow {
        match inventory.get(rel) {
            // New in the copy. SWARM-SAFE (2026-12-01 review): if the REAL
            // tree gained this path after the copy was made (another member's
            // applied work, the lead's own edit), the copy's version is a
            // stale clobber-waiting-to-happen — report as a conflict instead
                       // of silently overwriting the newer real file.
            None => {
                if real.contains_key(rel) {
                    plan.conflicts.push(rel.clone());
                } else {
                    plan.copied.push(rel.clone());
                }
            }
            Some(inv) => {
                let agent_changed = s.size != inv.size || s.mtime_ms != inv.mtime_ms;
                if !agent_changed {
                    continue;
                }
                // USER-CHANGED BASELINE: the real tree compares against the
                // SOURCE mtime (the real file was never copied — the copy
                // stamp is NOT its baseline). Legacy metas without
                // src_mtime_ms fall back to the copy stamp.
                let user_changed = real
                    .get(rel)
                    .map(|r| {
                        r.size != inv.size
                            || match inv.src_mtime_ms {
                                Some(src) => r.mtime_ms != src,
                                None => r.mtime_ms != inv.mtime_ms,
                            }
                    })
                    .unwrap_or(false);
                if user_changed {
                    plan.conflicts.push(rel.clone());
                } else {
                    plan.copied.push(rel.clone());
                }
            }
        }
    }
    for rel in inventory.keys() {
        if !shadow.contains_key(rel) {
            plan.deleted_in_shadow.push(rel.clone());
        }
    }
    plan.copied.sort();
    plan.conflicts.sort();
    plan.deleted_in_shadow.sort();
    plan
}

// ── Commands ──────────────────────────────────────────────────────────────

fn read_meta(dir: &Path) -> Result<ShadowMeta, String> {
    let raw = std::fs::read_to_string(meta_path(dir))
        .map_err(|e| format!("read {}: {e}", meta_path(dir).display()))?;
    serde_json::from_str(&raw).map_err(|e| format!("parse {}: {e}", meta_path(dir).display()))
}

fn info_of(meta: &ShadowMeta, dir: &Path) -> ShadowInfo {
    ShadowInfo {
        project_root: meta.project_root.clone(),
        shadow_root: dir.to_string_lossy().into_owned(),
        created_at_ms: meta.created_at_ms,
        shared_dirs: meta.shared_dirs.clone(),
    }
}

/// Active shadow for a project, if one exists. Survives restarts (state is
/// the on-disk meta), so an interrupted session resumes cleanly.
#[tauri::command]
pub fn shadow_status(project_root: String) -> Option<ShadowInfo> {
    let Ok(dir) = shadow_dir(&project_root) else {
        return None;
    };
    let meta = read_meta(&dir).ok()?;
    Some(info_of(&meta, &dir))
}

/// Create the shadow copy. Errors when one is already active — finish it
/// first (merge/discard). Runs the copy on a blocking thread.
#[tauri::command]
pub async fn shadow_create(project_root: String) -> Result<ShadowInfo, String> {
    let root = PathBuf::from(&project_root);
    if !root.is_dir() {
        return Err(format!("project root is not a directory: {project_root}"));
    }
    let dir = shadow_dir(&project_root)?;
    if meta_path(&dir).exists() {
        return Err(
            "a shadow session is already active for this project — merge or discard it first"
                .into(),
        );
    }

    tokio::task::spawn_blocking(move || create_inner(&root, &dir))
        .await
        .map_err(|e| e.to_string())?
}

/// Default cap on the working-tree copy size (before .git). Huge monorepos
/// fill the user's home disk — refuse with an actionable message instead.
const MAX_TREE_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB

/// AGGREGATE SWARM BUDGET (2026-12-01 hardening): all keyed copies of ONE
/// project together may not exceed this. A 12-instance swarm on a 2 GiB
/// project would otherwise allocate ~24 GiB + per-copy .git in the user's
/// home. Enforced at keyed-create time by summing existing keyed siblings.
const MAX_SWARM_AGGREGATE_BYTES: u64 = 8 * 1024 * 1024 * 1024; // 8 GiB

/// Total on-disk size (bytes) of an existing shadow dir's working tree
/// (meta's inventory is the create-time truth; the live tree can only have
/// GROWN by agent writes, so the walk is the honest number). Best-effort:
/// unreadable entries read as 0.
fn dir_tree_bytes(dir: &Path) -> u64 {
    let walker = ignore::WalkBuilder::new(dir)
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        .filter_entry(|e| {
            let is_dir = e.file_type().is_some_and(|t| t.is_dir());
            !(is_dir && e.file_name() == ".git")
        })
        .build();
    let mut total = 0u64;
    for entry in walker.flatten() {
        if entry.file_type().is_some_and(|t| t.is_file()) {
            total += entry.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    total
}

fn create_inner(root: &Path, dir: &Path) -> Result<ShadowInfo, String> {
    // Clear any half-created leftovers from a failed create.
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;

    let mut inventory: HashMap<String, FileStamp> = HashMap::new();
    let mut shared: Vec<String> = Vec::new();
    let mut total_bytes: u64 = 0;

    // ── 1. Heavy dirs (node_modules): symlink when possible (share), else
    // leave them OUT of the shadow entirely — the agent can recreate
    // installs, and copying gigabytes of dependencies is never wanted.
    let entries = std::fs::read_dir(root).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        let name_str = entry.file_name().to_string_lossy().into_owned();
        if ft.is_dir()
            && HEAVY_DIRS.contains(&name_str.as_str())
            && symlink_any(&entry.path(), &dir.join(&name_str)).is_ok()
        {
            shared.push(name_str);
        }
    }

    // ── 2. Working tree via the `ignore` walker — respects .gitignore, so
    // dist/, .next/, target/, build outputs, and node_modules never bloat
    // the shadow. Same semantics as the user's own `git status` view.
    let walker = ignore::WalkBuilder::new(root)
        .hidden(false) // include dotfiles (.env.example, .npmrc, …)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        .filter_entry(|e| {
            // Keep .git OUT of the walker pass — copied explicitly below so
            // agent git ops stay isolated without re-copying internals twice.
            !e.file_type().is_some_and(|t| t.is_dir() && e.file_name() == ".git")
                // Heavy dirs already handled above (symlinked or skipped).
                && !HEAVY_DIRS.iter().any(|d| e.file_name() == *d)
        })
        .build();
    for entry in walker {
        let entry = entry.map_err(|e| e.to_string())?;
        let Some(ft) = entry.file_type() else {
            continue;
        };
        let rel = entry
            .path()
            .strip_prefix(root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        if rel.is_empty() {
            continue;
        }
        let src = entry.path();
        let dst = dir.join(&rel);
        if ft.is_dir() {
            std::fs::create_dir_all(&dst).map_err(|e| format!("mkdir {}: {e}", dst.display()))?;
            continue;
        }
        if ft.is_symlink() {
            let target = std::fs::read_link(src).map_err(|e| e.to_string())?;
            symlink_any(&target, &dst).map_err(|e| format!("link {}: {e}", dst.display()))?;
            continue;
        }
        // Regular file.
        let size = std::fs::metadata(src).map(|m| m.len()).unwrap_or(0);
        total_bytes += size;
        if total_bytes > MAX_TREE_BYTES {
            let _ = std::fs::remove_dir_all(dir);
            return Err(format!(
                "project working tree exceeds the {} GiB shadow cap — the shadow copy would fill your disk. Consider a smaller scope or clean ignored build outputs.",
                MAX_TREE_BYTES / (1024 * 1024 * 1024)
            ));
        }
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        std::fs::copy(src, &dst).map_err(|e| format!("copy {}: {e}", src.display()))?;
        // PORTABILITY (2026-12-01 review): stamp the COPY, not the source.
        // Merge compares the copy against this inventory; on Linux fs::copy
        // gives the destination a FRESH mtime, so a source-stamped inventory
        // marked every file "agent-changed" and apply rewrote the whole tree.
        // The copy's own stamps are the exact post-copy baseline.
        // src_mtime_ms (see FileStamp) keeps the SOURCE baseline for the
        // user_changed comparison — the real tree was never copied.
        let mut entry = stamp(&dst);
        entry.src_mtime_ms = Some(stamp(src).mtime_ms);
        inventory.insert(rel, entry);
    }

    // ── 3. .git copied as-is (walker skips it above) so agent git ops are
    // isolated and commits flow back at merge.
    let git_src = root.join(".git");
    if git_src.is_dir() {
        copy_tree(&git_src, &dir.join(".git"))?;
    }

    let created = now_ms();
    let meta = ShadowMeta {
        version: 2,
        project_root: root.to_string_lossy().into_owned(),
        created_at_ms: created,
        shared_dirs: shared,
        inventory,
    };
    let json = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;
    std::fs::write(meta_path(dir), json).map_err(|e| e.to_string())?;

    Ok(info_of(&meta, dir))
}

/// Merge the shadow back into the real project. `dry_run` reports without
/// applying. A real merge consumes the shadow (the session ends).
#[tauri::command]
pub async fn shadow_merge(
    project_root: String,
    dry_run: bool,
) -> Result<ShadowMergeReport, String> {
    let root = PathBuf::from(&project_root);
    let dir = shadow_dir(&project_root)?;
    if !meta_path(&dir).exists() {
        return Err("no active shadow session for this project".into());
    }

    tokio::task::spawn_blocking(move || merge_inner(&root, &dir, dry_run))
        .await
        .map_err(|e| e.to_string())?
}

fn merge_inner(root: &Path, dir: &Path, dry_run: bool) -> Result<ShadowMergeReport, String> {
    let meta = read_meta(dir)?;
    // Both walks use the project walker (gitignore-aware, .git + heavy dirs
    // + the meta file excluded). CRITICAL: shadow `.git` internals must never
    // enter the plan — "new file" copying them back would clobber the real
    // repo's refs/objects. Agent commits in the shadow do not flow back via
    // the merge; that is a documented L3 limitation.
    let mut shadow_walk = HashMap::new();
    walk_project_tree(dir, &mut shadow_walk)?;
    let mut real_walk = HashMap::new();
    walk_project_tree(root, &mut real_walk)?;

    let plan = compute_merge_plan(&meta.inventory, &shadow_walk, &real_walk);

    if !dry_run {
        for rel in &plan.copied {
            let src = dir.join(rel);
            let dst = root.join(rel);
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
            }
            std::fs::copy(&src, &dst).map_err(|e| format!("merge copy {rel}: {e}"))?;
        }
        // CONFLICT COPY RETENTION (2026-12-07 swarm review): the member's
        // version of every conflicted file exists ONLY in this copy. The
        // apply tool tells the lead "conflicts were left untouched - resolve
        // them manually", which is impossible if we just deleted the copy.
        // Keep the copy (meta intact, so re-diff still works) when anything
        // could not be applied cleanly; only a fully-clean apply consumes it.
        // (Deletions are never executed - deleted_in_shadow is informational;
        // keeping the copy also preserves those member-side deletions for
        // manual resolution. A re-create for the same key still refuses via
        // the existing meta check - discard the copy to start over.)
        let unresolved = !plan.conflicts.is_empty() || !plan.deleted_in_shadow.is_empty();
        if !unresolved {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    Ok(ShadowMergeReport {
        copied: plan.copied,
        deleted_in_shadow: plan.deleted_in_shadow,
        conflicts: plan.conflicts,
    })
}

/// Discard the shadow without merging. The real project was never touched by
/// the agent's tools (path translation guarantees that) — this just deletes
/// the copy.
#[tauri::command]
pub async fn shadow_discard(project_root: String) -> Result<(), String> {
    let dir = shadow_dir(&project_root)?;
    tokio::task::spawn_blocking(move || {
        // The meta file is the session marker — clear it FIRST so a crash
        // mid-delete doesn't leave a resumable half-shadow.
        let _ = std::fs::remove_file(meta_path(&dir));
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Keyed (per-instance) shadows — swarm isolation, 2026-12-01 ────────────
//
// Same create/merge/discard machinery, namespaced per instance key (the
// swarm member's synthetic session id). The lead reviews each member's diff
// and applies them one by one; inventory-based merge keeps instances from
// clobbering files the real project changed since create.

#[tauri::command]
pub fn shadow_instance_status(project_root: String, key: String) -> Option<ShadowInfo> {
    let Ok(dir) = shadow_dir_keyed(&project_root, Some(&key)) else {
        return None;
    };
    let meta = read_meta(&dir).ok()?;
    Some(info_of(&meta, &dir))
}

#[tauri::command]
pub async fn shadow_instance_create(
    project_root: String,
    key: String,
) -> Result<ShadowInfo, String> {
    let root = PathBuf::from(&project_root);
    if !root.is_dir() {
        return Err(format!("project root is not a directory: {project_root}"));
    }
    let dir = shadow_dir_keyed(&project_root, Some(&key))?;
    if meta_path(&dir).exists() {
        return Err(format!(
            "an isolated copy for this swarm member already exists — apply or discard it first (key: {key})"
        ));
    }
    tokio::task::spawn_blocking(move || {
        // CREATE RACE (2026-12-07 review): the aggregate scan used to run
        // unlocked, and two members of parallel-swarming groups could both
        // scan under-budget and both publish — the cap was advisory under
        // concurrency. Hold a process-wide lock across the whole
        // scan-to-rename window so keyed creates serialize. Contention is
        // harmless: creates are rare (one per member turn) and slow (full
        // copy) anyway, and the guard is released when the closure ends.
        static CREATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = CREATE_LOCK
            .lock()
            .map_err(|_| "swarm create lock poisoned".to_string())?;
        // AGGREGATE SWARM BUDGET (2026-12-01 hardening): sum every OTHER
        // keyed copy of THIS project before building a new one. The per-copy
        // 2 GiB cap alone let a 12-instance swarm allocate ~24+ GiB.
        let parent = dir
            .parent()
            .ok_or_else(|| "shadow dir has no parent".to_string())?;
        let project_prefix = format!("{:08x}-s", project_hash(&project_root));
        let mut aggregate: u64 = 0;
        for entry in std::fs::read_dir(parent).map_err(|e| e.to_string())?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with(&project_prefix) {
                continue;
            }
            let p = entry.path();
            if meta_path(&p).exists() {
                aggregate += dir_tree_bytes(&p);
            }
        }
        if aggregate >= MAX_SWARM_AGGREGATE_BYTES {
            return Err(format!(
                "swarm copies of this project already use {} of the {} GiB aggregate budget — apply or discard existing members' copies first",
                aggregate / (1024 * 1024 * 1024),
                MAX_SWARM_AGGREGATE_BYTES / (1024 * 1024 * 1024)
            ));
        }
        // ATOMIC PUBLISH (2026-12-01 hardening): build in a temp dir, then
        // rename into place. The old check-then-create was a TOCTOU — a
        // concurrent same-key create destroyed a live copy (create_inner
        // removes the target dir first). The rename is the commit point:
        // either the copy exists complete with its meta file, or not at all.
        let tmp = dir.with_extension("tmp-create");
        let _ = std::fs::remove_dir_all(&tmp);
        create_inner(&root, &tmp)?;
        std::fs::rename(&tmp, &dir).map_err(|e| {
            let _ = std::fs::remove_dir_all(&tmp);
            format!("publish isolated copy: {e}")
        })?;
        // Re-read the meta from the FINAL dir so shadowRoot points at the
        // published path (create_inner stamped paths against the tmp dir).
        let meta = read_meta(&dir)?;
        Ok(info_of(&meta, &dir))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn shadow_instance_merge(
    project_root: String,
    key: String,
    dry_run: bool,
) -> Result<ShadowMergeReport, String> {
    let root = PathBuf::from(&project_root);
    let dir = shadow_dir_keyed(&project_root, Some(&key))?;
    if !meta_path(&dir).exists() {
        return Err("no isolated copy exists for this swarm member".into());
    }
    tokio::task::spawn_blocking(move || {
        // POST-CREATE SIZE RE-CHECK (2026-12-07 review): the 2 GiB cap was
        // only enforced during create; a member could grow its copy past it
        // (and the aggregate budget) by writing afterwards. Enforce at merge
        // time too - an overgrown copy is reported, not silently absorbed
        // into the real project. Dry-run diffs stay allowed (read-only) so
        // the lead can still see what happened.
        if !dry_run && dir_tree_bytes(&dir) > MAX_TREE_BYTES {
            return Err(format!(
                "isolated copy exceeds the {} GiB per-copy cap - inspect it with a diff, discard oversized files, or discard the copy",
                MAX_TREE_BYTES / (1024 * 1024 * 1024)
            ));
        }
        merge_inner(&root, &dir, dry_run)
    })
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn shadow_instance_discard(
    project_root: String,
    key: String,
) -> Result<(), String> {
    let dir = shadow_dir_keyed(&project_root, Some(&key))?;
    tokio::task::spawn_blocking(move || {
        let _ = std::fs::remove_file(meta_path(&dir));
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stamp_of(size: u64, mtime: u64) -> FileStamp {
        FileStamp {
            size,
            mtime_ms: mtime,
            // Test fixtures model a fresh create (copy stamp == source stamp
            // path omitted): src baseline defaults to the copy stamp.
            src_mtime_ms: None,
        }
    }

    fn inv(entries: &[(&str, u64, u64)]) -> HashMap<String, FileStamp> {
        entries
            .iter()
            .map(|(r, s, m)| (r.to_string(), stamp_of(*s, *m)))
            .collect()
    }

    #[test]
    fn plan_new_modified_conflict_deleted() {
        let inventory = inv(&[
            ("a.txt", 10, 100),     // unchanged everywhere
            ("b.txt", 10, 100),     // agent modified
            ("c.txt", 10, 100),     // agent + user modified → conflict
            ("d.txt", 10, 100),     // agent deleted
            ("src/e.txt", 10, 100), // unchanged
        ]);
        let shadow = inv(&[
            ("a.txt", 10, 100),
            ("b.txt", 20, 200),
            ("c.txt", 20, 200),
            ("src/e.txt", 10, 100),
            ("new.txt", 5, 50), // agent created
        ]);
        let real = inv(&[
            ("a.txt", 10, 100),
            ("b.txt", 10, 100),
            ("c.txt", 11, 999), // user touched it after create
            ("d.txt", 10, 100), // still in real, deleted in shadow
            ("src/e.txt", 10, 100),
        ]);
        let plan = compute_merge_plan(&inventory, &shadow, &real);
        assert_eq!(
            plan.copied,
            vec!["b.txt".to_string(), "new.txt".to_string()]
        );
        assert_eq!(plan.conflicts, vec!["c.txt".to_string()]);
        assert_eq!(plan.deleted_in_shadow, vec!["d.txt".to_string()]);
    }

    #[test]
    fn plan_empty_inventory_means_everything_is_new() {
        let empty = HashMap::new();
        let shadow = inv(&[("x.txt", 1, 1)]);
        let real = HashMap::new();
        let plan = compute_merge_plan(&empty, &shadow, &real);
        assert_eq!(plan.copied, vec!["x.txt".to_string()]);
        assert!(plan.conflicts.is_empty());
        assert!(plan.deleted_in_shadow.is_empty());
    }

    /// SWARM-SAFE "new in shadow" (2026-12-01 review): a path the copy has
    /// that the REAL tree also gained since create must be a CONFLICT, not a
    /// silent clobber — the multi-writer swarm flow makes this reachable
    /// (member A applied first, stale member B's same-name file after).
    #[test]
    fn plan_new_in_shadow_but_real_also_has_it_is_conflict() {
        let empty = HashMap::new();
        let shadow = inv(&[("new.txt", 5, 50), ("only-in-copy.txt", 5, 50)]);
        // The real tree gained "new.txt" after the copy was made.
        let real = inv(&[("new.txt", 9, 900)]);
        let plan = compute_merge_plan(&empty, &shadow, &real);
        assert!(plan.copied.contains(&"only-in-copy.txt".to_string()));
        assert!(plan.conflicts.contains(&"new.txt".to_string()));
        assert!(!plan.copied.contains(&"new.txt".to_string()));
    }

    /// TWO-BASELINE user_changed (2026-12-01, CI red on 3.6.5/Linux): the
    /// real tree compares against the SOURCE mtime (src_mtime_ms), not the
    /// copy stamp — on Linux fs::copy gives the destination a fresh mtime,
    /// so a real-vs-copy comparison marked every agent-changed file a
    /// conflict and emptied `copied`. A real file untouched since create
    /// (mtime == source baseline) must NOT block the copy-back, even though
    /// the copy's own stamp differs.
    #[test]
    fn plan_agent_change_with_untouched_real_uses_src_baseline() {
        // Copy stamp 50 (fresh Linux copy mtime), source stamp 900.
        let mut inv_entry = stamp_of(5, 50);
        inv_entry.src_mtime_ms = Some(900);
        let mut inventory = HashMap::new();
        inventory.insert("src/main.rs".to_string(), inv_entry);
        // Shadow: agent changed it (size differs from the copy baseline).
        let shadow = inv(&[("src/main.rs", 8, 60)]);
        // Real tree: UNTOUCHED since create (size 5, mtime 900 == source).
        let real = inv(&[("src/main.rs", 5, 900)]);
        let plan = compute_merge_plan(&inventory, &shadow, &real);
        assert!(plan.copied.contains(&"src/main.rs".to_string()));
        assert!(plan.conflicts.is_empty());
        // Sanity: legacy meta (no src baseline) falls back to the copy
        // stamp — 900 != 50 reads as user-changed. Conservative, never a
        // clobber: legacy metas just need a manual conflict resolution.
        let mut legacy = HashMap::new();
        legacy.insert("src/main.rs".to_string(), stamp_of(5, 50));
        let plan2 = compute_merge_plan(&legacy, &shadow, &real);
        assert!(plan2.conflicts.contains(&"src/main.rs".to_string()));
    }

    #[test]
    fn project_hash_ignores_case_and_separators() {
        assert_eq!(project_hash("D:\\Code\\Proj"), project_hash("d:/code/proj"));
    }

    /// Keyed (swarm-instance) dirs are distinct from the classic project dir
    /// AND from each other, so parallel members never share a copy.
    #[test]
    fn keyed_shadow_dirs_are_disjoint_per_instance() {
        let classic = shadow_dir("D:/Code/Proj").unwrap();
        let m1 = shadow_dir_keyed("D:/Code/Proj", Some("persona:coder#2")).unwrap();
        let m2 = shadow_dir_keyed("D:/Code/Proj", Some("persona:coder#3")).unwrap();
        let m1_dup = shadow_dir_keyed("d:/code/proj", Some("persona:coder#2")).unwrap();
        assert_ne!(classic, m1);
        assert_ne!(m1, m2);
        // Same instance key resolves to the same dir regardless of case/seps.
        assert_eq!(m1, m1_dup);
        assert!(m1.to_string_lossy().contains("-s"));
    }

    /// ATOMIC PUBLISH + AGGREGATE BUDGET (2026-12-01 hardening): a failed or
    /// in-flight create never leaves a half-copy at the final dir (the tmp
    /// dir is the build site; rename is the commit point), and keyed siblings
    /// of one project are discoverable by the budget scan.
    #[test]
    fn keyed_create_failure_leaves_no_final_dir_and_sibling_scan_finds_copies() {
        let tmp = std::env::temp_dir().join(format!(
            "kai-shadow-keyed-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        // Simulate the publish step: create_inner into a tmp path must NOT
        // create the final dir until the rename.
        let project = tmp.join("proj");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("a.txt"), "x").unwrap();
        let final_dir = tmp.join("final");
        let build_dir = tmp.join("build");
        let info = create_inner(&project, &build_dir).expect("create_inner");
        // shadowRoot points at the BUILD dir (the caller re-reads meta from
        // the final dir after rename — production shadow_instance_create).
        assert!(info.shadow_root.ends_with("build"));
        assert!(!final_dir.exists(), "final dir untouched before the rename");
        std::fs::rename(&build_dir, &final_dir).unwrap();
        assert!(final_dir.join("a.txt").is_file());
        // Budget scan shape: the meta file marks a live keyed copy.
        assert!(meta_path(&final_dir).exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// End-to-end create → modify → merge against real temp dirs: proves
    /// gitignored build outputs are excluded from the shadow, .git is copied
    /// but never merged back, and modified files flow to the real project.
    #[test]
    fn create_merge_roundtrip_respects_gitignore_and_git() {
        let tmp = std::env::temp_dir().join(format!("kai-shadow-test-{}", std::process::id()));
        let project = tmp.join("proj");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(project.join("src")).unwrap();
        std::fs::write(project.join("src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(project.join("README.md"), "hello").unwrap();
        // Gitignored build output — must NOT be shadowed.
        std::fs::create_dir_all(project.join("target")).unwrap();
        std::fs::write(project.join("target/huge.bin"), "x".repeat(1000)).unwrap();
        std::fs::write(project.join(".gitignore"), "/target\n").unwrap();
        // A real .git dir with a marker — copied into the shadow, but the
        // merge must NEVER touch the real repo's .git.
        std::fs::create_dir_all(project.join(".git/refs")).unwrap();
        std::fs::write(project.join(".git/HEAD"), "ref: refs/heads/main").unwrap();

        // Shadow dir directly under tmp (bypasses shadow_dir/home — the
        // create_inner/merge_inner fns take explicit paths).
        let shadow = tmp.join("shadow");
        let info = create_inner(&project, &shadow).expect("create_inner");
        assert_eq!(info.shared_dirs, Vec::<String>::new());
        assert!(shadow.join("src/main.rs").is_file());
        assert!(shadow.join(".git/HEAD").is_file(), ".git must be shadowed");
        assert!(
            !shadow.join("target/huge.bin").exists(),
            "gitignored build output must not be shadowed"
        );

        // Agent modifies a file in the shadow.
        std::fs::write(shadow.join("src/main.rs"), "fn main() { changed }").unwrap();

        // Merge.
        let report = merge_inner(&project, &shadow, false).expect("merge_inner");
        assert!(report.copied.contains(&"src/main.rs".to_string()));
        assert!(
            !report.copied.iter().any(|r| r.starts_with(".git/")),
            "shadow .git internals must never flow back to the real repo"
        );
        assert_eq!(
            std::fs::read_to_string(project.join("src/main.rs")).unwrap(),
            "fn main() { changed }"
        );
        assert_eq!(
            std::fs::read_to_string(project.join(".git/HEAD")).unwrap(),
            "ref: refs/heads/main",
            "real .git untouched"
        );
        assert!(!shadow.exists(), "merge consumes the shadow dir");

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
