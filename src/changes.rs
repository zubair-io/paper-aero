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
