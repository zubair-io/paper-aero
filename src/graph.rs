//! goalGraph: the subway map of one goal, built only from rows that already
//! exist. Read only: nothing here writes to the database or to Git.
//!
//! - A line is a session. The goal's own session is the trunk; each child
//!   session (worker, reviewer, repair) is a branch line off its parent.
//! - A station is something that happened on a line: the fork, a check, a
//!   host-command approval, a hand-off to another model, a message from you,
//!   a repair, a merge back, a stop, an acceptance.
//! - A child that completed merges back into its parent. A child that failed
//!   or was stopped is a dead end. The trunk ends at review, acceptance or a stop.
//!
//! Git backing: every line is backed by a real Git ref when the project is
//! a Git repository. The trunk has `refs/paperaero/pre-<session>` (only when
//! the tree had changes to save). A child line gets
//! `refs/paperaero/line/<goal>/<line>` when it forks, then
//! `refs/paperaero/end/<goal>/<line>` or `refs/paperaero/dead/<goal>/<line>`
//! when it finishes (see `lines.rs`). Each line reports the newest ref that
//! backs it, so the map can mark lines Git cannot back up.
use super::*;
use std::collections::HashMap;

/// Looks up a ref by name and returns its short commit, if it exists.
pub type Refs<'a> = &'a dyn Fn(&str) -> Option<String>;

fn s(v: &V, k: &str) -> String {
    v[k].as_str().unwrap_or("").to_owned()
}
fn n(v: &V, k: &str) -> i64 {
    v[k].as_i64().unwrap_or(0)
}
fn first_line(t: &str) -> String {
    let l = t
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim();
    let l = l.trim_start_matches('#').trim();
    l.chars().take(120).collect()
}
/// What a child line is for, from how Paper Aero briefs it.
fn kind_of(task: &str) -> &'static str {
    let t = task.trim_start().to_lowercase();
    if t.starts_with("# repair task") || t.starts_with("bounded fix pass") {
        "repair"
    } else if t.starts_with("# independent review")
        || t.starts_with("you are the independent reviewer")
        || t.starts_with("you are a code reviewer")
        || t.starts_with("independently ")
        || t.starts_with("independent review")
        || t.starts_with("review only")
        || t.starts_with("read only")
    {
        "review"
    } else {
        "work"
    }
}
fn short_name(task: &str, kind: &str, i: usize) -> String {
    let t = first_line(task);
    // "You are the Frontend worker for …" → "Frontend worker"
    let lower = t.to_lowercase();
    for lead in ["you are the ", "you are a ", "you are an "] {
        if lower.starts_with(lead) {
            let words: Vec<&str> = t[lead.len()..].split_whitespace().take(2).collect();
            return words.join(" ").trim_end_matches(['.', ',', ':']).to_owned();
        }
    }
    // "Edit ONLY web/app.html …" → "web/app.html"
    for lead in ["edit only ", "write only ", "edit "] {
        if lower.starts_with(lead)
            && let Some(path) = t[lead.len()..].split_whitespace().next()
        {
            return path.trim_end_matches(['.', ',', ':']).to_owned();
        }
    }
    let t = t
        .trim_start_matches("Repair task:")
        .trim_start_matches("Independent review:")
        .trim();
    if t.is_empty() {
        return format!("{kind} {i}");
    }
    let words: Vec<&str> = t.split_whitespace().take(4).collect();
    let mut name = words.join(" ");
    if t.split_whitespace().count() > 4 {
        name.push('…');
    }
    name
}

