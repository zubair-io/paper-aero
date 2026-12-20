use super::*;
use rusqlite::{OptionalExtension, TransactionBehavior};
use std::collections::HashSet;

// Immutable, ordered manager versions live in manager_versions. Runs that were
// explicitly started with goal.managerVersion are bound in manager_runs, and
// each goal_check of such a run is attributed at insertion in manager_evidence
// with the session model/provider, task, stage title/check and source digest.

fn norm_stages(value: &V) -> Vec<(String, String)> {
    value
        .as_array()
        .map(|list| {
            list.iter()
                .map(|s| {
                    (
                        s["title"].as_str().unwrap_or("").trim().to_owned(),
                        s["check"].as_str().unwrap_or("").trim().to_owned(),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_stages(raw: &str) -> Vec<(String, String)> {
    serde_json::from_str::<V>(raw)
        .map(|v| norm_stages(&v))
        .unwrap_or_default()
}

// The same mount layout and contents must be present at review as at verification.
pub async fn project_digest(a: &App, project: &str) -> Result<String> {
    project_digest_inner(a, project, false).await
}

/// Like project_digest, but the primary root snapshot skips a real top-level
/// `.build` directory (SwiftPM build output) so mid-test builds do not count
/// as input edits. Extra mounts are hashed normally.
pub async fn swift_inputs(a: &App, project: &str) -> Result<String> {
    project_digest_inner(a, project, true).await
}

async fn project_digest_inner(a: &App, project: &str, swift: bool) -> Result<String> {
    use sha2::{Digest, Sha256};
    let p = a.one("projects", project)?;
    let original = field(&p, "root_path")?;
    let root = folders::directory(a, original)?;
    ensure!(root == Path::new(original), "Project moved");
    let mut extras = vec![];
    for row in a.rows(
        "select * from project_folders where project_id=? order by mount",
        &[project],
    )? {
        extras.push((
            folders::granted(a, &row)?,
            json!([row["mount"], row["writable"], row["identity"]]),
        ));
    }
    tokio::task::spawn_blocking(move || -> Result<String> {
        let primary = if swift {
            sources::swift_snapshot(&root)?
        } else {
            sources::snapshot(&root, None)?
        };
        if extras.is_empty() {
            return Ok(primary);
        }
        let mut h = Sha256::new();
        h.update(primary);
        for (path, meta) in extras {
            h.update(meta.to_string());
            h.update(sources::snapshot(&path, None)?);
        }
        Ok(format!("{:x}", h.finalize()))
    })
    .await?
}
pub async fn digest(a: &App, k: &str) -> Result<String> {
    project_digest(a, field(&a.one("sessions", k)?, "project_id")?).await
}
pub fn view(a: &Server, project: &str, digest: &str) -> Result<V> {
    let mut board = saved_checks(a, project, digest)?;
    if let Some(run) = board["runs"].as_array_mut().and_then(|r| r.first_mut()) {
        let sid = field(run, "session_id")?.to_owned();
        if let Some(job)=a.rows("select j.state,j.detail,c.verified_hash from supervisor_config c join supervisor_jobs j using(session_id) where c.session_id=?", &[&sid])?.pop(){
            let pending=job["state"]!="verified" || job["verified_hash"]!=digest;
            run["supervisor"]=job;
            if pending {
                run["current"]=json!(false);
                board["verified"]=json!(false);
                for row in board["evidence"].as_array_mut().context("Missing evidence")? {
                    row["current"]=json!(false);
                }
            }
        }
    }
    Ok(board)
}

pub fn saved_checks(a: &Server, project: &str, digest: &str) -> Result<V> {
    // Clone before locking the database: writers hold the jobs lock while writing.
    let active: HashSet<String> = a.jobs.lock().unwrap().clone();
    let db = a.db.lock().unwrap();
    report(&db, project, digest, &active)
}

pub fn save(a: &Server, project: &str, v: &V) -> Result<()> {
    {
        let mut db = a.db.lock().unwrap();
        save_db(&mut db, project, v)?;
    }
    a.signal("update");
    Ok(())
}

pub fn save_db(db: &mut Connection, project: &str, v: &V) -> Result<()> {
    let expected = v["version"]
        .as_i64()
        .context("Send the current manager version")?;
    ensure!(expected >= 0, "Invalid manager version");
    let objective = v["objective"].as_str().map(str::trim).unwrap_or("");
    ensure!(!objective.is_empty(), "Enter the manager objective");
    ensure!(
        objective.chars().count() <= 8000 && !objective.contains('\0'),
        "Shorten the manager objective"
    );
    let list = v["stages"].as_array().context("Add at least one stage")?;
    ensure!((1..=12).contains(&list.len()), "Use 1 to 12 stages");
    let mut stages = vec![];
    for s in list {
        let title = s["title"].as_str().map(str::trim).unwrap_or("");
        let check = s["check"].as_str().map(str::trim).unwrap_or("");
        ensure!(
            !title.is_empty() && title.len() <= 1200 && !title.contains('\0'),
            "Enter a title for each stage"
        );
        ensure!(
            !check.is_empty() && check.len() <= 4096 && !check.contains('\0'),
            "Enter a sandbox check for each stage"
        );
        stages.push(json!({"title":title,"check":check}));
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure!(
        tx.query_row("select count(*) from projects where id=?", [project], |r| r
            .get::<_, i64>(0))?
            == 1,
        "Project unavailable"
    );
    let current: Option<(i64, String, String)> = tx
        .query_row(
            "select version,objective,stages from manager_versions where project_id=? order by version desc limit 1",
            [project],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let (now_version, now_objective, now_stages) = match current {
        Some((ver, obj, raw)) => (ver, obj, parse_stages(&raw)),
        None => (0, String::new(), vec![]),
    };
    ensure!(
        expected == now_version,
        "The project manager changed. Reload before saving."
    );
    let stages_json = json!(stages);
    if expected == 0 || now_objective != objective || now_stages != norm_stages(&stages_json) {
        tx.execute(
            "insert into manager_versions(project_id,version,objective,stages,created_at) values(?,?,?,?,unixepoch())",
            params![project, expected + 1, objective, stages_json.to_string()],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub struct Binding {
    project: String,
    version: i64,
    objective: String,
    stages: String,
    task: String,
    model: String,
    provider: String,
    coder: String,
    reviewer: String,
}

const LINK_SQL: &str = "insert into manager_runs(session_id,project_id,version,objective,stages,task,model,provider,coder,reviewer,plan_version) values(?,?,?,?,?,?,?,?,?,?,1)";

// Only an explicit goal.managerVersion links a session to the project manager.
pub fn prepare_db(db: &Connection, k: &str, spec: &V, stages: &[V]) -> Result<Option<Binding>> {
    let Some(raw) = spec.get("managerVersion").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    ensure!(spec["review"] == true, "Managed goals require review");
    let expected = raw
        .as_i64()
        .filter(|n| *n > 0)
        .context("Invalid manager version")?;
    let session = query(
        db,
        "select project_id,parent_session_id,task,model,endpoint_id from sessions where id=?",
        &[k],
    )?
    .pop()
    .context("Session unavailable")?;
    ensure!(
        session["parent_session_id"].is_null(),
        "Only top-level sessions can start a managed goal"
    );
    let project = session["project_id"].as_str().unwrap_or("").to_owned();
    let task = session["task"].as_str().unwrap_or("").to_owned();
    let model = session["model"].as_str().unwrap_or("").to_owned();
    let endpoint = session["endpoint_id"].as_str().unwrap_or("");
    let provider = query(db, "select name from endpoints where id=?", &[endpoint])?
        .pop()
        .and_then(|r| r["name"].as_str().map(str::to_owned))
        .context("Provider unavailable")?;
    let current = query(
        db,
        "select version,objective,stages from manager_versions where project_id=? order by version desc limit 1",
        &[&project],
    )?
    .pop()
    .context("Save the project manager before starting a managed goal.")?;
    ensure!(
        current["version"].as_i64() == Some(expected),
        "The project manager version changed. Reload before starting."
    );
    let objective = current["objective"].as_str().unwrap_or("").to_owned();
    let saved = parse_stages(current["stages"].as_str().unwrap_or(""));
    ensure!(!saved.is_empty(), "Save the project manager stages first");
    ensure!(
        spec.get("stages").is_some_and(V::is_array),
        "Send the manager stages for this version"
    );
    let mut given = vec![];
    for s in stages {
        ensure!(
            s["mac"].as_str().unwrap_or("").is_empty(),
            "Managed stages use sandbox checks only"
        );
        ensure!(
            s["manual"] != true && s["followup"] != true,
            "Managed stages require a sandbox check"
        );
        given.push((
            s["title"].as_str().unwrap_or("").trim().to_owned(),
            s["check"].as_str().unwrap_or("").trim().to_owned(),
        ));
    }
    ensure!(
        given == saved,
        "Stages do not match the saved project manager version."
    );
    ensure!(
        !objective.is_empty() && (task == objective || task.starts_with(&format!("{objective}\n"))),
        "Include the manager objective in the session task."
    );
    ensure!(
        !model.is_empty() && !provider.is_empty(),
        "Select a model before starting"
    );
    let stages_json = serde_json::to_string(
        &saved
            .iter()
            .map(|(t, c)| json!({"title":t,"check":c}))
            .collect::<Vec<_>>(),
    )?;
    let role = |key: &str| -> Result<String> {
        let choice = spec[key].as_str().unwrap_or("");
        ensure!(
            choice.is_empty() || team::choices(db, &project)?.iter().any(|id| id == choice),
            "Choose a model enabled for this project"
        );
        Ok(choice.to_string())
    };
    let coder = role("coder")?;
    let reviewer = role("reviewer")?;
    ensure!(
        coder.is_empty() || coder != reviewer,
        "Choose a different model for independent review"
    );
    Ok(Some(Binding {
        coder,
        reviewer,
        project,
        version: expected,
        objective,
        stages: stages_json,
        task,
        model,
        provider,
    }))
}

pub fn link_db(db: &Connection, k: &str, b: &Binding) -> Result<()> {
    db.execute(
        LINK_SQL,
        params![
            k,
            b.project,
            b.version,
            b.objective,
            b.stages,
            b.task,
            b.model,
            b.provider,
            b.coder,
            b.reviewer
        ],
    )?;
    Ok(())
}

const RUNS_SQL: &str = "select r.session_id,r.coder,r.reviewer,r.version,r.objective,r.stages,r.model,r.provider,r.plan_version,r.created_at,
 s.project_id as session_project,s.parent_session_id,s.task as session_task,s.status as session_status,s.model as session_model,
 g.result as goal_result,p.version as plan_version_now,p.stages as plan_stages
 from manager_runs r left join sessions s on s.id=r.session_id left join goals g on g.session_id=r.session_id
 left join goal_plans p on p.session_id=r.session_id
 where r.project_id=? order by r.rowid desc";

// Descendants share the project run's command allowance, including nested agents.
pub fn owner(a: &Server, k: &str) -> Result<Option<String>> {
    let rows=a.rows("with recursive ancestors(id) as (select parent_session_id from sessions where id=? union all select s.parent_session_id from sessions s join ancestors t on s.id=t.id) select session_id from manager_runs where session_id in ancestors",&[k])?;
    Ok(rows
        .first()
        .and_then(|row| row["session_id"].as_str())
        .map(str::to_owned))
}
pub fn linked(a: &Server, k: &str) -> Result<bool> {
    Ok(!a
        .rows("select 1 from manager_runs where session_id=?", &[k])?
        .is_empty())
}

pub async fn review_input(a: &App, parent: &str, choice: &str) -> Result<Option<String>> {
    let Some(run) = a
        .rows(
            "select coder,reviewer from manager_runs where session_id=?",
            &[parent],
        )?
        .pop()
    else {
        return Ok(None);
    };
    if run["reviewer"] != choice {
        return Ok(None);
    }
    if let Some(coder) = run["coder"].as_str().filter(|v| !v.is_empty()) {
        let last=a.rows("select status from sessions where parent_session_id=? and endpoint_id||'/'||model=? order by rowid desc limit 1",&[parent,coder])?;
        ensure!(
            last.first().is_some_and(|r| r["status"] == "completed"),
            "Wait for the assigned coder to finish before starting review."
        );
    }
    let source = digest(a, parent).await?;
    if let Some(review) = latest_review(&a.db.lock().unwrap(), parent)? {
        ensure!(
            review.verdict != "pending",
            "Wait for the current review to finish."
        );
        ensure!(
            review.verdict != "blocked"
                || review.digest != source
                || run["coder"].as_str().unwrap_or("").is_empty(),
            "Review blocked this source. Resolve the findings before requesting another review."
        );
    }
    Ok(Some(source))
}

// Completion of a child records execution. Only its own final answer can clear review.
fn verdict(text: &str) -> &'static str {
    let mut lines = text.trim().lines().map(str::trim);
    let first = lines.next().unwrap_or_default();
    if first.eq_ignore_ascii_case("BLOCK")
        || first.to_ascii_uppercase().starts_with("BLOCK:")
        || lines.any(|l| {
            l.eq_ignore_ascii_case("BLOCK") || l.to_ascii_uppercase().starts_with("BLOCK:")
        })
    {
        "blocked"
    } else if first.eq_ignore_ascii_case("PASS") {
        "passed"
    } else {
        "inconclusive"
    }
}

struct Review {
    id: String,
    verdict: &'static str,
    digest: String,
}

fn latest_review(db: &Connection, k: &str) -> Result<Option<Review>> {
    let review = db.query_row(
        "select s.id,s.status,i.digest,(select content from messages where session_id=s.id and role='assistant' order by rowid desc limit 1)
         from sessions s join manager_review_inputs i on i.child_id=s.id
         where s.parent_session_id=? order by s.rowid desc limit 1",[k],
        |r| Ok((r.get(0)?, r.get::<_, String>(1)?, r.get(2)?, r.get::<_, Option<String>>(3)?)),
    ).optional()?;
    Ok(review.map(|(id, status, digest, text)| {
        let result = match status.as_str() {
            "completed" => verdict(text.as_deref().unwrap_or_default()),
            "running" | "waiting_approval" => "pending",
            _ => "inconclusive",
        };
        Review {
            id,
            verdict: result,
            digest,
        }
    }))
}

// A role assignment requires a real completed child. A new implementation
// invalidates an earlier review, even when the manager says it finished.
pub fn missing_role(db: &Connection, k: &str, digest: &str) -> Result<Option<String>> {
    let Some(run) = query(
        db,
        "select coder,reviewer from manager_runs where session_id=?",
        &[k],
    )?
    .pop() else {
        return Ok(None);
    };
    let mut last = 0;
    for role in ["coder", "reviewer"] {
        let choice = run[role].as_str().unwrap_or("");
        if choice.is_empty() {
            continue;
        }
        let latest:Option<(i64,String,Option<String>)>=db.query_row(
            "select s.rowid,s.status,i.digest from sessions s left join manager_review_inputs i on i.child_id=s.id
             where s.parent_session_id=? and s.endpoint_id||'/'||s.model=? order by s.rowid desc limit 1",
            params![k,choice],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        match latest {
            Some((row, status, input))
                if status == "completed"
                    && row > last
                    && (role != "reviewer" || input.as_deref() == Some(digest)) =>
            {
                if role == "reviewer" {
                    match latest_review(db, k)? {
                        Some(Review { verdict: "passed", .. }) => (),
                        Some(Review { id, verdict: "blocked", .. }) => return Ok(Some(format!("Review blocked by {id}. Read the findings with subagent status {id}. Resolve the blockers and request fresh independent review."))),
                        _ => return Ok(Some("Review inconclusive. Request a fresh independent review with PASS or BLOCK alone on the first line.".into()))
                    }
                }
                last = row
            }
            _ => {
                return Ok(Some(format!(
                    "Missing completed {role} assignment. Use subagent spawn --model {choice} with a focused task, then wait. Review after the latest implementation."
                )));
            }
        }
    }
    Ok(None)
}

// Only the newest run of the current version can certify it. Never combine
// successes across runs or fall back to a previous pass after a failed retry.
fn report(db: &Connection, project: &str, digest: &str, active: &HashSet<String>) -> Result<V> {
    let latest=query(db,"select version,objective,stages from manager_versions where project_id=? order by version desc limit 1",&[project])?.pop().unwrap_or(json!({"version":0,"objective":"","stages":"[]"}));
    let stages: V = serde_json::from_str(field(&latest, "stages")?)?;
    let list = stages.as_array().context("Invalid project criteria")?;
    let runs = query(db, RUNS_SQL, &[project])?;
    let mut evidence=query(db,"select c.id,c.session_id,r.version,c.version as plan_version,c.stage,c.digest,c.result,c.evidence,c.created_at,
        e.title,e.check_cmd as 'check',e.model,e.provider,e.task,e.objective,
        e.plan_version as recorded_plan,e.version as recorded_version
        from goal_checks c join manager_runs r on r.session_id=c.session_id
        left join manager_evidence e on e.goal_check_id=c.id
        where r.project_id=? order by c.rowid desc",&[project])?;
    let mut verified = false;
    let mut runs_out = vec![];
    let mut current = HashSet::new();
    for (index, run) in runs.iter().enumerate() {
        let sid = field(run, "session_id")?;
        let recheck=query(db,"select round,verified_digest,evidence from review_cycles where session_id=? order by round desc limit 1",&[sid])?.pop();
        let mut valid = index == 0
            && recheck
                .as_ref()
                .is_none_or(|r| r["verified_digest"] == digest)
            && missing_role(db, sid, digest)?.is_none()
            && !digest.is_empty()
            && !list.is_empty()
            && run["version"] == latest["version"]
            && run["objective"] == latest["objective"]
            && run["stages"] == latest["stages"]
            && run["session_project"] == project
            && run["parent_session_id"].is_null()
            && !active.contains(sid)
            && matches!(run["session_status"].as_str(), Some("completed" | "review"))
            && matches!(run["goal_result"].as_str(), Some("completed" | "review"))
            && run["plan_version"] == run["plan_version_now"];
        let visual=query(db,"select path,expected,summary,passed,digest,length(phone)>0 and length(desktop)>0 as available from manager_visual where session_id=?",&[sid])?.pop();
        if let Some(v) = &visual {
            valid &= v["passed"] == 1 && v["digest"] == digest && v["available"] == 1;
        }
        if valid {
            let plan: V = serde_json::from_str(field(run, "plan_stages")?)?;
            valid = norm_stages(&plan) == norm_stages(&stages)
                && plan.as_array().is_some_and(|rows| {
                    rows.iter().all(|s| {
                        s["manual"] != true && s["followup"] != true && milestones::op(s).is_empty()
                    })
                });
            let mut checks = evidence.iter().filter(|c| c["session_id"] == sid);
            // Final verification re-runs every prior command in sequence.
            let mut ids = vec![];
            for (i, stage) in list.iter().enumerate().rev() {
                let Some(c) = checks.next() else {
                    valid = false;
                    break;
                };
                valid &= c["stage"] == i
                    && c["title"] == stage["title"]
                    && c["check"] == stage["check"]
                    && c["digest"] == digest
                    && c["result"] == "passed"
                    && c["plan_version"] == run["plan_version"]
                    && c["recorded_plan"] == c["plan_version"]
                    && c["recorded_version"] == latest["version"]
                    && c["objective"] == latest["objective"]
                    && c["task"] == run["session_task"]
                    && field(c, "model").is_ok()
                    && field(c, "provider").is_ok();
                ids.push(field(c, "id")?.to_owned());
            }
            if valid {
                current.extend(ids);
                verified = true;
            }
        }
        let review =
            latest_review(db, sid)?.map(|r| json!({"id":r.id,"verdict":r.verdict,"matches_source":!digest.is_empty() && r.digest == digest}));
        let repair: Option<String> = db
            .query_row(
                "select phase from manager_repairs where session_id=?",
                [sid],
                |r| r.get(0),
            )
            .optional()?;
        runs_out.push(json!({"recheck":recheck,"visual":visual,"repair":repair,"review":review,"session_id":sid,"version":run["version"],"current":valid,"coder":run["coder"],"reviewer":run["reviewer"]}));
    }
    for c in &mut evidence {
        c["current"] = json!(current.contains(field(c, "id")?));
    }
    Ok(
        json!({"version":latest["version"],"objective":latest["objective"],"stages":stages,"digest":digest,"verified":verified,"runs":runs_out,"evidence":evidence}),
    )
}

#[cfg(test)]
#[path = "manager_tests.rs"]
mod tests;

// Only the original manager run may consume its one repair. The claim is durable
// before dispatch so a restart, resume or second block cannot silently spend again.
pub async fn repair_if_blocked(a: &App, k: &str, source: &str) -> Result<Option<String>> {
    let Some(run)=a.rows("select r.project_id,r.coder,r.reviewer,r.objective,r.stages, m.blocked_review
        from manager_repairs m join manager_runs r on r.session_id=m.session_id where m.session_id=?", &[k])?.pop() else {
        return Ok(None);
    };
    let Some(Review {
        id,
        verdict: "blocked",
        digest: reviewed,
    }) = latest_review(&a.db.lock().unwrap(), k)?
    else {
        return Ok(None);
    };
    ensure!(
        !source.is_empty() && reviewed == source,
        "Source changed after the blocked review. Inspect the changes before continuing."
    );
    ensure!(
        run["blocked_review"].is_null(),
        "The single repair allowance was used. Inspect the review findings."
    );
    let project = field(&run, "project_id")?;
    let coder = field(&run, "coder")?;
    let reviewer = field(&run, "reviewer")?;
    let granted = team::choices(&a.db.lock().unwrap(), project)?;
    ensure!(
        [coder, reviewer]
            .iter()
            .all(|role| granted.iter().any(|v| v == role)),
        "The original team is no longer enabled."
    );
    let evidence=a.rows("select content from messages where session_id=? and role='assistant' order by rowid desc limit 1",&[&id])?.pop().context("Review unavailable")?;
    let (fix, inspect) = repair::briefs(
        field(&run, "objective")?,
        field(&run, "stages")?,
        field(&evidence, "content")?,
    );
    ensure!(a.change("update manager_repairs set blocked_review=?1,phase='coding'
        where session_id=?2 and blocked_review is null and exists (
        select 1 from manager_runs r join goal_plans p on p.session_id=r.session_id
        join goals g on g.session_id=r.session_id where r.session_id=?2 and p.version=1
        and r.version=(select max(version) from manager_versions where project_id=r.project_id)
        and r.session_id=(select session_id from manager_runs where project_id=r.project_id order by rowid desc limit 1)
        and g.steps+4<=p.allowance
        and (select id from sessions where parent_session_id=?2 and endpoint_id||'/'||model=r.coder order by rowid desc limit 1)
          in (select id from sessions where status='completed' and rowid<(select rowid from sessions where id=?1)))",
        params![id,k])?==1,"Check the current goal version, assignments and remaining command budget.");
    for (model, task, notice) in [
        (
            coder,
            fix,
            "Review blocked. Assigning one focused repair to the original coder.",
        ),
        (
            reviewer,
            inspect,
            "Source changed. Requesting a fresh independent review.",
        ),
    ] {
        ensure!(agent::active(a, k), "Session stopped");
        if model == reviewer {
            ensure!(
                digest(a, k).await? != source,
                "The coder made no source change. Inspect the blocked review."
            );
            a.change(
                "update manager_repairs set phase='reviewing' where session_id=?",
                [k],
            )?;
        }
        ensure!(
            a.rows(
                "select 1 from messages where session_id=? and role='queued'",
                &[k]
            )?
            .is_empty(),
            "New steering received. Review the updated request."
        );
        goals::charge(a, k)?;
        agent::message(a, k, "system", notice, &V::Null, &V::Null)?;
        let result = bridge::child(
            a,
            k,
            project,
            &[
                "spawn".into(),
                "--model".into(),
                model.into(),
                "--task".into(),
                task,
            ],
        )
        .await?;
        let children: V =
            serde_json::from_str(result[0].as_str().context("Missing worker response")?)?;
        ensure!(
            children[0]["status"] == "completed",
            "Worker did not finish. Inspect its session."
        );
    }
    let updated = digest(a, k).await?;
    ensure!(
        !updated.is_empty() && updated != source,
        "Repair did not persist."
    );
    if let Some(reason) = missing_role(&a.db.lock().unwrap(), k, &updated)? {
        bail!("{reason}");
    }
    a.change(
        "update manager_repairs set phase='reviewed' where session_id=?",
        [k],
    )?;
    agent::message(
        a,
        k,
        "system",
        "Fresh review passed. Running the saved checks before human review.",
        &V::Null,
        &V::Null,
    )?;
    Ok(Some(updated))
}

// Take over at the next idle turn, before the model can dispatch another
// worker, reinterpret the review or tell the operator the work is complete.
pub fn repair_due(a: &App, k: &str) -> Result<bool> {
    let db = a.db.lock().unwrap();
    let ready:bool=db.query_row("select exists(select 1 from manager_repairs m join goal_plans p on m.session_id=p.session_id
        where m.session_id=?1 and m.phase='enabled' and p.version=1
        and not exists(select 1 from sessions where parent_session_id=?1 and status in ('running','waiting_approval')))",[k],|r|r.get(0))?;
    Ok(ready && latest_review(&db, k)?.is_some_and(|r| r.verdict == "blocked"))
}
