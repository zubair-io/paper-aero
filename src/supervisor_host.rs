// Local host adapter. The only executable verification recipe is bundled with
// the app. No model-provided commands, paths or prose are used for dispatch.
use super::*;

pub fn install(db: &Connection) -> Result<()> {
    supervisor::install(db)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS supervisor_tests(audit_id TEXT PRIMARY KEY, inputs TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS supervisor_config(
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        recipe TEXT NOT NULL, grant_hash TEXT, expires INTEGER,
        verified_hash TEXT, evidence TEXT);
        CREATE TABLE IF NOT EXISTS supervisor_grants(
        session_id TEXT NOT NULL, inputs TEXT NOT NULL, created_at INTEGER DEFAULT(unixepoch()));",
    )?;
    Ok(())
}

pub async fn request(a: &App, k: &str, v: &V) -> Result<V> {
    ensure!(a.origin.is_empty(), "Native transport required");
    let s = a.one("sessions", k)?;
    let project = field(&s, "project_id")?;
    match field(v, "op")? {
        "supervise" => {
            let recipe = field(v, "recipe")?;
            ensure!(
                v["confirm"] == true && matches!(recipe, "managed" | "maple-m0"),
                "Confirm a supported recipe"
            );
            ensure!(
                manager::linked(a, k)?
                    && s["parent_session_id"].is_null()
                    && !providers::external(field(
                        &a.one("endpoints", field(&s, "endpoint_id")?)?,
                        "kind"
                    )?),
                "Expected a direct managed project"
            );
            if recipe == "maple-m0" {
                ensure!(
                    a.rows(
                        "select 1 from project_folders where project_id=?",
                        &[project]
                    )?
                    .is_empty(),
                    "M0 requires an isolated project"
                );
                ensure!(!a.rows("select 1 from goals join goal_plans using(session_id) where session_id=? and version=1 and json_array_length(stages)=1 and instr(check_cmd,'# require: swift test')>0",&[k])?.is_empty(),"Expected a single Swift test goal");
            }
            let mut db = a.db.lock().unwrap();
            let tx = db.transaction()?;
            tx.execute(
                "insert into supervisor_config(session_id,recipe) values(?,?)",
                params![k, recipe],
            )?;
            supervisor::enroll(&tx, k)?;
            tx.commit()?;
        }
        "reassessSupervisor" => {
            ensure!(
                v["confirm"] == true,
                "Confirm re-evaluation of this blocked job"
            );
            let mut db = a.db.lock().unwrap();
            let tx = db.transaction()?;
            ensure!(
                supervisor::alias_stop(&tx, k)?,
                "Expected an audited Swift test request"
            );
            ensure!(tx.execute("update supervisor_jobs set state='monitored',detail='Reassess failed capability request',updated_at=unixepoch() where session_id=?1 and state='blocked' and exists(select 1 from sessions s join goals g on s.id=g.session_id where s.id=?1 and s.status='blocked')",[k])?==1,"Only a blocked Swift test capability request may be reassessed");
            tx.execute(
                "update supervisor_config set grant_hash=null,expires=null where session_id=?",
                [k],
            )?;
            tx.execute("insert into supervisor_events(session_id,event,detail) values(?,'reassess','Operator requested policy re-evaluation without granting access')",[k])?;
            tx.commit()?;
        }
        "supervisorGrant" => {
            ensure!(
                v["confirm"] == true
                    && matches!(s["status"].as_str(), Some("waiting_approval" | "review")),
                "Confirm local release build and launch"
            );
            let inputs = manager::swift_inputs(a, project).await?;
            ensure!(v["inputs"] == inputs, "Changed inputs");
            let mut db = a.db.lock().unwrap();
            let tx = db.transaction()?;
            if v["retryVerification"] == true {
                ensure!(tx.execute("update supervisor_jobs set state='monitored',detail='Operator requested fresh verification',updated_at=unixepoch() where session_id=?1 and state='blocked' and detail like 'Inconclusive verification,%' and exists(select 1 from sessions where id=?1 and status='review')",[k])?==1,"Only a blocked verification may be retried");
                tx.execute("insert into supervisor_events(session_id,event,detail) values(?,'verification retry',?)",params![k,inputs])?;
            }
            ensure!(tx.execute("update supervisor_config set grant_hash=?,expires=unixepoch()+1800 where session_id=? and recipe='maple-m0' and exists(select 1 from supervisor_jobs j where j.session_id=supervisor_config.session_id and j.state='monitored')",params![inputs,k])?==1,"No M0 supervisor");
            tx.execute(
                "insert into supervisor_grants(session_id,inputs) values(?,?)",
                params![k, inputs],
            )?;
            tx.commit()?;
        }
        "supervision" => {
            let inputs = if matches!(s["status"].as_str(), Some("waiting_approval" | "review")) {
                Some(manager::swift_inputs(a, project).await?)
            } else {
                None
            };
            return Ok(
                json!({"inputs":inputs,"job":a.rows("select j.*,recipe,verified_hash,evidence,grant_hash,expires from supervisor_jobs j join supervisor_config using(session_id) where session_id=?",&[k])?.pop(),"events":a.rows("select * from supervisor_events where session_id=? order by rowid desc limit 100",&[k])?}),
            );
        }
        _ => bail!("Unknown supervisor operation"),
    }
    a.signal("update");
    Ok(json!(k))
}