pub fn build(db: &Connection, goal: &str, refs: Refs) -> Result<V> {
    let root = query(db, "select * from sessions where id=?", &[goal])?
        .pop()
        .context("Goal unavailable")?;
    ensure!(
        root["parent_session_id"].is_null(),
        "Open the goal, not a part of it"
    );
    // The goal and every descendant, in start order.
    let all = query(
        db,
        "with recursive t(id) as (select ?1 union all select s.id from sessions s join t on s.parent_session_id=t.id)
         select s.* from sessions s join t on t.id=s.id order by s.created_at, s.rowid",
        &[goal],
    )?;
    let plan = query(
        db,
        "select p.stages,p.stage,p.version,g.result,g.check_cmd from goal_plans p left join goals g on g.session_id=p.session_id where p.session_id=?",
        &[goal],
    )?
    .pop();
    let stages: Vec<V> = plan
        .as_ref()
        .and_then(|p| p["stages"].as_str())
        .and_then(|t| serde_json::from_str(t).ok())
        .unwrap_or_default();
    let mut lines = vec![];
    let mut stations = vec![];
    let mut ends: HashMap<String, i64> = HashMap::new();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    // Real Git merges of finished lines into this goal (see lines.rs).
    let merges: HashMap<String, (Option<String>, Option<String>)> = query(
        db,
        "select line_id,commit_id,conflicts from line_merges where goal_id=?",
        &[goal],
    )?
    .iter()
    .map(|m| {
        (
            s(m, "line_id"),
            (
                m["commit_id"].as_str().map(str::to_owned),
                m["conflicts"].as_str().map(str::to_owned),
            ),
        )
    })
    .collect();
    let now = query(db, "select unixepoch() as t", &[])?[0]["t"]
        .as_i64()
        .unwrap_or(0);
    for (i, row) in all.iter().enumerate() {
        let id = s(row, "id");
        let start = n(row, "created_at");
        let last = query(
            db,
            "select max(t) as t from (select max(created_at) as t from messages where session_id=?1
             union all select max(created_at) from goal_checks where session_id=?1
             union all select max(created_at) from bridge_audit_logs where session_id=?1)",
            &[&id],
        )?[0]["t"]
            .as_i64()
            .unwrap_or(start);
        let status = s(row, "status");
        let live = matches!(status.as_str(), "running" | "waiting_approval");
        let end = if live {
            now.max(last)
        } else {
            last.max(start + n(row, "elapsed_ms") / 1000).max(start)
        };
        ends.insert(id.clone(), end);
        let trunk = i == 0;
        let kind = if trunk {
            "trunk"
        } else {
            kind_of(&s(row, "task"))
        };
        let state = match status.as_str() {
            "running" | "waiting_approval" => "open",
            "completed" | "acknowledged" if !trunk => "merged",
            "completed" => "landed",
            "failed" | "killed" | "blocked" if !trunk => "dead",
            "failed" | "blocked" | "finding" => "failed",
            "killed" | "paused" => "stopped",
            "review" => "review",
            _ => "open",
        };
        let pre = format!("refs/paperaero/pre-{id}");
        let dead = format!("refs/paperaero/dead/{goal}/{id}");
        let ended = format!("refs/paperaero/end/{goal}/{id}");
        let line = format!("refs/paperaero/line/{goal}/{id}");
        // The trunk is backed by its merges once a line has merged into it.
        let merged = if trunk {
            format!("refs/paperaero/goal/{goal}")
        } else {
            String::new()
        };
        let backing = [merged, pre, dead, ended, line]
            .into_iter()
            .filter(|r| !r.is_empty())
            .find_map(|r| refs(&r).map(|c| json!({"ref": r, "commit": c})));
        let name = match kind {
            "trunk" => "Goal".to_owned(),
            "review" | "repair" => {
                let k = counts.entry(kind).or_insert(0);
                *k += 1;
                let base = if kind == "review" { "Review" } else { "Repair" };
                if *k == 1 {
                    base.to_owned()
                } else {
                    format!("{base} {k}")
                }
            }
            _ => short_name(&s(row, "task"), kind, i),
        };
        lines.push(json!({
            "id": id,
            "parent": row["parent_session_id"],
            "name": name,
            "title": first_line(&s(row, "task")),
            "kind": kind,
            "status": status,
            "state": state,
            "model": row["model"],
            "start": start,
            "end": end,
            "git": backing,
        }));
        stations.push(
            json!({"line": id, "t": start, "kind": if trunk {"start"} else {"fork"},
            "title": if trunk {"Start".to_owned()} else {format!("{} forks", name)}}),
        );

        // Checks: only host-run checks count as proof.
        for c in query(
            db,
            "select id,stage,result,created_at,substr(evidence,1,240) as evidence from goal_checks where session_id=? order by rowid",
            &[&id],
        )? {
            let stage = n(&c, "stage") as usize;
            let title = stages
                .get(stage)
                .and_then(|x| x["title"].as_str())
                .map(first_line)
                .unwrap_or_else(|| format!("Stage {}", stage + 1));
            stations.push(json!({"line": id, "t": n(&c, "created_at"), "kind": "check",
                "result": c["result"], "stage": stage, "title": title, "detail": c["evidence"], "id": c["id"]}));
        }
        // Host commands that needed a person.
        for b in query(
            db,
            "select id,binary,args_json,human_decision,exit_code,created_at from bridge_audit_logs where session_id=? and verdict='ASK_HUMAN' order by rowid",
            &[&id],
        )? {
            let args: Vec<String> = serde_json::from_str(&s(&b, "args_json")).unwrap_or_default();
            let result = match b["human_decision"].as_str() {
                Some("APPROVED") => "approved",
                Some(_) => "denied",
                None => "pending",
            };
            stations.push(json!({"line": id, "t": n(&b, "created_at"), "kind": "approval", "result": result,
                "title": format!("{} {}", s(&b, "binary"), args.join(" ")).trim().chars().take(80).collect::<String>(),
                "id": b["id"]}));
        }
        // Hand-offs and what you said to it. The first user message is the brief.
        for (j, m) in query(
            db,
            "select role,substr(content,1,400) as content,created_at from messages where session_id=? and role in ('user','system') order by rowid",
            &[&id],
        )?
        .iter()
        .enumerate()
        {
            let text = s(m, "content");
            if m["role"] == "user" {
                if j == 0 || text.trim() == s(row, "task").trim() {
                    continue;
                }
                stations.push(json!({"line": id, "t": n(m, "created_at"), "kind": "talk",
                    "title": first_line(&text), "detail": text}));
            } else if let Some((from, to)) = text.split_once(" → ")
                && !from.contains('\n')
                && from.len() < 80
                && to.len() < 80
                && from.trim() != to.trim()
            {
                stations.push(json!({"line": id, "t": n(m, "created_at"), "kind": "handoff",
                    "title": format!("Handed to {}", to.trim()), "detail": text}));
            } else if text.starts_with("Accepted by the operator") {
                stations.push(json!({"line": id, "t": n(m, "created_at"), "kind": "accept", "title": "Accepted"}));
            } else if text.starts_with("Review blocked") {
                stations.push(json!({"line": id, "t": n(m, "created_at"), "kind": "repair", "title": "Review blocked · repair"}));
            }
        }
    }
    // Ends: merges back into the parent, dead ends, stops and what is next.
    for l in &lines {
        let id = s(l, "id");
        let end = n(l, "end");
        match l["state"].as_str().unwrap_or("") {
            "merged" => {
                let parent = s(l, "parent");
                // The real Git merge into the goal's ref, when one was made.
                match merges.get(&id) {
                    Some((_, Some(conflicts))) => {
                        let paths: Vec<String> = serde_json::from_str(conflicts).unwrap_or_default();
                        stations.push(json!({"line": id, "t": end, "kind": "conflict",
                            "title": format!("{} conflicts in {} {}", s(l, "name"), paths.len(),
                                if paths.len() == 1 {"file"} else {"files"}),
                            "detail": paths.join("\n")}));
                    }
                    found => stations.push(json!({"line": parent, "from": id, "t": end, "kind": "merge",
                        "title": format!("{} merges", s(l, "name")),
                        "commit": found.and_then(|m| m.0.clone())})),
                }
            }
            "dead" => stations.push(json!({"line": id, "t": end, "kind": "dead",
                "title": format!("{} {}", s(l, "name"), if l["status"] == "killed" {"stopped"} else {"dropped"})})),
            "stopped" => stations.push(json!({"line": id, "t": end, "kind": "stop", "title": "Stopped"})),
            "failed" => stations.push(json!({"line": id, "t": end, "kind": "fail", "title": "Failed"})),
            "review" => stations.push(json!({"line": id, "t": end, "kind": "review", "title": "Your review"})),
            _ => {}
        }
    }
    if let Some(l) = query(
        db,
        "select branch,pr_number,pr_url,base,created_at from goal_lands where session_id=?",
        &[goal],
    )?
    .pop()
    {
        stations.push(
            json!({"line": goal, "t": n(&l, "created_at"), "kind": "land",
            "title": format!("Landed · PR #{} into {}", n(&l, "pr_number"), s(&l, "base")),
            "detail": l["pr_url"], "branch": l["branch"]}),
        );
    }
    stations.sort_by_key(|x| n(x, "t"));
    // The proof sheet rows: each stage and its newest check.
    let proof: Vec<V> = stages
        .iter()
        .enumerate()
        .map(|(i, st)| {
            let last = stations
                .iter()
                .rev()
                .find(|x| x["kind"] == "check" && x["stage"] == i && x["line"] == goal);
            json!({"stage": i, "title": st["title"].as_str().map(first_line).unwrap_or_default(),
                "check": st["check"].as_str().or(st["mac"].as_str()).unwrap_or(""),
                "result": last.map(|x| x["result"].clone()).unwrap_or(json!("not run")),
                "t": last.map(|x| x["t"].clone()).unwrap_or(V::Null)})
        })
        .collect();
    let visual = query(
        db,
        "select passed,summary,desktop is not null as desktop,phone is not null as phone from manager_visual where session_id=?",
        &[goal],
    )?
    .pop();
    let dead = lines.iter().filter(|l| l["state"] == "dead").count();
    let merged = lines.iter().filter(|l| l["state"] == "merged").count();
    Ok(json!({
        "goal": {"id": goal, "project": root["project_id"], "title": first_line(&s(&root, "task")),
                 "status": root["status"], "stage": plan.as_ref().map(|p| p["stage"].clone()),
                 "result": plan.as_ref().map(|p| p["result"].clone())},
        "lines": lines,
        "stations": stations,
        "proof": proof,
        "visual": visual,
        "summary": {"lines": all.len(), "merged": merged, "dead": dead,
            "unbacked": lines.iter().filter(|l| l["git"].is_null()).count()},
        "now": now,
    }))
}

