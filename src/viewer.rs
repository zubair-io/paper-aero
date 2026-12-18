use super::*;
use anyhow::{Context, Result, ensure};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

const TABLE: &str = "CREATE TABLE IF NOT EXISTS viewer_checks(session_id TEXT PRIMARY KEY,digest TEXT NOT NULL,passed INTEGER NOT NULL,summary TEXT NOT NULL)";

fn within(root: &Path, path: &Path) -> Result<PathBuf> {
    let canon = path
        .canonicalize()
        .with_context(|| format!("Cannot resolve {}", path.display()))?;
    ensure!(
        canon.starts_with(root),
        "Path escapes the canonical project root"
    );
    Ok(canon)
}

fn child(a: &App, k: &str, rel: &str, label: &str) -> Result<PathBuf> {
    let root = milestones::root(a, k)?.canonicalize()?;
    let p = Path::new(rel);
    ensure!(
        !rel.is_empty() && !p.is_absolute(),
        "{label} path must be relative"
    );
    let canon = within(&root, &root.join(p))?;
    ensure!(canon.is_file(), "{label} is not a regular file");
    Ok(canon)
}

pub async fn verify(a: &App, k: &str, v: &V) -> Result<V> {
    ensure!(
        v["confirm"] == true,
        "Confirm is required to run the viewer"
    );
    let session = a.one("sessions", k)?;
    ensure!(
        session["status"] == "review",
        "Session is not awaiting review"
    );
    run(a, k, v).await
}

/// Automatic verification using an unused, unexpired viewer grant for the
/// session. Returns None when the session has never had a grant.
pub async fn automatic(a: &App, k: &str) -> Result<Option<V>> {
    a.change(
        "CREATE TABLE IF NOT EXISTS viewer_grant(audit_id TEXT PRIMARY KEY,config TEXT NOT NULL,expires INTEGER NOT NULL,used INTEGER NOT NULL DEFAULT 0)",
        [],
    )?;
    let ever_granted: Option<V> = a
        .rows(
            "select 1 from viewer_grant where audit_id in (select id from bridge_audit_logs where session_id=?) limit 1",
            &[k],
        )?
        .pop();
    if ever_granted.is_none() {
        return Ok(None);
    }

    let latest_test =
        bridge::swift_test_evidence(a, k)?.context("No swift test evidence for this session")?;
    let test_id = latest_test["id"]
        .as_str()
        .context("Swift test evidence has no audit id")?
        .to_string();
    let grant = a
        .rows(
            "select g.audit_id,g.config from viewer_grant g join bridge_audit_logs b on b.id=g.audit_id where b.session_id=? and g.used=0 and g.expires>=unixepoch() order by b.rowid desc limit 1",
            &[k],
        )?
        .pop();
    let Some(row) = grant else {
        return Ok(Some(
            json!({"passed":false,"summary":"Choose Test and verify viewer on a fresh Swift test approval."}),
        ));
    };
    if row["audit_id"].as_str() != Some(test_id.as_str()) {
        return Ok(Some(
            json!({"passed":false,"summary":"Choose Test and verify viewer on a fresh Swift test approval."}),
        ));
    }
    let n = a.change(
        "update viewer_grant set used=1 where audit_id=? and used=0 and expires>=unixepoch()",
        params![row["audit_id"].as_str().unwrap()],
    )?;
    ensure!(n == 1, "Viewer grant was already consumed");
    let config: V = serde_json::from_str(row["config"].as_str().unwrap())
        .context("Viewer grant config is not valid JSON")?;
    match run(a, k, &config).await {
        Ok(result) => Ok(Some(result)),
        Err(e) => Ok(Some(
            json!({"passed":false,"summary":format!("Viewer verification failed: {e}")}),
        )),
    }
}