async fn verify(a: &App, k: &str, s: &V, inputs: &str) -> Result<()> {
    if inputs.is_empty()
        && !a
            .rows(
                "select 1 from supervisor_config where session_id=? and recipe='maple-m0'",
                &[k],
            )?
            .is_empty()
    {
        return Ok(());
    }
    let source = manager::digest(a, k).await?;
    let config = a
        .rows(
            "select *,expires>=unixepoch() as live from supervisor_config where session_id=?",
            &[k],
        )?
        .pop()
        .context("Missing supervisor config")?;
    let project = field(s, "project_id")?;
    let mut receipt = None;
    let mut evidence = "Managed checks passed. Awaiting human review.";
    let isolated = config["recipe"] == "isolated-m0";
    if isolated || config["recipe"] == "maple-m0" {
        let root = milestones::root(a, k)?;
        let folder = a.dir.join("verification").join(k).join(id());
        ensure!(
            !folder.starts_with(&root),
            "Evidence must be outside the project"
        );
        let issues: V = if isolated {
            isolated_m0::budget(a, k, None).await?;
            isolated_m0::verify(
                &root,
                &folder,
                &env::current_exe()?.with_file_name("paper-viewer"),
            )
            .await?
        } else {
            if config["grant_hash"] != inputs || config["live"] != 1 {
                return Ok(());
            }

            let work = folder.join("work");
            fs::create_dir_all(&work)?;
            let approved = inputs.to_string();
            let copy = work.clone();
            tokio::task::spawn_blocking(move || sources::stage_swift(&root, &copy, &approved))
                .await??;
            let bin = env::current_exe()?
                .parent()
                .context("Missing executable directory")?
                .to_owned();
            let script = bin.join("../Resources/Review/maple.py");
            ensure!(script.is_file(), "Missing bundled verifier");
            ensure!(a.change("update supervisor_config set grant_hash=null where session_id=? and grant_hash=? and expires>=unixepoch()",params![k,inputs])?==1,"Verification grant expired");
            let output = timeout(
                Duration::from_secs(600),
                Command::new("/usr/bin/python3")
                    .arg("-I")
                    .arg(script)
                    .arg(&work)
                    .arg(bin.join("paper-viewer"))
                    .arg(a.dir.join("maple-reference.jpg"))
                    .current_dir(&folder)
                    .kill_on_drop(true)
                    .output(),
            )
            .await??;
            fs::write(folder.join("verifier.log"), &output.stderr)?;
            ensure!(
                output.status.success(),
                "Inconclusive verification, see {}",
                folder.display()
            );
            serde_json::from_slice(&output.stdout)?
        };
        let findings = issues.as_object().context("Expected check results")?;
        ensure!(
            manager::digest(a, k).await? == source && a.one("sessions", k)?["status"] == "review",
            "Stale verification"
        );
        let path = folder.join("receipt.json");
        fs::write(
            &path,
            serde_json::to_vec_pretty(
                &json!({"session":k,"source":source,"inputs":inputs,"issues":issues,"cold_launch":"unverified"}),
            )?,
        )?;
        receipt = Some(path.display().to_string());
        if !findings.is_empty() {
            let mut prompt = String::from(
                "Fix these independently reproduced Mac M0 failures. Preserve the test API and original fixtures. Add regression tests. Follow the original test procedure. For isolated M0 return after edits for automatic verification. No network, delegation or git.\n",
            );
            for failure in findings.values() {
                prompt.push_str(failure.as_str().context("Malformed finding")?);
                prompt.push('\n');
            }
            action(a.clone(),json!({"op":"repairFindings","id":k,"digest":source,"project":project,"endpoint":s["endpoint_id"],"currentModel":s["model"],"text":prompt})).await?;
            return Ok(());
        }
        evidence = "Mac M0 functional checks passed. Cold launch and cross-platform performance unverified. Human review required.";
        if isolated {
            evidence = "Isolated Mac tests and window pixel comparisons passed. On-screen visibility, cold launch and other platforms remain unverified. Human review required.";
        }
        if let Some(c)=a.rows("select round,verified_digest from review_cycles where session_id=? order by round desc limit 1",&[k])?.pop() {
            if c["verified_digest"].is_null(){
                action(a.clone(),json!({"op":"recordRecheck","id":k,"digest":source,"round":c["round"],"passed":true,"evidence":evidence})).await?;
            }
        }
    }
    ensure!(
        manager::digest(a, k).await? == source
            && manager::saved_checks(a, project, &source)?["runs"]
                .as_array()
                .context("Missing runs")?
                .iter()
                .any(|r| r["session_id"] == k && r["current"] == true),
        "Missing current project evidence"
    );
    finalize(
        &mut a.db.lock().unwrap(),
        k,
        &source,
        receipt.as_deref(),
        evidence,
    )?;
    agent::message(a, k, "system", evidence, &V::Null, &V::Null)?;
    Ok(())
}

