//! The main conversation: one project-wide thread with Paper Aero.
//!
//! It never runs work itself, so it is always free to talk. What you say is
//! kept as a note in `home_messages`. Everything else in it is read from
//! rows that already exist: each goal (a top-level session) posts one-line
//! reports from its map (see `graph.rs`) when something changes, such as a
//! line merging, a check passing, a command that needs you, or the goal
//! being ready to land.
use super::*;
use std::collections::HashMap;

pub const NOTE_LIMIT: usize = 128 * 1024;

pub fn say(a: &Server, project: &str, text: &str) -> Result<V> {
    let text = text.trim();
    ensure!(!text.is_empty(), "Say something first");
    ensure!(text.len() <= NOTE_LIMIT, "Message exceeds 128 KiB");
    ensure!(
        !a.rows("select id from projects where id=?", &[project])?
            .is_empty(),
        "Project unavailable"
    );
    let id = super::id();
    a.change(
        "insert into home_messages(id,project_id,content,created_at) values(?,?,?,unixepoch())",
        params![id, project, text],
    )?;
    Ok(json!(id))
}

fn text(v: &V, k: &str) -> String {
    v[k].as_str().unwrap_or("").to_owned()
}

/// One line for the main conversation, or nothing if this station is too
/// small to report.
fn report(goal: &str, title: &str, x: &V, names: &HashMap<String, String>) -> Option<V> {
    let line = text(x, "line");
    let on_trunk = line == goal;
    let who = names.get(&line).cloned().unwrap_or_default();
    let (kind, words) = match x["kind"].as_str()? {
        "start" => ("start", "Opened".to_owned()),
        "merge" => ("merge", text(x, "title")),
        "dead" => ("dead", text(x, "title")),
        "check" if on_trunk => match x["result"].as_str()? {
            "passed" => ("pass", format!("Proof: {} passed", text(x, "title"))),
            _ => ("fail", format!("Proof: {} failed", text(x, "title"))),
        },
        "approval" if x["result"] == "pending" => (
            "needs",
            format!(
                "Needs you: approve `{}`{}",
                text(x, "title"),
                if on_trunk {
                    String::new()
                } else {
                    format!(" on {who}")
                }
            ),
        ),
        "review" => ("ready", "Ready for your review".to_owned()),
        "accept" => ("landed", "Accepted".to_owned()),
        "fail" => ("fail", "Failed".to_owned()),
        "stop" if on_trunk => ("stop", "Stopped".to_owned()),
        "repair" => ("repair", text(x, "title")),
        "conflict" => ("needs", format!("Needs you: {}", text(x, "title"))),
        "land" => ("landed", text(x, "title")),
        _ => return None,
    };
    Some(
        json!({"goal": goal, "goalTitle": title, "line": line, "t": x["t"], "kind": kind,
        "text": words, "id": x["id"]}),
    )
}

pub fn feed(a: &Server, project: &str) -> Result<V> {
    ensure!(
        !a.rows("select id from projects where id=?", &[project])?
            .is_empty(),
        "Project unavailable"
    );
    let notes = a.rows(
        "select id,content,created_at as t from home_messages where project_id=? order by created_at desc, rowid desc limit 200",
        &[project],
    )?;
    let db = a.db.lock().unwrap();
    let tops = query(
        &db,
        "select id from sessions where project_id=? and parent_session_id is null order by created_at desc, rowid desc limit 30",
        &[project],
    )?;
    // The map needs Git refs only for its side panel; reports do not.
    let none = |_: &str| None;
    let mut goals = vec![];
    let mut reports = vec![];
    for t in tops {
        let id = text(&t, "id");
        let g = graph::build(&db, &id, &none)?;
        let title = text(&g["goal"], "title");
        let lines = g["lines"].as_array().cloned().unwrap_or_default();
        let names: HashMap<String, String> = lines
            .iter()
            .map(|l| (text(l, "id"), text(l, "name")))
            .collect();
        let pending = g["stations"]
            .as_array()
            .map(|s| {
                s.iter()
                    .filter(|x| x["kind"] == "approval" && x["result"] == "pending")
                    .count()
            })
            .unwrap_or(0);
        let status = text(&g["goal"], "status");
        for x in g["stations"].as_array().into_iter().flatten() {
            reports.extend(report(&id, &title, x, &names));
        }
        let proof = g["proof"].as_array().cloned().unwrap_or_default();
        goals.push(json!({
            "id": id, "title": title, "status": status,
            "check_cmd": if proof.is_empty() { V::Null } else { json!("") },
            "needs": pending > 0 || matches!(status.as_str(), "blocked" | "review" | "paused" | "waiting_approval"),
            "pending": pending,
            "proof": {"passed": proof.iter().filter(|p| p["result"] == "passed").count(), "total": proof.len()},
            "lines": lines.iter().filter(|l| l["kind"] != "trunk").map(|l| json!({
                "id": l["id"], "name": l["name"], "state": l["state"], "status": l["status"], "kind": l["kind"]})).collect::<Vec<_>>(),
            "t": g["now"],
        }));
    }
    reports.sort_by_key(|r| std::cmp::Reverse(r["t"].as_i64().unwrap_or(0)));
    reports.truncate(300);
    Ok(json!({"notes": notes, "goals": goals, "reports": reports}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_name_the_goal_and_skip_small_stations() {
        let names = HashMap::from([("w".to_owned(), "app.html".to_owned())]);
        let r = |x: V| report("g", "Grid", &x, &names);
        assert_eq!(
            r(json!({"line":"g","kind":"start","t":1})).unwrap()["text"],
            "Opened"
        );
        assert!(r(json!({"line":"w","kind":"check","result":"passed","title":"x"})).is_none());
        assert_eq!(
            r(json!({"line":"w","kind":"approval","result":"pending","title":"swift test"}))
                .unwrap()["text"],
            "Needs you: approve `swift test` on app.html"
        );
        assert!(r(json!({"line":"w","kind":"approval","result":"approved","title":"x"})).is_none());
        assert!(r(json!({"line":"g","kind":"talk","title":"hi"})).is_none());
        assert_eq!(
            r(json!({"line":"g","kind":"check","result":"failed","title":"Build"})).unwrap()["kind"],
            "fail"
        );
    }
}
