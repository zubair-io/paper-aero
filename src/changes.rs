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

fn open_top(root: &Path) -> Result<Repository> {
    let repo = Repository::open(root)?;
    ensure!(
        repo.workdir().context("Bare repository")?.canonicalize()? == root
            && repo.path().canonicalize()? == root.join(".git"),
        "Unexpected Git worktree"
    );
    Ok(repo)
}
/// The index tree and the tracked working-tree tree, built in a private
/// in-memory index. Untracked files are left out, as `git stash` does.
fn trees(repo: &Repository) -> Result<(git2::Oid, git2::Oid)> {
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
    Ok((staged, index.write_tree()?))
}

// Build a stash-compatible snapshot without running project-controlled Git
// commands on the host. Only the private in-memory index is updated.
pub fn checkpoint(root: &Path, reference: &str) -> Result<bool> {
    let repo = open_top(root)?;
    let head = match repo.head() {
        Ok(head) => head.peel_to_commit()?,
        Err(e) if e.code() == git2::ErrorCode::UnbornBranch => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    let (staged, working) = trees(&repo)?;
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

/// Records the working tree as a commit under `reference`, for a line on the
/// goal map. Always writes a ref (a clean tree records HEAD's tree), never
/// replaces one that exists, and never touches HEAD, the index or any branch.
/// `after`, when given and present, becomes the first parent, so the line's
/// own diff is `after..reference`.
pub fn line_snapshot(
    root: &Path,
    reference: &str,
    after: Option<&str>,
    message: &str,
) -> Result<Option<String>> {
    let repo = open_top(root)?;
    if repo.find_reference(reference).is_ok() {
        return Ok(None);
    }
    let head = match repo.head() {
        Ok(head) => head.peel_to_commit()?,
        Err(e) if e.code() == git2::ErrorCode::UnbornBranch => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let (_, working) = trees(&repo)?;
    let base = after
        .and_then(|r| repo.find_reference(r).ok())
        .and_then(|r| r.peel_to_commit().ok());
    let mut parents = vec![base.as_ref().unwrap_or(&head)];
    if base.is_some() {
        parents.push(&head);
    }
    let sig = git2::Signature::now("Paper Aero", "line@paper.local")?;
    let commit = repo.commit(
        None,
        &sig,
        &sig,
        message,
        &repo.find_tree(working)?,
        &parents,
    )?;
    repo.reference(reference, commit, false, message)?;
    Ok(Some(commit.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn line_refs_record_fork_and_end_without_touching_head() {
        let dir = std::env::temp_dir().join(format!("paper-lines-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.canonicalize().unwrap();
        let repo = Repository::init(&root).unwrap();
        fs::write(root.join("a.txt"), "one\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("t", "t@t").unwrap();
        let head = repo
            .commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();

        // A clean tree still gets a fork ref, on HEAD's tree.
        let fork = "refs/paperaero/line/g/w";
        let first = line_snapshot(&root, fork, None, "fork").unwrap().unwrap();
        let c = repo
            .find_commit(git2::Oid::from_str(&first).unwrap())
            .unwrap();
        assert_eq!(c.tree_id(), tree.id());
        assert_eq!(c.parent_id(0).unwrap(), head);
        // Never replaced.
        assert!(line_snapshot(&root, fork, None, "again").unwrap().is_none());

        // The line edits a tracked file; its end ref follows the fork.
        fs::write(root.join("a.txt"), "two\n").unwrap();
        let end = line_snapshot(&root, "refs/paperaero/end/g/w", Some(fork), "end")
            .unwrap()
            .unwrap();
        let e = repo
            .find_commit(git2::Oid::from_str(&end).unwrap())
            .unwrap();
        assert_eq!(e.parent_id(0).unwrap().to_string(), first);
        assert_eq!(e.parent_id(1).unwrap(), head);
        let blob = e.tree().unwrap().get_name("a.txt").unwrap().id();
        assert_eq!(repo.find_blob(blob).unwrap().content(), b"two\n");

        // HEAD, the index and the working tree are untouched.
        assert_eq!(repo.head().unwrap().target().unwrap(), head);
        assert!(
            repo.index()
                .unwrap()
                .get_path(Path::new("a.txt"), 0)
                .unwrap()
                .id
                != blob
        );
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "two\n");
        let _ = fs::remove_dir_all(&dir);
    }
}
