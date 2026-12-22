//! Land: publish a finished goal as a pull request into the repository's
//! default branch. The project's own rules (branch protection, required
//! reviews and checks) then decide when it merges. Paper Aero never pushes to
//! that branch.
//!
//! 1. `landPreview` records the working tree, new files included, as
//!    `refs/paperaero/land/<goal>` (with the goal's line merges as a parent)
//!    and lists every path that differs from the default branch on GitHub.
//! 2. `landGoal`, after you confirm that list, sends those files through the
//!    GitHub API (no local `git` runs, so no project hooks or config), makes
//!    one commit on top of the default branch on a new `paperaero/…` branch,
//!    and opens the pull request.
use super::*;
use base64::Engine;

const MAX_FILES: usize = 500;
const MAX_BYTES: usize = 50 * 1024 * 1024;

struct Plan {
    repo: String,
    base: String,
    base_sha: String,
    branch: String,
    title: String,
    root: PathBuf,
    landing: changes::Landing,
    digest: String,
}

/// A branch name for the goal, always under `paperaero/`.
pub fn branch_for(goal: &str, title: &str) -> String {
    let mut slug = String::new();
    for c in title.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_end_matches('-');
    let id: String = goal
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    if slug.is_empty() {
        format!("paperaero/{id}")
    } else {
        format!("paperaero/{id}-{slug}")
    }
}

fn digest(files: &[changes::LandFile]) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    for f in files {
        (&f.path, &f.blob, f.mode).hash(&mut h);
    }
    format!("{:016x}", h.finish())
}

async fn plan(a: &App, goal: &str, project: &str) -> Result<Plan> {
    let s = a.one("sessions", goal)?;
    ensure!(
        s["project_id"] == project && s["parent_session_id"].is_null(),
        "Goal unavailable"
    );
    ensure!(
        s["status"] == "completed"
            && !a
                .rows("select 1 from goals where session_id=?", &[goal])?
                .is_empty(),
        "Accept the goal before landing it"
    );
    let root = PathBuf::from(field(&a.one("projects", project)?, "root_path")?);
    ensure!(
        root.join(".git").is_dir(),
        "This project isn't a Git repository"
    );
    let repo = merge::origin(&root)?;
    let info = merge::github_with(&["api", &format!("repos/{repo}")], None).await?;
    let base = field(&info, "default_branch")?.to_owned();
    ensure!(
        base.chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c)),
        "Unsupported target branch"
    );
    let head = merge::github_with(
        &["api", &format!("repos/{repo}/git/ref/heads/{base}")],
        None,
    )
    .await?;
    let base_sha = head["object"]["sha"]
        .as_str()
        .context("Target branch unavailable")?
        .to_owned();
    let title = s["task"]
        .as_str()
        .unwrap_or("Paper Aero goal")
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_owned();
    let title = if title.is_empty() {
        "Paper Aero goal".to_owned()
    } else {
        title.chars().take(120).collect()
    };
    let branch = branch_for(goal, &title);
    ensure!(
        branch != base && branch.starts_with("paperaero/"),
        "Unsupported branch"
    );
    let reference = format!("refs/paperaero/land/{goal}");
    let goal_ref = format!("refs/paperaero/goal/{goal}");
    let message = format!("{title}\n\nLanded by Paper Aero from goal {goal}.");
    let landing = tokio::task::block_in_place(|| {
        changes::land_snapshot(&root, &reference, Some(&goal_ref), &base_sha, &message)
    })?;
    ensure!(
        !landing.files.is_empty(),
        "Nothing to land: the files match {base}"
    );
    ensure!(
        landing.files.len() <= MAX_FILES,
        "More than {MAX_FILES} files differ from {base}. Land it by hand."
    );
    let digest = digest(&landing.files);
    Ok(Plan {
        repo,
        base,
        base_sha,
        branch,
        title,
        root,
        landing,
        digest,
    })
}

fn files_json(p: &Plan) -> V {
    json!(p.landing.files.iter().map(|f| json!({"path": f.path, "change": if f.blob.is_none() {"deleted"} else {"changed"}})).collect::<Vec<_>>())
}

pub async fn preview(a: &App, goal: &str, project: &str) -> Result<V> {
    if let Some(done) = a
        .rows("select * from goal_lands where session_id=?", &[goal])?
        .pop()
    {
        return Ok(json!({"landed": done}));
    }
    let p = plan(a, goal, project).await?;
    Ok(
        json!({"repo": p.repo, "base": p.base, "branch": p.branch, "files": files_json(&p),
        "digest": p.digest, "commit": p.landing.commit}),
    )
}

