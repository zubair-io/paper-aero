use super::*;
use rusqlite::Connection;
use std::collections::HashSet;

fn db() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("pragma foreign_keys=off;").unwrap();
    db.execute_batch(include_str!("schema.sql")).unwrap();
    db.execute(
        "insert into projects(id,name,root_path,created_at) values('p','P','/tmp/p',0)",
        [],
    )
    .unwrap();
    db.execute(
            "insert into endpoints(id,name,base_url,default_model,models_json,created_at) values('e','Provider','http://x','m','[]',0)",
            [],
        )
        .unwrap();
    db
}

fn manager(objective: &str, checks: &[(&str, &str)]) -> V {
    json!({
        "objective": objective,
        "stages": checks.iter().map(|(t, c)| json!({"title": t, "check": c})).collect::<Vec<_>>()
    })
}

fn save(
    db: &mut Connection,
    expected: i64,
    objective: &str,
    checks: &[(&str, &str)],
) -> Result<()> {
    let mut v = manager(objective, checks);
    v["version"] = json!(expected);
    save_db(db, "p", &v)
}

// Starts a managed session the way agent::launch does: insert session, then
// goals/goal_plans through milestones::create, and link the version.
fn start_managed(db: &Connection, k: &str, task: &str, spec: &V) -> Result<()> {
    db.execute(
            "insert into sessions(id,project_id,endpoint_id,model,container_name,task,status,created_at) values(?,'p','e','m',? ,?,'running',0)",
            params![k, format!("paper-{k}"), task],
        )?;
    let tx = db.unchecked_transaction()?;
    milestones::create(&tx, k, spec)?;
    tx.commit()?;
    Ok(())
}

fn spec(version: i64, task_stages: &[(&str, &str)]) -> V {
    json!({
        "review":true,"managerVersion": version,
        "stages": task_stages.iter().map(|(t, c)| json!({"title": t, "check": c})).collect::<Vec<_>>()
    })
}

fn check(db: &Connection, k: &str, stage: i64, result: &str, digest: &str) -> String {
    let cid = id();
    let plan_version: i64 = db
        .query_row(
            "select version from goal_plans where session_id=?",
            [k],
            |r| r.get(0),
        )
        .unwrap();
    db.execute(
            "insert into goal_checks(id,session_id,version,stage,result,digest,evidence) values(?,?,?,?,?,?,?)",
            params![cid, k, plan_version, stage, result, digest, "evidence"],
        )
        .unwrap();

    cid
}

fn finish(db: &Connection, k: &str) {
    db.execute("update sessions set status='completed' where id=?", [k])
        .unwrap();
    db.execute(
        "update goals set result='completed' where session_id=?",
        [k],
    )
    .unwrap();
}

#[test]
fn save_rejects_stale_version_and_supersedes_changes() -> Result<()> {
    let mut db = db();
    save(&mut db, 0, "Ship widget", &[("A", "true")])?;
    assert_eq!(report(&db, "p", "d", &HashSet::new())?["version"], 1);
    let stale = save(&mut db, 0, "Ship other", &[("A", "true")]).unwrap_err();
    assert!(stale.to_string().contains("changed"), "{stale}");
    // Same content does not create a new version.
    save(&mut db, 1, "Ship widget", &[("A", "true")])?;
    assert_eq!(report(&db, "p", "d", &HashSet::new())?["version"], 1);
    // Changed check appends an immutable version.
    save(
        &mut db,
        1,
        "Ship widget",
        &[("A", "false"), ("B", "echo ok")],
    )?;
    let view = report(&db, "p", "d", &HashSet::new())?;
    assert_eq!(view["version"], 2);
    assert_eq!(view["stages"].as_array().unwrap().len(), 2);
    assert_eq!(view["objective"], "Ship widget");
    assert!(save(&mut db, 1, "Ship widget", &[("A", "true")]).is_err());
    Ok(())
}

#[test]
fn certifies_one_finished_run_against_identical_inputs() -> Result<()> {
    let mut db = db();
    save(
        &mut db,
        0,
        "Ship widget",
        &[("First stage", "true"), ("Second stage", "echo ok")],
    )?;
    let stages = [("First stage", "true"), ("Second stage", "echo ok")];
    start_managed(&db, "s", "Ship widget\nplease", &spec(1, &stages))?;
    check(&db, "s", 0, "passed", "d1");
    check(&db, "s", 1, "passed", "d1");
    // Still running: never certifies.
    let view = report(&db, "p", "d1", &HashSet::new())?;
    assert_eq!(view["verified"], false);
    assert_eq!(view["runs"][0]["current"], false);
    assert!(
        view["evidence"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["current"] == false)
    );
    finish(&db, "s");
    let view = report(&db, "p", "d1", &HashSet::new())?;
    assert_eq!(view["verified"], true);
    assert_eq!(view["runs"][0]["session_id"], "s");
    assert_eq!(view["runs"][0]["version"], 1);
    assert_eq!(view["runs"][0]["current"], true);
    let ev = view["evidence"].as_array().unwrap();
    assert_eq!(ev.len(), 2);
    assert_eq!(ev[1]["session_id"], "s");
    assert_eq!(ev[1]["version"], 1);
    assert_eq!(ev[1]["stage"], 0);
    assert_eq!(ev[1]["title"], "First stage");
    assert_eq!(ev[1]["check"], "true");
    assert_eq!(ev[1]["model"], "m");
    assert_eq!(ev[1]["provider"], "Provider");
    assert_eq!(ev[1]["digest"], "d1");
    assert_eq!(ev[1]["result"], "passed");
    assert_eq!(ev[1]["current"], true);
    assert_eq!(ev[0]["stage"], 1);
    assert_eq!(ev[0]["current"], true);
    Ok(())
}