/// The op: checks the goal belongs to the project the caller is scoped to.
pub fn view(a: &Server, goal: &str, project: &str) -> Result<V> {
    let root_path = a
        .rows(
            "select p.root_path from sessions s join projects p on p.id=s.project_id where s.id=? and s.project_id=?",
            &[goal, project],
        )?
        .pop()
        .context("Goal unavailable")?;
    let root = PathBuf::from(s(&root_path, "root_path"));
    // Read refs with libgit2 only: no project-controlled Git config or hooks run.
    let repo = git2::Repository::open(&root).ok();
    let refs = |name: &str| -> Option<String> {
        let r = repo.as_ref()?.find_reference(name).ok()?;
        let c = r.peel_to_commit().ok()?;
        Some(c.id().to_string()[..10].to_owned())
    };
    let db = a.db.lock().unwrap();
    build(&db, goal, &refs)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("pragma foreign_keys=off;").unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();
        db.execute_batch(
            "insert into projects(id,name,root_path,created_at) values('p','P','/tmp/p',0);
             insert into endpoints(id,name,base_url,default_model,models_json,created_at) values('e','E','http://x','m','[]',0);
             insert into sessions(id,project_id,endpoint_id,model,container_name,task,status,created_at)
               values('g','p','e','m','c','Fix: grid keeps its place','review',100);
             insert into sessions(id,project_id,parent_session_id,depth,endpoint_id,model,container_name,task,status,created_at)
               values('w','p','g',1,'e','m','c','Edit ONLY web/app.html to keep the grid','completed',110),
                     ('x','p','g',1,'e','m','c','Try the view model instead','failed',115),
                     ('r','p','g',1,'e','m','c','# Independent review: grid','completed',150);
             insert into goals(session_id,check_cmd,required_mac,review,result) values('g','true','',1,'review');
             insert into goal_plans(session_id,stages,stage) values('g','[{\"title\":\"Grid stays\",\"check\":\"npm test\"},{\"title\":\"Restart keeps it\",\"check\":\"cargo test\"}]',1);
             insert into goal_checks(id,session_id,version,stage,result,digest,evidence,created_at)
               values('c1','g',1,0,'failed','d','exit 1',120),('c2','g',1,0,'passed','d','ok',140);
             insert into messages(id,session_id,role,content,created_at) values
               ('m1','g','user','Fix: grid keeps its place',100),
               ('m2','g','user','try it both ways',112),
               ('m3','g','system','m → other',130),
               ('m4','w','assistant','done',130),
               ('m5','x','assistant','gave up',125);
             insert into bridge_audit_logs(id,session_id,binary,args_json,relative_cwd,tier,verdict,reason,human_decision,created_at)
               values('b1','g','swift','[\"test\"]','','tier3_human','ASK_HUMAN','why','APPROVED',135);",
        )
        .unwrap();
        db
    }

    #[test]
    fn lines_and_stations() -> Result<()> {
        let db = db();
        let refs = |r: &str| (r == "refs/paperaero/pre-g").then(|| "abc1234567".to_owned());
        let g = build(&db, "g", &refs)?;
        let lines = g["lines"].as_array().unwrap();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0]["kind"], "trunk");
        assert_eq!(lines[0]["state"], "review");
        assert_eq!(lines[0]["git"]["ref"], "refs/paperaero/pre-g");
        let by = |id: &str| lines.iter().find(|l| l["id"] == id).unwrap().clone();
        assert_eq!(by("w")["state"], "merged");
        assert_eq!(by("x")["state"], "dead");
        assert_eq!(by("r")["kind"], "review");
        assert!(
            by("w")["git"].is_null(),
            "children have no ref of their own yet"
        );
        let st = g["stations"].as_array().unwrap();
        let kinds: Vec<&str> = st.iter().map(|x| x["kind"].as_str().unwrap()).collect();
        for k in [
            "start", "fork", "check", "talk", "handoff", "approval", "merge", "dead", "review",
        ] {
            assert!(kinds.contains(&k), "missing {k}: {kinds:?}");
        }
        // Stations are in time order.
        assert!(
            st.windows(2)
                .all(|w| w[0]["t"].as_i64() <= w[1]["t"].as_i64())
        );
        // Merges sit on the parent line.
        let m = st
            .iter()
            .find(|x| x["kind"] == "merge" && x["from"] == "w")
            .unwrap();
        assert_eq!(m["line"], "g");
        // The proof sheet shows the newest check per stage.
        assert_eq!(g["proof"][0]["result"], "passed");
        assert_eq!(g["proof"][1]["result"], "not run");
        assert_eq!(g["summary"]["dead"], 1);
        assert_eq!(g["summary"]["unbacked"], 3);
        Ok(())
    }

    #[test]
    fn dead_end_ref_backs_a_dropped_line() -> Result<()> {
        let db = db();
        let refs = |r: &str| (r == "refs/paperaero/dead/g/x").then(|| "def".to_owned());
        let g = build(&db, "g", &refs)?;
        let x = g["lines"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["id"] == "x")
            .unwrap()
            .clone();
        assert_eq!(x["git"]["ref"], "refs/paperaero/dead/g/x");
        Ok(())
    }

    #[test]
    fn a_child_is_not_a_goal() {
        let db = db();
        assert!(build(&db, "w", &|_| None).is_err());
        assert!(build(&db, "missing", &|_| None).is_err());
    }
}