async fn step(a: &App, k: &str) -> Result<()> {
    use supervisor::Decision;
    let s = a.one("sessions", k)?;
    let status = field(&s, "status")?;
    if status == "review" && a.jobs.lock().unwrap().contains(k) {
        return Ok(());
    }
    let inputs = if matches!(status, "paused" | "blocked") ||
        (status=="review" && !a.rows("select 1 from supervisor_config where session_id=? and (recipe='isolated-m0' or (grant_hash is not null and expires>=unixepoch()))",&[k])?.is_empty()) {
        manager::swift_inputs(a, field(&s, "project_id")?).await?
    } else {
        String::new()
    };
    let decision = {
        let mut db = a.db.lock().unwrap();
        let current: String =
            db.query_row("select status from sessions where id=?", [k], |r| r.get(0))?;
        if current != status {
            return Ok(());
        }
        supervisor::tick(&mut db, k, &inputs)?
    };
    match decision {
        Decision::Wait | Decision::Approval => {}
        Decision::Blocked => {
            let job = a
                .rows(
                    "select detail from supervisor_jobs where session_id=?",
                    &[k],
                )?
                .pop()
                .context("Job missing")?;
            supervisor::finish(&a.db.lock().unwrap(), k, "blocked", field(&job, "detail")?)?;
        }
        Decision::Resume => {
            agent::launch_checked(
                a.clone(),
                agent::Launch {
                    project: field(&s, "project_id")?,
                    endpoint: field(&s, "endpoint_id")?,
                    task: field(&s, "task")?,
                    parent: None,
                    goal: None,
                    mode: agent::Mode::Direct,
                    model: s["model_choice"].as_str(),
                    resume: Some(k),
                    work: None,
                    follow_up: None,
                },
                Some((status, &inputs)),
            )
            .await?;
        }
        Decision::Verify => verify(a, k, &s, &inputs).await?,
    }
    Ok(())
}

// One worker per supervised session, with a single dispatcher per profile.
pub async fn run(a: App) {
    let mut tasks = tokio::task::JoinSet::new();
    let mut running = std::collections::HashMap::<tokio::task::Id, String>::new();
    loop {
        while let Some(outcome) = tasks.try_join_next_with_id() {
            match outcome {
                Ok((id, _)) => {
                    running.remove(&id);
                }
                Err(e) => {
                    if let Some(k) = running.remove(&e.id()) {
                        let msg =
                            format!("Supervisor worker interrupted. Inspect before resuming: {e}");
                        let _ = supervisor::finish(&a.db.lock().unwrap(), &k, "blocked", &msg);
                        a.signal("update");
                    }
                }
            }
        }
        let jobs = supervisor::active(&a.db.lock().unwrap());
        match jobs {
            Ok(ids) => {
                for k in ids {
                    if running.values().any(|key| key == &k) {
                        continue;
                    }
                    let a = a.clone();
                    let key = k.clone();
                    let handle = tasks.spawn(async move {
                        if let Err(e) = step(&a, &k).await {
                            let msg = format!("{e:#}");
                            if let Err(err) =
                                supervisor::finish(&a.db.lock().unwrap(), &k, "blocked", &msg)
                            {
                                eprintln!("Supervisor {k}: {err}");
                            }
                            let _ = agent::message(
                                &a,
                                &k,
                                "system",
                                &format!("Supervisor blocked: {msg}"),
                                &V::Null,
                                &V::Null,
                            );
                        }
                    });
                    running.insert(handle.id(), key);
                }
            }
            Err(e) => eprintln!("Supervisor storage error: {e}"),
        }
        sleep(Duration::from_secs(1)).await;
    }
}

fn finalize(
    db: &mut Connection,
    k: &str,
    source: &str,
    path: Option<&str>,
    evidence: &str,
) -> Result<()> {
    let tx = db.transaction()?;
    ensure!(tx.execute("update supervisor_config set verified_hash=?2,evidence=?3 where session_id=?1 and exists(select 1 from sessions s join supervisor_jobs j on s.id=j.session_id where s.id=?1 and s.status='review' and j.state='monitored')",params![k,source,path])?==1,"Session left review");
    supervisor::finish(&tx, k, "verified", evidence)?;
    tx.commit()?;
    Ok(())
}

#[test]
fn cannot_finalize_after_leaving_review() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    db.execute_batch("create table sessions(id text primary key,status text); insert into sessions values('s','paused')")?;
    install(&db)?;
    db.execute_batch("insert into supervisor_jobs(session_id,state) values('s','monitored'); insert into supervisor_config(session_id,recipe) values('s','managed')")?;
    assert!(finalize(&mut db, "s", "hash", None, "proof").is_err());
    assert_eq!(supervisor::active(&db)?, vec!["s"]);
    db.execute_batch("update sessions set status='review'")?;
    finalize(&mut db, "s", "hash", None, "proof")?;
    assert!(supervisor::active(&db)?.is_empty());
    Ok(())
}
