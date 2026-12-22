// Only a top-level session can request this. GitHub still enforces branch rules.
use super::*;

#[derive(Debug, PartialEq)]
pub struct Merge {
    repo: String,
    number: u64,
    sha: String,
    base: String,
}

pub(crate) fn origin(dir: &Path) -> Result<String> {
    let repo = git2::Repository::open(dir)?;
    ensure!(repo.workdir() == Some(dir), "Run from the repository root");
    let remote = repo.find_remote("origin")?;
    merge_request::repo(remote.url().unwrap_or_default()).context("Expected a github.com origin")
}

fn target(repo: String, number: u64, sha: String, pr: &V) -> Result<Merge> {
    ensure!(
        pr["state"] == "OPEN" && pr["isDraft"] == false,
        "Pull request must be open and ready"
    );
    ensure!(
        pr["headRefOid"] == sha,
        "Pull request head changed. Review the current commit."
    );
    ensure!(
        pr["mergeStateStatus"] == "CLEAN"
            && matches!(pr["reviewDecision"].as_str(), Some("APPROVED" | "")),
        "Wait for required reviews, checks and a clean merge state"
    );
    let base = field(pr, "baseRefName")?.to_owned();
    ensure!(
        base.chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c)),
        "Unsupported target branch"
    );
    Ok(Merge {
        repo,
        number,
        sha,
        base,
    })
}

async fn github(args: &[&str]) -> Result<V> {
    github_with(args, None).await
}

/// Runs `gh` with fixed host settings and, when given, `body` on stdin
/// (for `gh api --input -`).
pub(crate) async fn github_with(args: &[&str], body: Option<&V>) -> Result<V> {
    use tokio::io::AsyncWriteExt;
    let mut child = Command::new("gh")
        .current_dir("/")
        .env("GH_HOST", "github.com")
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .args(args)
        .stdin(if body.is_some() {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        })
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    if let Some(body) = body {
        let mut stdin = child.stdin.take().context("No stdin")?;
        stdin.write_all(body.to_string().as_bytes()).await?;
        drop(stdin);
    }
    let output = timeout(Duration::from_secs(90), child.wait_with_output()).await??;
    ensure!(
        output.status.success(),
        "GitHub request failed. Inspect the PR on GitHub before retrying. {}",
        String::from_utf8_lossy(&output.stderr)
            .chars()
            .take(400)
            .collect::<String>()
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}

pub async fn prepare(dir: &Path, args: &[String]) -> Result<Merge> {
    let (number, sha) = merge_request::parse(args)
        .context("Use gh pr merge NUMBER --match-head-commit SHA --merge")?;
    let repo = origin(dir)?;
    let pr = github(&[
        "pr",
        "view",
        &number.to_string(),
        "--repo",
        &repo,
        "--json",
        "state,isDraft,headRefOid,baseRefName,mergeStateStatus,reviewDecision",
    ])
    .await?;
    target(repo, number, sha, &pr)
}

impl Merge {
    pub fn reason(&self) -> String {
        format!(
            "Merge {repo} PR #{n} into {base} on GitHub at {sha}. This changes the remote branch and may trigger deployment. Approve this commit once.",
            repo = self.repo,
            n = self.number,
            base = self.base,
            sha = self.sha
        )
    }
    pub async fn execute(self, dir: &Path, args: &[String]) -> Result<(String, i32)> {
        ensure!(
            prepare(dir, args).await? == self,
            "Merge target changed after approval"
        );
        let result = github(&[
            "api",
            "--hostname",
            "github.com",
            "--method",
            "PUT",
            &format!("repos/{}/pulls/{}/merge", self.repo, self.number),
            "-f",
            "merge_method=merge",
            "-f",
            &format!("sha={}", self.sha),
        ])
        .await?;
        ensure!(result["merged"] == true, "GitHub did not confirm the merge");
        Ok((
            format!(
                "Merged {} #{} at {}",
                self.repo,
                self.number,
                field(&result, "sha")?
            ),
            0,
        ))
    }
}

#[test]
fn requires_fresh_head_and_green_checks() {
    let good = json!({"state":"OPEN","isDraft":false,"headRefOid":"abc","baseRefName":"main","mergeStateStatus":"CLEAN","reviewDecision":"APPROVED"});
    let check = |v: &V| target("test/project".into(), 9, "abc".into(), v);
    assert!(check(&good).is_ok());
    for (k, v) in [
        ("state", json!("CLOSED")),
        ("isDraft", json!(true)),
        ("headRefOid", json!("def")),
        ("mergeStateStatus", json!("BLOCKED")),
        ("reviewDecision", json!("CHANGES_REQUESTED")),
    ] {
        let mut bad = good.clone();
        bad[k] = v;
        assert!(check(&bad).is_err());
    }
}
