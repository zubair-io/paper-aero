// Public, immutable input trees. No checkout, credential helper, filter, hook or submodule.
use super::*;
use sha2::{Digest, Sha256};
use std::os::unix::fs::PermissionsExt;

fn component(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && !s.starts_with(['.', '-'])
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
}
pub fn valid(repo: &str, rev: &str) -> bool {
    repo.split_once('/')
        .is_some_and(|(o, n)| component(o) && component(n))
        && (rev == "HEAD" || (rev.len() == 40 && rev.bytes().all(|b| b.is_ascii_hexdigit())))
}

pub fn base(a: &Server, k: &str) -> PathBuf {
    a.dir.join("sources").join(k)
}
pub fn mount(a: &Server, k: &str) -> Result<String> {
    let path = base(a, k);
    fs::create_dir_all(&path)?;
    Ok(format!("{}:/sources:ro", path.display()))
}

fn export(
    repo: &git2::Repository,
    tree: &git2::Tree,
    dir: &Path,
    budget: &mut (usize, usize),
    depth: usize,
) -> Result<()> {
    ensure!(depth < 64, "Source too deeply nested");
    for entry in tree.iter() {
        budget.0 = budget.0.checked_sub(1).context("Too many source entries")?;
        let name = entry.name().context("Invalid source filename")?;
        ensure!(
            name != "."
                && name != ".."
                && !name.eq_ignore_ascii_case(".git")
                && !name.contains(['/', ':', '\\'])
                && !name.chars().any(char::is_control),
            "Invalid source entry"
        );
        let path = dir.join(name);
        match entry.filemode() {
            0o040000 => {
                fs::create_dir(&path)?;
                export(repo, &repo.find_tree(entry.id())?, &path, budget, depth + 1)?;
            }
            0o100644 | 0o100755 => {
                let blob = repo.find_blob(entry.id())?;
                budget.1 = budget
                    .1
                    .checked_sub(blob.size())
                    .context("Source too large")?;
                use std::io::Write;
                let mut file = fs::File::create_new(&path)?;
                file.write_all(blob.content())?;
                if entry.filemode() == 0o100755 {
                    file.set_permissions(fs::Permissions::from_mode(0o755))?;
                }
            }
            // Neither symlinks nor submodules are materialized.
            0o120000 | 0o160000 => continue,
            _ => bail!("Unsupported source entry"),
        }
    }
    Ok(())
}
pub async fn fetch(a: &Server, k: &str, repo: &str, rev: &str) -> Result<String> {
    ensure!(
        valid(repo, rev),
        "Use owner/repository and HEAD or a full commit SHA"
    );
    let folder = base(a, k);
    fs::create_dir_all(&folder)?;
    let stage = tempfile::tempdir_in(&a.dir)?;
    let bare = stage.path().join("git");
    git2::Repository::init_bare(&bare)?;
    let out = timeout(
        Duration::from_secs(120),
        Command::new("/usr/bin/git")
            .env_clear()
            .env("HOME", stage.path())
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .current_dir(&bare)
            .args([
                "-c",
                "http.followRedirects=false",
                "-c",
                "fetch.fsckObjects=true",
                "fetch",
                "--quiet",
                "--no-tags",
                "--depth=1",
                "--no-recurse-submodules",
                &format!("https://github.com/{repo}.git"),
                rev,
            ])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .context("Source fetch timed out")??;
    ensure!(
        out.status.success(),
        "Cannot fetch public GitHub source {repo} at {rev}. Check the repository, revision and connectivity."
    );
    tokio::task::spawn_blocking(move || -> Result<String>{
        let git=git2::Repository::open_bare(bare)?;
        let head=fs::read_to_string(git.path().join("FETCH_HEAD"))?;let commit=git.find_commit(git2::Oid::from_str(head.split_whitespace().next().context("Missing fetched commit")?)?)?;
        let sha=commit.id().to_string();
        let dest=folder.join(&sha);
        let tree=stage.path().join("tree");
        if !dest.exists(){
            fs::create_dir(&tree)?;
            export(&git,&commit.tree()?,&tree,&mut(60000,512*1024*1024),0)?;
            fs::rename(tree,&dest)?;
        }
        Ok(format!("Source pinned at /sources/{sha} (read-only, symlinks and submodules omitted). Copy it to a new project directory before editing or building."))
    }).await?
}

// Hash the same regular files and executable bits that the isolated builder receives.
pub fn snapshot(root: &Path, dest: Option<&Path>) -> Result<String> {
    snapshot_inner(root, dest, false)
}

/// Snapshot excluding only a real top-level `.build` directory (SwiftPM output).
pub fn swift_snapshot(root: &Path) -> Result<String> {
    snapshot_inner(root, None, true)
}

pub fn stage_swift(root: &Path, dest: &Path, expected: &str) -> Result<()> {
    ensure!(
        snapshot_inner(root, Some(dest), true)? == expected,
        "Approved sources changed"
    );
    ensure!(snapshot(dest, None)? == expected, "Staged sources changed");
    Ok(())
}

#[test]
fn staging_binds_approval_to_inputs() -> Result<()> {
    let src = tempfile::tempdir()?;
    fs::write(src.path().join("Package.swift"), "original")?;
    let hash = swift_snapshot(src.path())?;
    fs::create_dir(src.path().join(".build"))?;
    fs::write(src.path().join(".build/untrusted"), "ignored")?;
    let dst = tempfile::tempdir()?;
    stage_swift(src.path(), dst.path(), &hash)?;
    assert!(!dst.path().join(".build").exists());
    fs::write(src.path().join("Package.swift"), "changed")?;
    assert!(stage_swift(src.path(), tempfile::tempdir()?.path(), &hash).is_err());
    Ok(())
}

fn snapshot_inner(root: &Path, dest: Option<&Path>, skip_build: bool) -> Result<String> {
    fn visit(
        root: &Path,
        rel: &Path,
        dest: Option<&Path>,
        hash: &mut Sha256,
        depth: usize,
        skip_build: bool,
    ) -> Result<()> {
        ensure!(depth < 72, "Directory too deep");
        let mut paths = fs::read_dir(root.join(rel))?.collect::<std::io::Result<Vec<_>>>()?;
        paths.sort_by_key(|p| p.file_name());
        for item in paths {
            let name = item.file_name();
            if matches!(
                name.to_str(),
                Some(".git" | "target" | "DerivedData" | ".DS_Store")
            ) {
                continue;
            }
            let path = rel.join(&name);
            let ty = item.file_type()?;
            if skip_build && depth == 0 && name == ".build" && ty.is_dir() {
                continue;
            }
            hash.update(path.as_os_str().as_encoded_bytes());
            hash.update([0]);
            if ty.is_dir() {
                hash.update(b"d");
                if let Some(dir) = dest {
                    fs::create_dir(dir.join(&path))?;
                }
                visit(root, &path, dest, hash, depth + 1, skip_build)?;
            } else if ty.is_file() {
                let meta = item.metadata()?;
                hash.update(b"f");
                hash.update(meta.len().to_le_bytes());
                hash.update((meta.permissions().mode() & 0o111).to_le_bytes());
                let mut file = fs::File::open(item.path())?;
                if let Some(dir) = dest {
                    let mut out = fs::File::create_new(dir.join(&path))?;
                    std::io::copy(&mut file, &mut out)?;
                    out.set_permissions(fs::Permissions::from_mode(
                        meta.permissions().mode() & 0o777,
                    ))?;
                    file = fs::File::open(dir.join(&path))?;
                }
                std::io::copy(&mut file, hash)?;
            } else if ty.is_symlink() && dest.is_none() {
                hash.update(b"l");
                hash.update(fs::read_link(item.path())?.as_os_str().as_encoded_bytes());
            } else {
                bail!(
                    "Build inputs must be regular files. Remove links and special files from the recipe directory."
                )
            }
        }
        Ok(())
    }
    let mut hash = Sha256::new();
    visit(root, Path::new(""), dest, &mut hash, 0, skip_build)?;
    Ok(format!("{:x}", hash.finalize()))
}

#[test]
fn pinned_inputs() {
    assert!(valid("example/project", "HEAD"));
    assert!(!valid("example/../p", "HEAD"));
    assert!(!valid("example/project", "--upload-pack"));
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    fs::write(a.path().join("file"), "1").unwrap();
    let before = snapshot(a.path(), Some(b.path())).unwrap();
    assert_eq!(before, snapshot(b.path(), None).unwrap());
    fs::write(a.path().join("file"), "2").unwrap();
    assert_ne!(before, snapshot(a.path(), None).unwrap());
}