pub async fn land(a: &App, goal: &str, project: &str, seen: &str) -> Result<V> {
    if let Some(done) = a
        .rows("select * from goal_lands where session_id=?", &[goal])?
        .pop()
    {
        return Ok(json!({"landed": done}));
    }
    let p = plan(a, goal, project).await?;
    ensure!(
        p.digest == seen,
        "The files changed since you looked. Review the new list and land again."
    );
    let repo = &p.repo;
    let mut tree = vec![];
    let mut bytes = 0;
    for f in &p.landing.files {
        let Some(blob) = &f.blob else {
            tree.push(json!({"path": f.path, "mode": "100644", "type": "blob", "sha": V::Null}));
            continue;
        };
        let content = changes::blob(&p.root, blob)?;
        bytes += content.len();
        ensure!(
            bytes <= MAX_BYTES,
            "More than 50 MB to land. Land it by hand."
        );
        let made = merge::github_with(
            &["api", "--method", "POST", &format!("repos/{repo}/git/blobs"), "--input", "-"],
            Some(&json!({"content": base64::engine::general_purpose::STANDARD.encode(&content), "encoding": "base64"})),
        )
        .await?;
        let sha = field(&made, "sha")?;
        ensure!(sha == blob, "GitHub stored {} differently", f.path);
        tree.push(
            json!({"path": f.path, "mode": format!("{:o}", f.mode), "type": "blob", "sha": sha}),
        );
    }
    let base_tree = tokio::task::block_in_place(|| changes::commit_tree(&p.root, &p.base_sha))?;
    let made = merge::github_with(
        &[
            "api",
            "--method",
            "POST",
            &format!("repos/{repo}/git/trees"),
            "--input",
            "-",
        ],
        Some(&json!({"base_tree": base_tree, "tree": tree})),
    )
    .await?;
    let commit = merge::github_with(
        &[
            "api",
            "--method",
            "POST",
            &format!("repos/{repo}/git/commits"),
            "--input",
            "-",
        ],
        Some(
            &json!({"message": format!("{}\n\nLanded by Paper Aero from goal {goal}.", p.title),
            "tree": field(&made, "sha")?, "parents": [p.base_sha]}),
        ),
    )
    .await?;
    let sha = field(&commit, "sha")?.to_owned();
    // A new branch only: this fails if the branch already exists.
    merge::github_with(
        &[
            "api",
            "--method",
            "POST",
            &format!("repos/{repo}/git/refs"),
            "--input",
            "-",
        ],
        Some(&json!({"ref": format!("refs/heads/{}", p.branch), "sha": sha})),
    )
    .await?;
    let checks = a.rows(
        "select count(*) as n, coalesce(sum(result='passed'),0) as ok from goal_checks c where session_id=? and rowid=(select max(rowid) from goal_checks where session_id=c.session_id and stage=c.stage)",
        &[goal],
    )?;
    let (n, ok) = checks
        .first()
        .map(|c| (c["n"].as_i64().unwrap_or(0), c["ok"].as_i64().unwrap_or(0)))
        .unwrap_or((0, 0));
    let pr = merge::github_with(
        &["api", "--method", "POST", &format!("repos/{repo}/pulls"), "--input", "-"],
        Some(&json!({"title": p.title, "head": p.branch, "base": p.base,
            "body": format!("Landed by Paper Aero from goal `{goal}`, accepted on the Mac.\n\n- Proof: {ok} of {n} stages passed on the host.\n- {} files changed.\n- The lines behind it are kept locally under `refs/paperaero/goal/{goal}`.", p.landing.files.len())})),
    )
    .await?;
    let number = pr["number"].as_i64();
    let url = pr["html_url"].as_str().unwrap_or("").to_owned();
    a.change(
        "insert into goal_lands(session_id,repo,base,branch,commit_id,pr_number,pr_url) values(?,?,?,?,?,?,?)",
        params![goal, repo, p.base, p.branch, sha, number, url],
    )?;
    agent::message(
        a,
        goal,
        "system",
        &format!(
            "Landed: opened pull request #{} into {} ({url}).",
            number.unwrap_or(0),
            p.base
        ),
        &V::Null,
        &V::Null,
    )?;
    Ok(json!({"landed": a.rows("select * from goal_lands where session_id=?", &[goal])?.pop()}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn branches_stay_under_paperaero() {
        assert_eq!(
            branch_for("0123456789", "Fix: grid keeps its place!"),
            "paperaero/01234567-fix-grid-keeps-its-place"
        );
        assert_eq!(branch_for("ab", "!!!"), "paperaero/ab");
        assert!(branch_for("g", &"x".repeat(200)).len() < 60);
        assert_eq!(branch_for("../g", "main"), "paperaero/g-main");
    }
}
