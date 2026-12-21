//! Git refs that back the lines on a goal's map.
//!
//! A child session (worker, reviewer, repair) shares its parent's working
//! tree. To make each map line a real Git object without moving HEAD, the
//! index or any branch, Paper Aero records snapshot commits under its own
//! namespace, the same way the top-level checkpoint does:
//!
//! - `refs/paperaero/line/<goal>/<line>`: the tree when the line forked.
//! - `refs/paperaero/end/<goal>/<line>`: the tree when a line finished well,
//!   with the fork as its first parent, so `line..end` is that line's work.
//! - `refs/paperaero/dead/<goal>/<line>`: the same, for a line that failed or
//!   was stopped, so a dead end keeps what it tried.
//!
//! - `refs/paperaero/goal/<goal>`: each finished line merged in, in order,
//!   as real merge commits. A conflict leaves it where it was and is recorded
//!   in `line_merges`.
//!
//! Line refs are only ever created, never moved or deleted (the goal ref
//! only moves forward by merges), and a failure here
//! never stops a session: the map just shows the line as not backed by Git.
use super::*;

/// The goal a session belongs to: its top-level ancestor.
fn goal_of(a: &App, k: &str) -> Option<String> {
    a.rows(
        "with recursive up(id,parent) as (select id,parent_session_id from sessions where id=? union all select s.id,s.parent_session_id from sessions s join up on s.id=up.parent) select id from up where parent is null",
        &[k],
    )
    .ok()?
    .pop()?["id"]
        .as_str()
        .map(str::to_owned)
}

fn usable(root: &Path) -> bool {
    root.join(".git").is_dir()
}

/// Records where a child line forked. Top-level sessions keep their
/// `pre-<session>` checkpoint and get nothing here.
pub fn fork(a: &App, k: &str, root: &Path) {
    let Some(goal) = goal_of(a, k).filter(|g| g != k) else {
        return;
    };
    if !usable(root) {
        return;
    }
    let reference = format!("refs/paperaero/line/{goal}/{k}");
    let message = format!("Paper Aero line {k} forks from goal {goal}");
    if let Err(err) =
        tokio::task::block_in_place(|| changes::line_snapshot(root, &reference, None, &message))
    {
        eprintln!("Line ref for {k} not recorded: {err}");
    }
}

/// Records where a child line ended: under `end/` when it completed,
/// `dead/` when it failed or was stopped.
pub fn finish(a: &App, k: &str, root: &Path) {
    let Some(goal) = goal_of(a, k).filter(|g| g != k) else {
        return;
    };
    if !usable(root) {
        return;
    }
    let Ok(s) = a.one("sessions", k) else { return };
    let kind = match s["status"].as_str().unwrap_or("") {
        "completed" | "acknowledged" | "review" => "end",
        "failed" | "killed" | "blocked" => "dead",
        _ => return,
    };
    let fork = format!("refs/paperaero/line/{goal}/{k}");
    let reference = format!("refs/paperaero/{kind}/{goal}/{k}");
    let message = format!(
        "Paper Aero line {k} {}",
        if kind == "end" { "ends" } else { "dead end" }
    );
    if let Err(err) = tokio::task::block_in_place(|| {
        changes::line_snapshot(root, &reference, Some(&fork), &message)
    }) {
        eprintln!("Line ref for {k} not recorded: {err}");
        return;
    }
    if kind == "end" {
        merge(a, &goal, k, root, &fork, &reference);
    }
}

/// Merges a finished line into `refs/paperaero/goal/<goal>` as a real Git
/// merge and records the result, or the paths that conflicted.
fn merge(a: &App, goal: &str, k: &str, root: &Path, fork: &str, end: &str) {
    let target = format!("refs/paperaero/goal/{goal}");
    let message = format!("Paper Aero: merge line {k} into goal {goal}");
    let start = format!("{fork}^");
    let outcome =
        tokio::task::block_in_place(|| changes::merge_line(root, &target, end, &start, &message));
    let (commit, conflicts) = match outcome {
        Ok(Ok(c)) => (Some(c), None),
        Ok(Err(paths)) => (None, Some(json!(paths).to_string())),
        Err(err) => {
            eprintln!("Line {k} not merged: {err}");
            return;
        }
    };
    let _ = a.change(
        "insert or replace into line_merges(line_id,goal_id,git_ref,commit_id,conflicts) values(?,?,?,?,?)",
        params![k, goal, target, commit, conflicts],
    );
}
