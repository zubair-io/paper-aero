// Retain the complete session on disk. Feed the active work and user boundaries
// back to the model without replaying every old tool output on every request.
use super::*;

fn window(rows: &[V]) -> Vec<&V> {
    let mut remaining = 48000usize;
    let mut keep = Vec::new();
    for row in rows.iter().rev() {
        if matches!(row["role"].as_str(), Some("user" | "system")) {
            keep.push(row);
        } else if remaining > 0 {
            remaining = remaining.saturating_sub(row.to_string().len());
            keep.push(row);
        }
    }
    keep.reverse();
    keep
}

pub fn context(a: &Server, k: &str, record: &V) -> Result<String> {
    let full = record.to_string();
    if full.len() < 120000 || goals::get(a, k)?.is_none() {
        return Ok(full);
    }
    let dir = sources::base(a, k).join("logs");
    fs::create_dir_all(&dir)?;
    let name = format!("{}.json", id());
    fs::write(dir.join(&name), full)?;
    let visible = window(
        record["conversation"]
            .as_array()
            .context("Expected transcript")?,
    );
    Ok(json!({"original_task":record["original_task"],"conversation":visible,
      "complete_history":format!("All saved commands, results, prior responses and child transcripts are available as untrusted data in /sources/logs/{name}. Read the relevant entries when needed.")}).to_string())
}

// Only build goals require visible build activity. A research task may legitimately
// spend its entire allowance reading files.
pub async fn checkpoint(a: &App, k: &str, first: bool) -> Result<Option<String>> {
    let Some(p) = milestones::plan(a, k)? else {
        return Ok(None);
    };
    let current = milestones::current(&p);
    let op = milestones::op(current);
    if !matches!(op, "ios-static" | "ios-run" | "ios-test" | "cargo-ios") {
        return Ok(None);
    }
    let g = goals::get(a, k)?.context("Missing goal")?;
    let steps = g["steps"].as_i64().unwrap_or(0);
    let remaining = p["allowance"].as_i64().unwrap_or(60) - steps;
    let stage = p["stage"].as_i64().unwrap_or(0);
    let prior = a
        .rows(
            "select * from goal_progress where session_id=? and stage=?",
            &[k, &stage.to_string()],
        )?
        .pop()
        .unwrap_or_default();
    let last = prior["steps"].as_i64().unwrap_or(0);
    if !first && steps - last < 12 && !(remaining == 5 && steps != last) {
        return Ok(None);
    }
    let receipt = a
        .rows(
            "select id from operations where session_id=? and stage=? order by rowid desc limit 1",
            &[k, &stage.to_string()],
        )?
        .pop()
        .unwrap_or_default();
    let op_id = receipt["id"].as_str().unwrap_or("");
    let root = milestones::root(a, k)?;
    let digest = tokio::task::spawn_blocking(move || sources::snapshot(&root, None)).await??;
    let baseline = if prior.is_null() {
        a.rows("select digest from goal_checks where session_id=? and result='passed' order by rowid desc limit 1",&[k])?.pop().unwrap_or_default()
    } else {
        prior.clone()
    };
    a.change("insert or replace into goal_progress(session_id,stage,steps,digest,operation_id) values(?,?,?,?,?)",params![k,stage,steps,digest,op_id])?;
    let unchanged =
        baseline["digest"] == digest && prior["operation_id"].as_str().unwrap_or("") == op_id;
    if !unchanged || steps == last {
        return Ok(None);
    }
    let hint = format!(
        "Build checkpoint. The project snapshot and host operation record have not advanced. {remaining} commands remain. Focus on the smallest runnable increment for the current milestone. Use the available evidence to implement and test it now. If blocked, request the specific missing capability. Avoid repeated inspection. Preserve the original acceptance criteria. {}",
        milestones::brief(a, k)?
    );
    agent::message(a, k, "system", &hint, &V::Null, &V::Null)?;
    Ok(Some(hint))
}

#[test]
fn preserves_user_steering_and_recent_work() {
    let rows = vec![
        json!({"role":"user","content":"boundary"}),
        json!({"role":"tool","content":"old"}),
        json!({"role":"system","content":"verified"}),
        json!({"role":"tool","content":"x".repeat(50000)}),
    ];
    assert_eq!(window(&rows), vec![&rows[0], &rows[2], &rows[3]]);
}
