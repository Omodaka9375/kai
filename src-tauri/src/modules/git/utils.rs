use std::path::{Path, PathBuf};

use crate::modules::git::errors::{GitError, Result};
use crate::modules::workspace::{resolve_path, WorkspaceEnv, WorkspaceRegistry};

#[derive(Clone, Debug)]
pub struct ResolvedGitDirectory {
    pub workspace: WorkspaceEnv,
    pub git_path: String,
    pub local_path: PathBuf,
}

pub fn split_upstream(upstream: &str) -> (Option<String>, Option<String>) {
    match upstream.split_once('/') {
        Some((remote, branch)) => (Some(remote.to_string()), Some(branch.to_string())),
        None => (None, Some(upstream.to_string())),
    }
}

fn normalize_git_path(path: &str) -> String {
    path.replace('\\', "/")
}

pub fn canonical_dir(path: &str, workspace: &WorkspaceEnv) -> Result<ResolvedGitDirectory> {
    let candidate = resolve_path(path, workspace);
    if !candidate.is_dir() {
        return Err(GitError::NotADirectory(path.to_string()));
    }
    let local_path = std::fs::canonicalize(&candidate).map_err(GitError::Io)?;
    let git_path = if workspace.is_wsl() {
        normalize_git_path(path)
    } else {
        let path_str = local_path.to_string_lossy();
        let cleaned = if let Some(stripped) = path_str.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{}", stripped)
        } else if let Some(stripped) = path_str.strip_prefix(r"\\?\") {
            stripped.to_string()
        } else {
            path_str.into_owned()
        };
        #[cfg(windows)]
        {
            cleaned
        }
        #[cfg(not(windows))]
        {
            cleaned.replace('\\', "/")
        }
    };
    Ok(ResolvedGitDirectory {
        workspace: workspace.clone(),
        git_path,
        local_path,
    })
}

pub fn authorized_repo_root(
    registry: &WorkspaceRegistry,
    path: &str,
    workspace: &WorkspaceEnv,
) -> Result<ResolvedGitDirectory> {
    let canonical = canonical_dir(path, workspace)?;
    if !registry.is_authorized(&canonical.local_path) {
        return Err(GitError::PathOutsideWorkspace(canonical.local_path.clone()));
    }
    Ok(canonical)
}

pub fn resolve_within_repo(repo_root: &Path, rel: &str) -> Result<PathBuf> {
    if rel.is_empty() {
        return Err(GitError::InvalidPath(rel.into()));
    }
    let joined = repo_root.join(rel);
    let canonical = match std::fs::canonicalize(&joined) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return canonicalize_parent(repo_root, &joined, rel)
        }
        Err(e) => return Err(GitError::Io(e)),
    };
    if !canonical.starts_with(repo_root) {
        return Err(GitError::PathOutsideWorkspace(canonical));
    }
    Ok(canonical)
}

fn canonicalize_parent(repo_root: &Path, joined: &Path, rel: &str) -> Result<PathBuf> {
    let parent = joined
        .parent()
        .ok_or_else(|| GitError::InvalidPath(rel.into()))?;
    let canonical_parent = match std::fs::canonicalize(parent) {
        Ok(p) => p,
        // VANISHED PARENT (2026-12-01 discard os error 2): the entry's whole
        // directory is already gone (deleted or moved after the status scan
        // that listed it). Erroring here surfaced as "io error: The system
        // cannot find the file specified" on every discard. The file is
        // unreachable from the worktree either way: for a tracked entry git
        // restore --worktree can still recreate it from the index, and for
        // an untracked entry git clean is a no-op - so pass the path through
        // UN-CANONICALIZED after a lexical escape check (canonicalize is
        // unavailable for a missing dir, so validate by components).
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let rel_path = std::path::Path::new(rel);
            if rel_path.is_absolute() || rel_path.components().any(|c| c == std::path::Component::ParentDir) {
                return Err(GitError::PathOutsideWorkspace(joined.to_path_buf()));
            }
            return Ok(joined.to_path_buf());
        }
        Err(e) => return Err(GitError::Io(e)),
    };
    if !canonical_parent.starts_with(repo_root) {
        return Err(GitError::PathOutsideWorkspace(canonical_parent));
    }
    let file_name = joined
        .file_name()
        .ok_or_else(|| GitError::InvalidPath(rel.into()))?;
    Ok(canonical_parent.join(file_name))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// VANISHED PARENT (2026-12-01 discard os error 2): an entry whose whole
    /// directory disappeared after the status scan must resolve (for git
    /// restore/clean pathspecs), not error "os error 2" — and lexical escapes
    /// (`..`, absolute) stay rejected even without canonicalization.
    #[test]
    fn resolve_within_repo_survives_vanished_parent() {
        let tmp = std::env::temp_dir().join(format!("kai-git-vp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        // The listed file's directory no longer exists.
        let ok = resolve_within_repo(&tmp, "gone-dir/edited.txt");
        assert!(ok.is_ok(), "vanished parent must resolve, got {ok:?}");
        // Traversal is still rejected without canonicalization.
        let esc = resolve_within_repo(&tmp, "../outside.txt");
        assert!(matches!(esc, Err(GitError::PathOutsideWorkspace(_))));
        let abs_path = if cfg!(windows) {
            "C:/Windows/system32/config.sys"
        } else {
            "/etc/hostname"
        };
        let abs = resolve_within_repo(&tmp, abs_path);
        assert!(matches!(abs, Err(GitError::PathOutsideWorkspace(_))));
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
