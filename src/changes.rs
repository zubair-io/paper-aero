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
/// Untracked files a line or a landing may carry, at most.
const UNTRACKED_LIMIT: usize = 2000;
/// The index tree and the working-tree tree, built in a private in-memory
/// index. Untracked files are left out, as `git stash` does, unless
/// `untracked` is set; ignored files are always left out.
fn trees(repo: &Repository, untracked: bool) -> Result<(git2::Oid, git2::Oid)> {
    let mut index = repo.index()?;
    ensure!(
        !index.has_conflicts(),
        "Resolve Git conflicts before starting a session"
    );
    let staged = index.write_tree()?;
    let mut opts = DiffOptions::new();
    opts.ignore_submodules(true).include_typechange(true);
    if untracked {
        opts.include_untracked(true).recurse_untracked_dirs(true);
    }
    let diff = repo.diff_index_to_workdir(Some(&index), Some(&mut opts))?;
    let mut new = 0;
    for delta in diff.deltas() {
        if delta.status() == git2::Delta::Untracked {
            new += 1;
            ensure!(
                new <= UNTRACKED_LIMIT,
                "More than {UNTRACKED_LIMIT} new files. Add a .gitignore first."
            );
            let path = delta.new_file().path().context("Missing new path")?;
            index.add_path(path)?;
            continue;
        }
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
    let (staged, working) = trees(&repo, false)?;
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

/// Records the working tree, new files included, as a commit under
/// `reference`, for a line on the goal map. Always writes a ref (a clean tree
/// records HEAD's tree), never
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
    let (_, working) = trees(&repo, true)?;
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

/// Merges a finished line into its goal: a real three-way merge of
/// `line` into `goal`, recorded as a merge commit on `goal`. When `goal`
/// does not exist yet it starts from `start`, the commit the goal began on.
/// Returns the merge commit, or the conflicting paths (nothing is written).
/// Only refs under the caller's namespace move; HEAD, the index, branches and
/// files are never touched.
pub fn merge_line(
    root: &Path,
    goal: &str,
    line: &str,
    start: &str,
    message: &str,
) -> Result<std::result::Result<String, Vec<String>>> {
    let repo = open_top(root)?;
    let theirs = repo.find_reference(line)?.peel_to_commit()?;
    let current = repo.find_reference(goal).ok();
    let ours = match &current {
        Some(r) => r.peel_to_commit()?,
        None => repo.revparse_single(start)?.peel_to_commit()?,
    };
    if repo.graph_descendant_of(ours.id(), theirs.id())? || ours.id() == theirs.id() {
        return Ok(Ok(ours.id().to_string()));
    }
    let mut index = repo.merge_commits(&ours, &theirs, None)?;
    if index.has_conflicts() {
        let paths = index
            .conflicts()?
            .filter_map(|c| c.ok())
            .filter_map(|c| c.our.or(c.their).or(c.ancestor))
            .map(|e| String::from_utf8_lossy(&e.path).into_owned())
            .collect();
        return Ok(Err(paths));
    }
    let tree = repo.find_tree(index.write_tree_to(&repo)?)?;
    let sig = git2::Signature::now("Paper Aero", "line@paper.local")?;
    let commit = repo.commit(None, &sig, &sig, message, &tree, &[&ours, &theirs])?;
    match current {
        // Move only from the commit merged against, so a racing merge fails.
        Some(_) => {
            repo.reference_matching(goal, commit, true, ours.id(), message)?;
        }
        None => {
            repo.reference(goal, commit, false, message)?;
        }
    }
    Ok(Ok(commit.to_string()))
}

/// What a landing would carry: the working tree, new files included, as a
/// commit under `reference` on top of HEAD (and the goal's merges, when
/// given), plus every path that differs from `base`.
pub struct Landing {
    pub commit: String,
    pub files: Vec<LandFile>,
}
pub struct LandFile {
    pub path: String,
    /// None when the file is deleted.
    pub blob: Option<String>,
    pub mode: i32,
}
pub fn land_snapshot(
    root: &Path,
    reference: &str,
    goal: Option<&str>,
    base: &str,
    message: &str,
) -> Result<Landing> {
    let repo = open_top(root)?;
    let head = repo.head()?.peel_to_commit()?;
    let base = repo.find_commit(git2::Oid::from_str(base)?).context(
        "This checkout doesn't have the target branch's latest commit. Pull, then land again.",
    )?;
    let (_, working) = trees(&repo, true)?;
    let merged = goal
        .and_then(|r| repo.find_reference(r).ok())
        .and_then(|r| r.peel_to_commit().ok());
    let mut parents = vec![&head];
    if let Some(m) = merged.as_ref().filter(|m| m.id() != head.id()) {
        parents.push(m);
    }
    let sig = git2::Signature::now("Paper Aero", "land@paper.local")?;
    let tree = repo.find_tree(working)?;
    let commit = repo.commit(None, &sig, &sig, message, &tree, &parents)?;
    repo.reference(reference, commit, true, message)?;
    let mut opts = DiffOptions::new();
    opts.ignore_submodules(true).include_typechange(true);
    let diff = repo.diff_tree_to_tree(Some(&base.tree()?), Some(&tree), Some(&mut opts))?;
    let mut files = vec![];
    for d in diff.deltas() {
        let new = d.new_file();
        ensure!(
            new.mode() != git2::FileMode::Commit,
            "Submodules can't be landed from here"
        );
        let path = new.path().or(d.old_file().path()).context("Missing path")?;
        let gone = d.status() == git2::Delta::Deleted;
        if d.status() == git2::Delta::Renamed {
            let old = d.old_file().path().context("Missing path")?;
            files.push(LandFile {
                path: old.to_string_lossy().into(),
                blob: None,
                mode: 0o100644,
            });
        }
        files.push(LandFile {
            path: path.to_string_lossy().into(),
            blob: (!gone).then(|| new.id().to_string()),
            mode: if gone {
                0o100644
            } else {
                i32::from(new.mode())
            },
        });
    }
    Ok(Landing {
        commit: commit.to_string(),
        files,
    })
}

/// The tree of a commit, by id.
pub fn commit_tree(root: &Path, commit: &str) -> Result<String> {
    let repo = open_top(root)?;
    Ok(repo
        .find_commit(git2::Oid::from_str(commit)?)?
        .tree_id()
        .to_string())
}

/// The bytes of one blob, for sending it to GitHub.
pub fn blob(root: &Path, id: &str) -> Result<Vec<u8>> {
    let repo = open_top(root)?;
    Ok(repo.find_blob(git2::Oid::from_str(id)?)?.content().to_vec())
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

    fn repo_with(name: &str, files: &[(&str, &str)]) -> (PathBuf, Repository, git2::Oid) {
        let dir = std::env::temp_dir().join(format!("paper-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.canonicalize().unwrap();
        let repo = Repository::init(&root).unwrap();
        let mut index = repo.index().unwrap();
        for (f, c) in files {
            fs::write(root.join(f), c).unwrap();
            index.add_path(Path::new(f)).unwrap();
        }
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("t", "t@t").unwrap();
        let head = repo
            .commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();
        drop(tree);
        (root, repo, head)
    }
    fn read(repo: &Repository, commit: &str, path: &str) -> String {
        let c = repo
            .find_commit(git2::Oid::from_str(commit).unwrap())
            .unwrap();
        let id = c.tree().unwrap().get_path(Path::new(path)).unwrap().id();
        String::from_utf8(repo.find_blob(id).unwrap().content().to_vec()).unwrap()
    }

    #[test]
    fn finished_lines_merge_into_the_goal_ref_and_conflicts_write_nothing() {
        let (root, repo, _) = repo_with("merge", &[("a.txt", "a\n"), ("b.txt", "b\n")]);
        let goal = "refs/paperaero/goal/g";
        // Line 1 forks, edits a.txt, ends, merges.
        line_snapshot(&root, "refs/paperaero/line/g/1", None, "fork").unwrap();
        fs::write(root.join("a.txt"), "a1\n").unwrap();
        line_snapshot(
            &root,
            "refs/paperaero/end/g/1",
            Some("refs/paperaero/line/g/1"),
            "end",
        )
        .unwrap();
        let m1 = merge_line(
            &root,
            goal,
            "refs/paperaero/end/g/1",
            "refs/paperaero/line/g/1^",
            "m1",
        )
        .unwrap()
        .unwrap();
        assert_eq!(read(&repo, &m1, "a.txt"), "a1\n");
        assert_eq!(
            repo.find_commit(git2::Oid::from_str(&m1).unwrap())
                .unwrap()
                .parent_count(),
            2
        );
        // Line 2 forks from the shared tree, adds a new file, ends, merges on top.
        line_snapshot(&root, "refs/paperaero/line/g/2", None, "fork").unwrap();
        fs::write(root.join("new.txt"), "n\n").unwrap();
        line_snapshot(
            &root,
            "refs/paperaero/end/g/2",
            Some("refs/paperaero/line/g/2"),
            "end",
        )
        .unwrap();
        let m2 = merge_line(
            &root,
            goal,
            "refs/paperaero/end/g/2",
            "refs/paperaero/line/g/2^",
            "m2",
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            read(&repo, &m2, "new.txt"),
            "n\n",
            "new files travel with the line"
        );
        assert_eq!(read(&repo, &m2, "a.txt"), "a1\n");
        assert_eq!(
            repo.find_reference(goal)
                .unwrap()
                .target()
                .unwrap()
                .to_string(),
            m2
        );
        // Merging the same line again changes nothing.
        assert_eq!(
            merge_line(&root, goal, "refs/paperaero/end/g/2", "HEAD", "again")
                .unwrap()
                .unwrap(),
            m2
        );

        // A line built from the original b.txt that changes it differently from
        // a merged line conflicts, and the goal ref stays put.
        let sig = git2::Signature::now("t", "t@t").unwrap();
        let base = repo.head().unwrap().peel_to_commit().unwrap();
        let mk = |text: &str, r: &str| {
            let mut idx = Repository::open(&root).unwrap().index().unwrap();
            idx.read_tree(&base.tree().unwrap()).unwrap();
            let blob = repo.blob(text.as_bytes()).unwrap();
            let mut e = idx.get_path(Path::new("b.txt"), 0).unwrap();
            e.id = blob;
            e.file_size = text.len() as u32;
            idx.add(&e).unwrap();
            let tree = repo.find_tree(idx.write_tree_to(&repo).unwrap()).unwrap();
            let c = repo.commit(None, &sig, &sig, r, &tree, &[&base]).unwrap();
            repo.reference(r, c, true, r).unwrap();
        };
        mk("x\n", "refs/paperaero/end/g/3");
        merge_line(&root, goal, "refs/paperaero/end/g/3", "HEAD", "m3")
            .unwrap()
            .unwrap();
        let before = repo.find_reference(goal).unwrap().target().unwrap();
        mk("y\n", "refs/paperaero/end/g/4");
        let conflict = merge_line(&root, goal, "refs/paperaero/end/g/4", "HEAD", "m4").unwrap();
        assert_eq!(conflict, Err(vec!["b.txt".to_owned()]));
        assert_eq!(repo.find_reference(goal).unwrap().target().unwrap(), before);
        // HEAD never moved.
        assert_eq!(repo.head().unwrap().target().unwrap(), base.id());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn landing_lists_every_path_that_differs_from_the_target() {
        let (root, repo, head) = repo_with("land", &[("a.txt", "a\n"), ("gone.txt", "g\n")]);
        fs::write(root.join("a.txt"), "a2\n").unwrap();
        fs::remove_file(root.join("gone.txt")).unwrap();
        fs::write(root.join("new.txt"), "n\n").unwrap();
        fs::write(root.join(".gitignore"), "secret.txt\n").unwrap();
        fs::write(root.join("secret.txt"), "s\n").unwrap();
        let l = land_snapshot(
            &root,
            "refs/paperaero/land/g",
            None,
            &head.to_string(),
            "land",
        )
        .unwrap();
        let mut paths: Vec<(String, bool)> = l
            .files
            .iter()
            .map(|f| (f.path.clone(), f.blob.is_some()))
            .collect();
        paths.sort();
        assert_eq!(
            paths,
            [
                (".gitignore".into(), true),
                ("a.txt".into(), true),
                ("gone.txt".into(), false),
                ("new.txt".into(), true)
            ],
            "ignored files never land"
        );
        assert_eq!(read(&repo, &l.commit, "a.txt"), "a2\n");
        assert!(
            land_snapshot(
                &root,
                "refs/paperaero/land/g",
                None,
                "0123456789012345678901234567890123456789",
                "x"
            )
            .is_err()
        );
        assert_eq!(repo.head().unwrap().target().unwrap(), head);
        let _ = fs::remove_dir_all(&root);
    }

    fn changed(repo: &Repository, from: &str, to: &str) -> Vec<String> {
        let tree = |r: &str| repo.revparse_single(r).unwrap().peel_to_tree().unwrap();
        let diff = repo
            .diff_tree_to_tree(Some(&tree(from)), Some(&tree(to)), None)
            .unwrap();
        let mut paths: Vec<String> = diff
            .deltas()
            .map(|d| d.new_file().path().unwrap().to_string_lossy().into_owned())
            .collect();
        paths.sort();
        paths
    }

    /// Research 08: A forks, someone else writes a file, A finishes. A's
    /// line must not claim the other writer's edit.
    #[test]
    fn a_line_never_carries_another_writers_edits() {
        let (root, repo, _) = repo_with("attrib", &[("a.txt", "a\n")]);
        let fork = "refs/paperaero/line/g/a";
        let end = "refs/paperaero/end/g/a";
        line_snapshot(&root, fork, None, "fork").unwrap();
        fs::write(root.join("b.txt"), "written by another line\n").unwrap();
        fs::write(root.join("a.txt"), "a, by line a\n").unwrap();
        line_snapshot(&root, end, Some(fork), "end").unwrap();
        assert_eq!(changed(&repo, fork, end), ["a.txt"]);
        let _ = fs::remove_dir_all(&root);
    }

    /// Research 08: an edit made after acceptance must not land.
    #[test]
    fn land_publishes_the_accepted_tree_not_later_edits() {
        let (root, repo, head) = repo_with("accepted", &[("a.txt", "a\n")]);
        fs::write(root.join("a.txt"), "accepted\n").unwrap();
        let accepted = repo.revparse_single("HEAD").unwrap().id();
        let _ = accepted;
        fs::write(root.join("late.txt"), "edited after acceptance\n").unwrap();
        let l = land_snapshot(&root, "refs/paperaero/land/g", None, &head.to_string(), "land")
            .unwrap();
        let paths: Vec<&str> = l.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["a.txt"]);
        let _ = fs::remove_dir_all(&root);
    }
}
