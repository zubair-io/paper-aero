//! Git refs that back the lines on a goal's map.
//!
//! Each child session (worker, reviewer, repair) writes in its own private
//! checkout under `.git/paperaero/lines/<line>`, forked from its parent's
//! files, so a line's refs only ever hold what that line did: nothing another
//! writer (or you) does in the parent's files can join them. Paper Aero
//! records snapshot commits under its own namespace without moving HEAD, the
//! index or any branch:
//!
//! - `refs/paperaero/line/<goal>/<line>`: the parent's tree when the line
//!   forked, which is also what its private checkout starts from.
//! - `refs/paperaero/end/<goal>/<line>`: the tree when a line finished well,
//!   with the fork as its first parent, so `line..end` is that line's work.
//! - `refs/paperaero/dead/<goal>/<line>`: the same, for a line that failed or
//!   was stopped, so a dead end keeps what it tried.
//!
//! - `refs/paperaero/goal/<goal>`: each finished line merged in, in order,
//!   as real merge commits. A conflict leaves it where it was and is recorded
//!   in `line_merges`.
//!
//! When a line ends well, its changes (`line..end`) are applied to its
//! parent's files, all or nothing; if they overlap edits made there since the
//! fork, nothing is written and the parent is told.
//!
//! Line refs are only ever created, never moved or deleted (the goal ref
//! only moves forward by merges). Outside a Git repository a child shares the
//! project folder, as before. Inside one, a line that can't get its own
//! checkout doesn't start, so no line silently shares files again.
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

fn is_child(a: &App, k: &str) -> bool {
    a.one("sessions", k)
        .is_ok_and(|s| !s["parent_session_id"].is_null())
}

fn private(root: &Path, k: &str) -> PathBuf {
    root.join(".git/paperaero/lines").join(k)
}

/// Where session `k` writes: its private checkout when it has one, the
/// project folder otherwise (top-level sessions, folders outside Git, and
/// repositories with no commit yet).
pub fn workdir(a: &App, k: &str, root: &Path) -> PathBuf {
    let dir = private(root, k);
    if is_child(a, k) && dir.join(".git").is_dir() {
        dir
    } else {
        root.to_path_buf()
    }
}

/// Records where a child line forked, from its parent's files, and gives it
/// its own checkout of exactly that. Returns the folder the line works in.
/// Top-level sessions keep their `pre-<session>` checkpoint and work in the
/// project folder.
pub fn fork(a: &App, k: &str, root: &Path) -> Result<PathBuf> {
    if !is_child(a, k) || !usable(root) {
        return Ok(root.to_path_buf());
    }
    let parent = field(&a.one("sessions", k)?, "parent_session_id")?.to_owned();
    let from = workdir(a, &parent, root);
    let goal = goal_of(a, k).context("Goal unavailable")?;
    let reference = format!("refs/paperaero/line/{goal}/{k}");
    let message = format!("Paper Aero line {k} forks from {parent}");
    let dir = private(root, k);
    let forked = tokio::task::block_in_place(|| -> Result<bool> {
        changes::line_snapshot(&from, &reference, None, &message)?;
        if !changes::has_ref(&from, &reference)? {
            // No commit yet: there is nothing to fork from.
            return Ok(false);
        }
        if from != root {
            changes::fetch_ref(root, &from, &reference)?;
        }
        changes::private_copy(root, &dir, &reference)?;
        Ok(true)
    })
    .with_context(|| format!("Couldn't give line {k} its own checkout"))?;
    Ok(if forked { dir } else { root.to_path_buf() })
}

/// Records where a child line ended: under `end/` when it completed,
/// `dead/` when it failed or was stopped.
pub fn finish(a: &App, k: &str, root: &Path) {
    let Some(goal) = goal_of(a, k).filter(|g| g != k) else {
        return;
    };
    let dir = workdir(a, k, root);
    if dir == root {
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
        changes::line_snapshot(&dir, &reference, Some(&fork), &message)?;
        changes::fetch_ref(root, &dir, &reference)
    }) {
        eprintln!("Line ref for {k} not recorded: {err}");
        return;
    }
    if kind == "end" {
        merge(a, &goal, k, root, &fork, &reference);
        hand_back(a, k, root, &fork, &reference);
    }
}

/// Applies a finished line's changes to its parent's files, or tells the
/// parent why they were left out.
fn hand_back(a: &App, k: &str, root: &Path, fork: &str, end: &str) {
    let Ok(parent) = a
        .one("sessions", k)
        .and_then(|s| Ok(field(&s, "parent_session_id")?.to_owned()))
    else {
        return;
    };
    let into = workdir(a, &parent, root);
    let outcome = tokio::task::block_in_place(|| changes::apply_line(&into, root, fork, end));
    let applied = match &outcome {
        Ok(()) => None,
        Err(err) => Some(format!("{err:#}")),
    };
    let _ = a.change(
        "update line_merges set applied=?,apply_error=? where line_id=?",
        params![applied.is_none(), applied, k],
    );
    if let Some(err) = applied {
        let _ = agent::message(
            a,
            &parent,
            "system",
            &format!(
                "Line {k} finished, but its changes were not applied to your files: {err}. They are kept at {end}."
            ),
            &V::Null,
            &V::Null,
        );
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
