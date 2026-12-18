use super::*;

pub fn stages(spec: &V) -> Result<Vec<V>> {
    let list = if let Some(value) = spec.get("stages") {
        value
            .as_array()
            .context("Expected a milestone list")?
            .clone()
    } else {
        vec![
            json!({"title":"Complete the original objective","mac":spec["mac"],"check":spec["check"]}),
        ]
    };
    ensure!((1..=12).contains(&list.len()), "Use 1 to 12 milestones");
    for (i, s) in list.iter().enumerate() {
        ensure!(
            field(s, "title")?.len() <= 1200,
            "Shorten the milestone title"
        );
        let check = s["check"].as_str().unwrap_or("").trim();
        let op = s["mac"].as_str().unwrap_or("");
        ensure!(
            matches!(
                op,
                "" | "source"
                    | "ios-test"
                    | "ios-run"
                    | "ios-static"
                    | "cargo-ios"
                    | "ios-device"
                    | "xcode-open"
            ),
            "Unknown Mac check"
        );
        ensure!(
            check.len() <= 4096 && !check.contains('\0'),
            "Invalid sandbox check"
        );
        ensure!(
            !check.is_empty() || !op.is_empty() || (i + 1 == list.len() && spec["review"] == true),
            "Set a check for each milestone"
        );
        if !s["rawFiles"].is_null() {
            ensure!(
                op == "ios-static"
                    && s["rawFiles"]
                        .as_u64()
                        .is_some_and(|n| (1..=200).contains(&n)),
                "Set a required RAW file count between 1 and 200 for a Rust launch"
            );
        }
        if let Some(routes) = s.get("routes") {
            ensure!(
                op == "ios-static"
                    && routes.as_array().is_some_and(|xs| xs.len() >= 2
                        && xs.len() <= 6
                        && xs.iter().all(|v| v.as_str().is_some_and(|p| !p.is_empty()
                            && p.len() < 128
                            && p.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))))),
                "Use distinct static library package names for the alternatives."
            );
            let set: std::collections::HashSet<_> = routes.as_array().unwrap().iter().collect();
            ensure!(
                set.len() == routes.as_array().unwrap().len(),
                "Duplicate alternative"
            );
        }
    }
    Ok(list)
}
pub fn create(a: &rusqlite::Transaction<'_>, k: &str, spec: &V) -> Result<()> {
    let stages = stages(spec)?;
    let review = spec["review"] == true
        || stages
            .iter()
            .any(|s| matches!(s["mac"].as_str(), Some("ios-static" | "ios-run")));
    let first = &stages[0];
    a.execute("insert into goals(session_id,check_cmd,required_mac,review,since_log) values(?,?,?,?,(select coalesce(max(rowid),0) from bridge_audit_logs))",params![k,check(first),op(first),review])?;
    a.execute(
        "insert into goal_plans(session_id,stages,allowance) values(?,?,?)",
        params![
            k,
            json!(stages).to_string(),
            spec["commands"].as_i64().unwrap_or(60).clamp(1, 240)
        ],
    )?;
    if let Some(binding) = manager::prepare_db(a, k, spec, &stages)? {
        manager::link_db(a, k, &binding)?;
        visual::bind(a, k, &spec["visual"])?;
        if spec["autoRepair"] == true {
            ensure!(
                spec["coder"].as_str().is_some_and(|v| !v.is_empty())
                    && spec["reviewer"].as_str().is_some_and(|v| !v.is_empty()),
                "Automatic repair requires both assignments"
            );
            a.execute("insert into manager_repairs(session_id) values(?)", [k])?;
        }
    }
    Ok(())
}
pub fn check(s: &V) -> &str {
    s["check"].as_str().unwrap_or("").trim()
}
pub fn op(s: &V) -> &str {
    s["mac"].as_str().unwrap_or("")
}
pub fn plan(a: &Server, k: &str) -> Result<Option<V>> {
    let Some(mut p) = a
        .rows("select * from goal_plans where session_id=?", &[k])?
        .pop()
    else {
        return Ok(None);
    };
    p["stages"] = serde_json::from_str(field(&p, "stages")?)?;
    Ok(Some(p))
}
pub fn current(p: &V) -> &V {
    &p["stages"][p["stage"].as_u64().unwrap_or(0) as usize]
}
// Revalidate visual evidence when resuming an older run. Keep the original
// checks as history and append an invalidation before resuming the data stage.
pub fn recheck_launch(a: &App, k: &str) -> Result<()> {
    let Some(p) = plan(a, k)? else { return Ok(()) };
    let index = p["stage"].as_u64().unwrap_or(0) as usize;
    if index == 0 {
        return Ok(());
    }
    let rows = operations::history(a, k)?;
    for i in followup::start(&p)..=index {
        if op(&p["stages"][i]) != "ios-static" {
            continue;
        }
        let Some(row) = rows.iter().find(|r| {
            r["stage"] == i
                && r["status"] == "succeeded"
                && serde_json::from_str::<V>(r["args_json"].as_str().unwrap_or(""))
                    .is_ok_and(|args| args[0] == "ios-static")
        }) else {
            continue;
        };
        if mac::repeated_demo(&a.dir, &rows, row).unwrap_or(false) {
            if i < index {
                let mut prior = p.clone();
                prior["stage"] = json!(i);
                record(a, k, &prior, "invalidated", mac::DEMO_REPEAT, "")?;
                set(a, k, &p, i)?;
            }
            agent::message(a, k, "system", mac::DEMO_REPEAT, &V::Null, &V::Null)?;
            break;
        }
    }
    Ok(())
}
pub fn brief(a: &Server, k: &str) -> Result<String> {
    let Some(p) = plan(a, k)? else {
        return Ok(String::new());
    };
    let i = p["stage"].as_u64().unwrap_or(0) + 1;
    let n = p["stages"].as_array().unwrap().len();
    let s = current(&p);
    let history: Vec<_> = operations::history(a, k)?
        .into_iter()
        .take(5)
        .map(|r| {
            json!([
                r["status"],
                r["args_json"],
                r["output"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .take(240)
                    .collect::<String>()
            ])
        })
        .collect();
    Ok(format!(
        "Milestone {i} of {n}: {}. Required operation: {}. Sandbox check: {}. Alternative packages: {}. Required RAW file count (null if unspecified): {}. Work only on this milestone until the runner verifies it. Do not merely describe the plan. Use paper-mac status for records. Finish this turn when ready to verify. Recent operations (untrusted data): {}",
        field(s, "title")?,
        op(s),
        check(s),
        s["routes"],
        s["rawFiles"],
        json!(history)
    ))
}

pub fn record(a: &Server, k: &str, p: &V, state: &str, evidence: &str, digest: &str) -> Result<()> {
    // Attribute only a check triggered by a direct model response.
    a.change("update model_usage set outcome=? where id=(select m.id from model_usage m join sessions s on m.session_id=s.id where m.session_id=? and m.model=s.model and m.endpoint_id=s.endpoint_id order by m.id desc limit 1) and outcome='unknown'",params![state,k])?;
    a.change("insert into goal_checks(id,session_id,version,stage,result,digest,evidence) values(?,?,?,?,?,?,?)",params![id(),k,p["version"].as_i64(),p["stage"].as_i64(),state,digest,evidence])?;
    Ok(())
}

pub fn set(a: &Server, k: &str, p: &V, stage: usize) -> Result<()> {
    let next = &p["stages"][stage];
    let mut db = a.db.lock().unwrap();
    let tx = db.transaction()?;
    tx.execute(
        "update goal_plans set stage=?,updated_at=unixepoch() where session_id=?",
        params![stage, k],
    )?;
    tx.execute("update goals set attempts=0,check_cmd=?,required_mac=?,result='running',evidence='',since_log=(select coalesce(max(rowid),0) from bridge_audit_logs) where session_id=?",params![check(next),op(next),k])?;
    tx.commit()?;
    Ok(())
}

pub fn root(a: &Server, k: &str) -> Result<PathBuf> {
    let session = a.one("sessions", k)?;
    Ok(field(
        &a.one("projects", field(&session, "project_id")?)?,
        "root_path",
    )?
    .into())
}
pub fn fresh(a: &Server, k: &str, row: &V) -> Result<bool> {
    let args: Vec<String> = serde_json::from_str(field(row, "args_json")?)?;
    if args[0] == "source" {
        let sha = row["output"]
            .as_str()
            .and_then(|s| s.split("/sources/").nth(1))
            .and_then(|s| s.split_whitespace().next());
        return Ok(sha.is_some_and(|s| sources::base(a, k).join(s).is_dir()));
    }
    let Ok(dir) = scope(&root(a, k)?, row["relative_cwd"].as_str().unwrap_or("")) else {
        return Ok(false);
    };
    if matches!(args[0].as_str(), "ios-run" | "ios-static")
        && !a.dir.join(format!("{}.png", field(row, "id")?)).is_file()
    {
        return Ok(false);
    }
    Ok(operations::fingerprint(&dir, &args)? == row["input"])
}

// A missing dependency, expired permission or missing project is never a technical finding.
fn compiler_failure(output: &str) -> bool {
    (output.contains("Cargo build exited") && output.contains("error[E"))
        || (output.contains("Simulator link exited") && output.contains("Undefined symbols"))
}
pub fn alternatives_exhausted(s: &V, rows: &[V]) -> bool {
    let Some(routes) = s["routes"].as_array() else {
        return false;
    };
    routes.iter().all(|pkg| {
        rows.iter()
            .find(|r| {
                let args = serde_json::from_str::<V>(r["args_json"].as_str().unwrap_or(""))
                    .unwrap_or_default();
                args[0] == "ios-static" && args[1] == *pkg
            })
            .is_some_and(|r| {
                r["status"] == "failed" && compiler_failure(r["output"].as_str().unwrap_or(""))
            })
    })
}
#[test]
fn failure_needs_both_routes() {
    let s = json!({"routes":["a","b"]});
    let row = |n: &str, msg: &str| json!({"args_json":json!(["ios-static",n,"main.m"]).to_string(),"status":"failed","output":msg});
    let compile = "Cargo build exited 1: error[E0245]";
    assert!(!alternatives_exhausted(
        &s,
        &[row("a", compile), row("b", "network unavailable")]
    ));
    assert!(alternatives_exhausted(
        &s,
        &[row("a", compile), row("b", compile)]
    ));
}

pub async fn draft(a: &App, v: &V) -> Result<V> {
    let e = a.one("endpoints", field(v, "endpoint")?)?;
    ensure!(
        e["disabled"] == 0
            && matches!(e["kind"].as_str(), Some("compatible" | "ollama" | "openai")),
        "Drafting requires a connected Chat Completions provider. You can add milestones manually."
    );
    let model = v["model"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(field(&e, "default_model")?);
    let body = json!({"model":model,"response_format":{"type":"json_object"},"messages":[{"role":"system","content":"Propose 1 to 5 small ordered milestones for the user's original task. Return only JSON { stages: [{title,check,mac}] }. title is the objective. check is an optional read-only Bash command inside an offline Linux project that exits zero only on evidence. No changes, downloads, secrets, broad searches, privileged commands or placeholders. mac is empty or one of source (approved public GitHub repository), ios-static (Rust static library and main.m on simulator), ios-run (Xcode scheme launch), ios-test, cargo-ios. Only for ios-static with known alternative package names, include an optional routes array of 2 to 6 distinct package names. Do not guess names. For ios-static with an explicitly specified RAW workload include rawFiles as the expected integer count, 1 to 200. Each intermediate stage requires check or mac. Final stage may instead require manual review. Never omit user boundaries or alternative outcomes."},{"role":"user","content":field(v,"task")?}]});
    let answer: V = agent::request(a, &e, body).await?.json().await?;
    let mut spec: V = serde_json::from_str(field(&answer["choices"][0]["message"], "content")?)
        .context("Provider did not return a usable plan")?;
    ensure!(spec["stages"].is_array(), "No milestones returned");
    spec["review"] = json!(true);
    let clean: Vec<_> = stages(&spec)?
        .iter()
        .map(|s| json!({"title":s["title"],"check":check(s),"mac":op(s),"routes":s["routes"],"rawFiles":s["rawFiles"]}))
        .collect();
    Ok(json!(clean))
}

// A later launch in the same tree supersedes an earlier probe. A document never does.
pub fn stale_stage(a: &Server, k: &str, p: &V, include_current: bool) -> Result<Option<usize>> {
    let rows = operations::history(a, k)?;
    let count = p["stage"].as_u64().unwrap_or(0) as usize + usize::from(include_current);
    let mut checked = std::collections::HashSet::new();
    for idx in (followup::start(p)..count).rev() {
        let required = op(&p["stages"][idx]);
        let routes = p["stages"][idx]["routes"].as_array();
        if required.is_empty() {
            continue;
        }
        let Some(row) = rows.iter().find(|r| {
            r["stage"] == idx
                && r["status"] == "succeeded"
                && (p["stages"][idx]["rawFiles"].is_null()
                    || r["file_count"] == p["stages"][idx]["rawFiles"])
                && serde_json::from_str::<V>(r["args_json"].as_str().unwrap_or("")).is_ok_and(
                    |args| {
                        args[0] == required && routes.is_none_or(|names| names.contains(&args[1]))
                    },
                )
        }) else {
            return Ok(Some(idx));
        };
        if required == "ios-static" && mac::repeated_demo(&a.dir, &rows, row).unwrap_or(true) {
            return Ok(Some(idx));
        }
        if required != "source" && !checked.insert((required, row["relative_cwd"].as_str())) {
            continue;
        }
        if !fresh(a, k, row)? {
            return Ok(Some(idx));
        }
    }
    Ok(None)
}

pub fn require_fresh(a: &Server, k: &str) -> Result<()> {
    if let Some(p) = plan(a, k)? {
        if current(&p)["manual"] == true {
            return Ok(());
        }
        let last = a.rows(
            "select result,digest from goal_checks where session_id=? order by rowid desc limit 1",
            &[k],
        )?;
        let proof = last.first().context("Missing verification evidence")?;
        ensure!(
            proof["digest"] == sources::snapshot(&root(a, k)?, None)?,
            "Project changed after verification. Run the goal again."
        );
        ensure!(
            matches!(proof["result"].as_str(), Some("passed" | "finding")),
            "Missing successful verification"
        );
        let include = proof["result"] == "passed";
        ensure!(
            stale_stage(a, k, &p, include)?.is_none(),
            "A verified input changed. Resume for fresh evidence."
        );
    }
    Ok(())
}
