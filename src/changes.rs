use super::*;
use git2::{DiffFormat, DiffOptions, Repository};
pub fn read(root: &Path) -> Result<(String, String)> {
    if !root.join(".git").exists() {
        return Ok(("Not a Git repository.".into(), String::new()));
    }
    let repo = Repository::open(root)?;
    ensure!(
        repo.workdir().context("Bare repository")?.canonicalize()? == root,
        "Unexpected Git worktree"
    );
    let tree = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
    let mut opts = DiffOptions::new();
    opts.include_untracked(true)
        .ignore_submodules(true)
        .max_size(2_000_000);
    let changes = repo.diff_tree_to_workdir_with_index(tree.as_ref(), Some(&mut opts))?;
    let status = changes
        .deltas()
        .take(500)
        .map(|d| {
            format!(
                "{:?}  {}",
                d.status(),
                d.new_file().path().unwrap_or(Path::new("?")).display()
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let mut patch = String::new();
    changes.print(DiffFormat::Patch, |_, _, l| {
        if patch.len() < 100000 {
            if matches!(l.origin(), '+' | '-' | ' ') {
                patch.push(l.origin())
            }
            patch.push_str(&String::from_utf8_lossy(l.content()))
        }
        true
    })?;
    if patch.len() >= 100000 {
        patch.push_str("\n[Preview truncated]")
    }
    Ok((status, patch))
}

// Inspect only explicit project roots. Never discover a repository above a grant
// or recursively open unrelated repositories below a design folder.
pub fn project(a: &App, key: &str) -> Result<V> {
    let p = a.one("projects", key)?;
    let root = PathBuf::from(field(&p, "root_path")?);
    let main_name = field(&p, "name")?;
    let mut repositories = Vec::new();
    let mut report = json!({"status":"","diff":"","checkpoint":false});
    let mut inspect = |mount: &str, name: &str, writable: bool, path: Result<PathBuf>| {
        let mut group = json!({"mount":mount,"name":name,"writable":writable});
        let result = path.and_then(|path| {
            if !path.join(".git").try_exists()? {
                return Ok(None);
            }
            Ok(Some(read(&path)?))
        });
        match result {
            Ok(None) => return,
            Ok(Some((status, diff))) => {
                if mount == "/workspace" {
                    report["checkpoint"] = json!(root.join(".git").is_dir());
                    report["status"] = json!(status);
                    report["diff"] = json!(diff);
                }
                group["status"] = json!(status);
                group["diff"] = json!(diff);
            }
            Err(_) => group["error"] = json!("Cannot read this folder. Check folder access."),
        }
        repositories.push(group);
    };
    inspect("/workspace", main_name, true, scope(&root, ""));
    for row in a.rows(
        "select * from project_folders where project_id=? order by rowid",
        &[key],
    )? {
        let mount = field(&row, "mount")?;
        inspect(
            mount,
            mount.trim_start_matches("/folders/"),
            row["writable"] == 1,
            folders::granted(a, &row),
        );
    }
    report["repositories"] = V::Array(repositories);
    Ok(report)
}

// Build a stash-compatible snapshot without running project-controlled Git
// commands on the host. Only the private in-memory index is updated.
pub fn checkpoint(root: &Path, reference: &str) -> Result<bool> {
    let repo = Repository::open(root)?;
    ensure!(
        repo.workdir().context("Bare repository")?.canonicalize()? == root
            && repo.path().canonicalize()? == root.join(".git"),
        "Unexpected Git worktree"
    );
    let head = match repo.head() {
        Ok(head) => head.peel_to_commit()?,
        Err(e) if e.code() == git2::ErrorCode::UnbornBranch => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    let mut index = repo.index()?;
    ensure!(
        !index.has_conflicts(),
        "Resolve Git conflicts before starting a session"
    );
    let staged = index.write_tree()?;
    let mut opts = DiffOptions::new();
    opts.ignore_submodules(true).include_typechange(true);
    let diff = repo.diff_index_to_workdir(Some(&index), Some(&mut opts))?;
    for delta in diff.deltas() {
        // Gitlinks are commits in another checkout. Keep the recorded index
        // entry even when that checkout has its own uncommitted files.
        if delta.old_file().mode() == git2::FileMode::Commit {
            continue;
        }
        let file = delta.old_file();
        let path = file.path().context("Missing tracked path")?;
        match delta.status() {
            git2::Delta::Deleted => index.remove_path(path)?,
            git2::Delta::Modified | git2::Delta::Typechange => index.add_path(path)?,
            status => bail!("Cannot snapshot {} ({status:?})", path.display()),
        }
    }
    let working = index.write_tree()?;
    if staged == head.tree_id() && working == staged {
        return Ok(false);
    }
    let sig = git2::Signature::now("Paper Aero", "checkpoint@paper.local")?;
    let staged_commit = repo.commit(
        None,
        &sig,
        &sig,
        "Paper Aero index",
        &repo.find_tree(staged)?,
        &[&head],
    )?;
    let snapshot = repo.commit(
        None,
        &sig,
        &sig,
        "Paper Aero checkpoint",
        &repo.find_tree(working)?,
        &[&head, &repo.find_commit(staged_commit)?],
    )?;
    repo.reference(reference, snapshot, false, "Paper Aero session checkpoint")?;
    Ok(true)
}