async fn run(a: &App, k: &str, v: &V) -> Result<V> {
    ensure!(
        manager::linked(a, k)?,
        "No linked manager run for this session"
    );
    let digest = manager::digest(a, k).await?;
    let evidence =
        bridge::swift_test_evidence(a, k)?.context("No swift test evidence for this session")?;
    ensure!(
        evidence["exit_code"] == 0,
        "Latest swift test did not exit 0"
    );
    ensure!(
        evidence["human_decision"] == "APPROVED",
        "Latest swift test was not approved"
    );
    ensure!(
        evidence["digest"] == digest,
        "Approved swift test evidence is stale for the current project digest"
    );

    a.change(TABLE, params![])?;
    let exe_rel = v["executable"].as_str().context("Missing executable")?;
    let sample_rel = v["sample"].as_str().context("Missing sample")?;
    let reference_rel = v["reference"].as_str().context("Missing reference")?;

    let root = milestones::root(a, k)?.canonicalize()?;
    let exe = child(a, k, exe_rel, "Executable")?;
    let build = root.join(".build");
    ensure!(!build.symlink_metadata()?.is_symlink(), "Reject symlink");
    let build = within(&root, &build)?;
    ensure!(exe.starts_with(&build), "Executable escapes .build");
    for p in [&exe_rel, &sample_rel, &reference_rel] {
        ensure!(
            Path::new(p)
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_))),
            "Paths must not contain traversal"
        );
    }
    ensure!(
        exe_rel.starts_with(".build/"),
        "Executable must live under .build"
    );
    let sample = child(a, k, sample_rel, "Sample")?;
    let reference = child(a, k, reference_rel, "Reference")?;

    let png = a.dir.join(format!("{}.png", id()));
    let pending = format!("Viewer check pending {}", id());
    a.change(
        "insert or replace into viewer_checks(session_id,digest,passed,summary) values(?,?,0,?)",
        params![k, digest, pending],
    )?;

    let home = tempfile::tempdir().context("Cannot create temporary HOME for the viewer")?;
    let viewer = std::env::current_exe()?
        .parent()
        .context("Current executable has no directory")?
        .join("paper-viewer");
    ensure!(
        viewer.is_file(),
        "paper-viewer is unavailable next to the running binary"
    );
    let run = async {
        tokio::process::Command::new(&viewer)
            .arg(&exe)
            .arg(&sample)
            .arg(&reference)
            .arg(&png)
            .current_dir(&root)
            .env_clear()
            .env("HOME", home.path())
            .env("PATH", "/usr/bin:/bin")
            .kill_on_drop(true)
            .output()
            .await
            .context("Failed to launch paper-viewer")
    };
    let out = timeout(Duration::from_secs(16), run)
        .await
        .ok()
        .and_then(Result::ok);
    let passed = match out.as_ref() {
        Some(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            out.status.success()
                && stdout.starts_with("viewer_probe_ok")
                && fs::metadata(&png).map(|m| m.len() > 0).unwrap_or(false)
                && manager::digest(a, k).await? == digest
        }
        _ => false,
    };
    let summary = match out {
        Some(out) if passed => format!(
            "Viewer probe passed for {digest}. {}. Evidence saved to {}",
            String::from_utf8_lossy(&out.stdout).trim(),
            png.display()
        ),
        Some(out) => format!(
            "Viewer probe failed for {digest}; exit status {}; no passing evidence was saved",
            out.status
        ),
        None => format!(
            "Viewer probe failed for {digest}; timed out or failed to launch; no passing evidence was saved"
        ),
    };
    let n = a.change(
        "update viewer_checks set passed=?,summary=? where session_id=? and summary=?",
        params![passed as i64, summary, k, pending],
    )?;
    ensure!(n == 1, "Viewer check row was already finalized");
    agent::message(a, k, "system", &summary, &V::Null, &V::Null)?;
    Ok(json!({ "passed": passed, "summary": summary }))
}

pub fn require_pass(a: &App, k: &str, hash: &str) -> Result<()> {
    a.change(TABLE, params![])?;
    let row = a
        .rows("select passed,digest from viewer_checks where session_id=? order by rowid desc limit 1", &[k])?
        .pop();
    let Some(row) = row else { return Ok(()) };
    ensure!(row["passed"] == 1, "Latest viewer check did not pass");
    ensure!(
        row["digest"] == hash,
        "Latest viewer check predates the current project digest"
    );
    Ok(())
}