#[test]
fn stale_evidence_and_variants_never_certify() -> Result<()> {
    let mut db = db();
    save(
        &mut db,
        0,
        "Ship widget",
        &[("First stage", "true"), ("Second stage", "echo ok")],
    )?;
    let stages = [("First stage", "true"), ("Second stage", "echo ok")];
    start_managed(&db, "s", "Ship widget\nplease", &spec(1, &stages))?;
    check(&db, "s", 0, "passed", "d1");
    check(&db, "s", 1, "passed", "d1");
    finish(&db, "s");
    assert_eq!(report(&db, "p", "d1", &HashSet::new())?["verified"], true);

    // Changed source: old evidence stays visible but is no longer current.
    let changed = report(&db, "p", "d2", &HashSet::new())?;
    assert_eq!(changed["verified"], false);
    assert_eq!(changed["evidence"].as_array().unwrap().len(), 2);
    assert!(
        changed["evidence"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["current"] == false)
    );
    assert_eq!(changed["runs"][0]["current"], false);

    // Running job: not certified.
    let active: HashSet<String> = ["s".to_string()].into_iter().collect();
    assert_eq!(report(&db, "p", "d1", &active)?["verified"], false);

    // New manager version: prior evidence never current for the new version.
    save(
        &mut db,
        1,
        "Ship widget",
        &[("First stage", "true"), ("Second stage", "echo ok v2")],
    )?;
    let newer = report(&db, "p", "d1", &HashSet::new())?;
    assert_eq!(newer["version"], 2);
    assert_eq!(newer["verified"], false);
    assert_eq!(newer["runs"][0]["version"], 1);
    assert_eq!(newer["runs"][0]["current"], false);
    assert!(
        newer["evidence"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["current"] == false)
    );
    assert_eq!(newer["evidence"].as_array().unwrap().len(), 2);

    // Later failure after the final stage: same version & digest, still not certified.
    let mut db = db_clean()?;
    save(
        &mut db,
        0,
        "Ship widget",
        &[("First stage", "true"), ("Second stage", "echo ok")],
    )?;
    start_managed(&db, "s", "Ship widget\nplease", &spec(1, &stages))?;
    check(&db, "s", 0, "passed", "d1");
    check(&db, "s", 1, "passed", "d1");
    finish(&db, "s");
    assert_eq!(report(&db, "p", "d1", &HashSet::new())?["verified"], true);
    check(&db, "s", 1, "failed", "d1");
    let failed = report(&db, "p", "d1", &HashSet::new())?;
    assert_eq!(failed["verified"], false);
    assert_eq!(failed["evidence"].as_array().unwrap().len(), 3);
    assert!(
        failed["evidence"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["current"] == false)
    );
    Ok(())
}

#[test]
fn rejects_unattributed_different_checks_manual_and_followup_changes() -> Result<()> {
    let mut db = db();
    save(&mut db, 0, "Ship widget", &[("Only stage", "true")])?;
    let stages = [("Only stage", "true")];
    start_managed(&db, "s", "Ship widget\nplease", &spec(1, &stages))?;
    finish(&db, "s");
    // Unattributed record (e.g. legacy or forged check): never passes.
    db.execute(
            "insert into goal_checks(id,session_id,version,stage,result,digest,evidence) values('legacy','s',1,0,'passed','d1','evidence')",
            [],
        )?;
    db.execute(
        "delete from manager_evidence where goal_check_id='legacy'",
        [],
    )?;
    let view = report(&db, "p", "d1", &HashSet::new())?;
    assert_eq!(view["verified"], false);
    assert_eq!(view["evidence"][0]["current"], false);
    assert_eq!(view["runs"].as_array().unwrap().len(), 1);
    assert_eq!(view["runs"][0]["current"], false);

    // Follow-up changes the session goal version: earlier evidence is not current.
    check(&db, "s", 0, "passed", "d1");
    assert_eq!(report(&db, "p", "d1", &HashSet::new())?["verified"], true);
    db.execute("update goal_plans set version=2 where session_id='s'", [])?;
    assert_eq!(report(&db, "p", "d1", &HashSet::new())?["verified"], false);

    // Missing digest on evidence: not certified.
    let mut db2 = db_clean()?;
    save(
        &mut db2,
        0,
        "Ship widget",
        &[("First stage", "true"), ("Second stage", "echo ok")],
    )?;
    let two = [("First stage", "true"), ("Second stage", "echo ok")];
    start_managed(&db2, "s", "Ship widget\nplease", &spec(1, &two))?;
    check(&db2, "s", 0, "passed", "d1");
    check(&db2, "s", 1, "passed", "");
    finish(&db2, "s");
    assert_eq!(report(&db2, "p", "d1", &HashSet::new())?["verified"], false);

    // Incomplete final stage (only stage 0 passed).
    let mut db3 = db_clean()?;
    save(
        &mut db3,
        0,
        "Ship widget",
        &[("First stage", "true"), ("Second stage", "echo ok")],
    )?;
    start_managed(&db3, "s", "Ship widget\nplease", &spec(1, &two))?;
    check(&db3, "s", 0, "passed", "d1");
    finish(&db3, "s");
    assert_eq!(report(&db3, "p", "d1", &HashSet::new())?["verified"], false);

    // Session task missing the objective: not certified.
    let mut db4 = db_clean()?;
    save(&mut db4, 0, "Ship widget", &[("First stage", "true")])?;
    let one = [("First stage", "true")];
    assert!(start_managed(&db4, "s", "Unrelated task", &spec(1, &one)).is_err());
    // Different checks or a manual-only stage at start are rejected.
    let mut db5 = db_clean()?;
    save(&mut db5, 0, "Ship widget", &[("Only stage", "true")])?;
    assert!(
        start_managed(
            &db5,
            "s",
            "Ship widget\nplease",
            &spec(1, &[("Other stage", "true")])
        )
        .is_err()
    );
    let manual = json!({"review":true,"managerVersion":1,"stages":[{"title":"Only stage","check":"true","manual":true}]});
    assert!(start_managed(&db5, "t", "Ship widget\nplease", &manual).is_err());
    let mac = json!({"review":true,"managerVersion":1,"stages":[{"title":"Only stage","check":"true","mac":"ios-run"}]});
    assert!(start_managed(&db5, "u", "Ship widget\nplease", &mac).is_err());
    // Stale version or missing manager version links nothing.
    let mut db6 = db_clean()?;
    save(&mut db6, 0, "Ship widget", &[("First stage", "true")])?;
    assert!(start_managed(&db6, "s", "Ship widget\nplease", &spec(2, &one)).is_err());
    let plain = json!({"review":true,"stages":[{"title":"First stage","check":"true"}]});
    start_managed(&db6, "plain", "Ship widget\nplease", &plain)?;
    check(&db6, "plain", 0, "passed", "d1");
    finish(&db6, "plain");
    let view = report(&db6, "p", "d1", &HashSet::new())?;
    assert_eq!(view["runs"].as_array().unwrap().len(), 0);
    assert_eq!(view["verified"], false);
    Ok(())
}

fn db_clean() -> Result<Connection> {
    Ok(db())
}

#[test]
fn review_requires_explicit_verdict() {
    assert_eq!(verdict("PASS\nTested the use case."), "passed");
    assert_eq!(verdict("BLOCK\nLost draft."), "blocked");
    assert_eq!(verdict("PASS\nBLOCK: lost draft"), "blocked");
    for invalid in [
        "",
        "Done.",
        "PASS with reservations",
        "The manager said PASS",
    ] {
        assert_eq!(verdict(invalid), "inconclusive");
    }
}

#[test]
fn repair_requires_current_independent_evidence_and_stops_at_three() -> Result<()> {
    let mut db = db();
    let stages = [("Build", "test -s app")];
    save(&mut db, 0, "Ship widget", &stages)?;
    start_managed(&db, "s", "Ship widget", &spec(1, &stages))?;
    db.execute_batch(
        "update sessions set status='review'; update goals set result='review',steps=55;",
    )?;
    for round in 1..=3 {
        let tx = db.transaction()?;
        recheck::begin(&tx, "s", "old", "reproduced")?;
        tx.commit()?;
        let row:(i64,String,i64)=db.query_row("select p.version,g.check_cmd,p.allowance from goal_plans p join goals g using(session_id)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        assert_eq!(row, (1, "test -s app".into(), 115));
        check(&db, "s", 0, "passed", "new");
        assert_eq!(report(&db, "p", "new", &HashSet::new())?["verified"], false);
        db.execute(
            "update review_cycles set verified_digest='new' where round=?",
            [round],
        )?;
        assert_eq!(report(&db, "p", "new", &HashSet::new())?["verified"], true);
        assert_eq!(
            report(&db, "p", "changed", &HashSet::new())?["verified"],
            false
        );
    }
    assert!(recheck::begin(&db.transaction()?, "s", "old", "retry").is_err());
    Ok(())
}
