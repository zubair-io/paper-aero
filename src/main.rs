use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    extract::{State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{Connection, params};
use serde_json::{Value as V, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    process::Command,
    time::{sleep, timeout},
};
mod agent_tools;
mod changes;
mod external;
mod folders;
mod login;
mod mcp;
mod meter;
mod native;
mod planner;
mod pricing;
mod progress;
mod providers;
mod recheck;
mod recovery;
mod repair;
mod retry;
mod supervisor;
mod supervisor_host;
use notify::Watcher;
mod agent;
mod autonomous;
mod bridge;
mod coordinator;
mod device;
mod extract;
mod fixture;
mod followup;
mod goals;
mod graph;
mod home;
mod isolated_m0;
mod isolation;
mod land;
mod lines;
mod mac;
mod manager;
mod merge;
mod merge_request;
mod milestones;
mod operations;
mod recipe;
mod resource_policy;
mod sources;
mod team;
mod viewer;
mod visual;
mod work;
type App = Arc<Server>;
struct Server {
    jobs: Mutex<std::collections::HashSet<String>>,
    switching: tokio::sync::Mutex<()>,
    runners: tokio::sync::watch::Sender<()>,
    dir: PathBuf,
    watcher: Mutex<notify::RecommendedWatcher>,
    watched: Mutex<std::collections::HashSet<PathBuf>>,
    db: Mutex<Connection>,
    token: String,
    origin: String,
    updates: tokio::sync::broadcast::Sender<String>,
    client: reqwest::Client,
}
fn id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
fn field<'a>(v: &'a V, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .map(|s| match k {
            "path" | "root_path" | "mount" => s,
            _ => s.trim(),
        })
        .filter(|s| !s.is_empty())
        .with_context(|| format!("Enter {k}"))
}
fn scope(root: &Path, cwd: &str) -> Result<PathBuf> {
    ensure!(
        !Path::new(cwd).is_absolute()
            && Path::new(cwd)
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_))),
        "Invalid folder"
    );
    let p = root.join(cwd).canonicalize()?;
    ensure!(p.starts_with(root) && p.is_dir(), "Folder outside project");
    Ok(p)
}
fn query(db: &Connection, sql: &str, args: &[&str]) -> Result<Vec<V>> {
    let mut st = db.prepare(sql)?;
    let cols: Vec<String> = st.column_names().into_iter().map(String::from).collect();
    let mut result = vec![];
    let mut r = st.query(rusqlite::params_from_iter(args))?;
    while let Some(row) = r.next()? {
        let mut o = json!({});
        for (i, k) in cols.iter().enumerate() {
            use rusqlite::types::ValueRef::*;
            o[k] = match row.get_ref(i)? {
                Text(t) => json!(String::from_utf8_lossy(t)),
                Integer(n) => json!(n),
                Real(x) => json!(x),
                _ => V::Null,
            };
        }
        result.push(o);
    }
    Ok(result)
}

impl Server {
    fn rows(&self, sql: &str, args: &[&str]) -> Result<Vec<V>> {
        let db = self.db.lock().unwrap();
        query(&db, sql, args)
    }
    fn one(&self, table: &str, key: &str) -> Result<V> {
        self.rows(&format!("select * from {table} where id=?"), &[key])?
            .pop()
            .context("Record unavailable")
    }
    fn change(&self, sql: &str, args: impl rusqlite::Params) -> Result<usize> {
        let n = self.db.lock().unwrap().execute(sql, args)?;
        self.signal("update");
        Ok(n)
    }
    fn signal(&self, s: &str) {
        let _ = self.updates.send(s.into());
    }
}
#[derive(rust_embed::RustEmbed)]
#[folder = "web/dist"]
struct Assets;
async fn asset(uri: Uri) -> Response {
    let name = uri.path().trim_start_matches('/');
    let name = if name.is_empty() { "index.html" } else { name };
    if let Some(a) = Assets::get(name) {
        ([("content-type",mime_guess::from_path(name).first_or_octet_stream().to_string()),("content-security-policy","default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'".into())],a.data.into_owned()).into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    }
}
async fn ws(State(a): State<App>, h: HeaderMap, w: WebSocketUpgrade) -> Response {
    if h.get("origin").and_then(|s| s.to_str().ok()) != Some(&a.origin)
        || h.get("sec-websocket-protocol")
            .and_then(|s| s.to_str().ok())
            != Some(&a.token)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut rx = a.updates.subscribe();
    w.protocols([a.token.clone()]).on_upgrade(move |mut sock|async move{
 use axum::extract::ws::Message;
 loop{tokio::select!{r=rx.recv()=>{if sock.send(Message::Text(r.unwrap_or("update".into()).into())).await.is_err(){break}},r=sock.recv()=>if !matches!(r,Some(Ok(Message::Pong(_)))){break}}}
 })
}
async fn api(State(a): State<App>, h: HeaderMap, Json(v): Json<V>) -> Response {
    if h.get("authorization").and_then(|s| s.to_str().ok()) != Some(&format!("Bearer {}", a.token))
        || h.get("origin").is_some_and(|o| o != a.origin.as_str())
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    match action(a, v).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":e.to_string()})),
        )
            .into_response(),
    }
}
async fn action(a: App, v: V) -> Result<V> {
    let key = v["id"].as_str().unwrap_or("");

    if matches!(v["op"].as_str(), Some("chat" | "restart" | "switch"))
        && !a
            .rows("select 1 from coordination where session=?", &[key])?
            .is_empty()
    {
        bail!(
            "This is an isolated coordination record. Use the project conversation to request another run."
        )
    }
    match field(&v, "op")? {
        "reassessSupervisor" | "supervise" | "supervision" | "supervisorGrant" => {
            return supervisor_host::request(&a, key, &v).await;
        }
        "mcp" => return mcp::settings(&a, &v).await,
        "spend" => return meter::report(&a, key, &v["days"]),
        "setRates" => meter::save(&a, &v)?,
        "draftManager" => return planner::action(&a, key, &v).await,
        "state" => {
            return Ok(
                json!({"delegates":a.rows("select project_id,endpoint_id,model,name from project_models join endpoints on endpoints.id=endpoint_id where disabled=0",&[])?,"folders":a.rows("select project_id,path,mount,writable from project_folders order by rowid",&[])?,"projects":a.rows("select * from projects order by name",&[])?,"chatgpt":a.rows("select active from chatgpt",&[])?[0]["active"],"endpoints":a.rows("select * from endpoints where disabled=0 and (kind!='chatgpt' or (select active from chatgpt)=1) order by name",&[])?,"sessions":a.rows("select s.*,(select round from review_cycles where session_id=s.id order by round desc limit 1) as repair_round,(select verified_digest is null from review_cycles where session_id=s.id order by round desc limit 1) as awaiting_recheck,(select count(*) from model_usage where session_id=s.id and usd is null) as unpriced,g.check_cmd,g.required_mac,g.review as goal_review,(select version from manager_runs where session_id=s.id) as manager_version,p.version as plan_version,g.steps,g.attempts,g.evidence,p.stages,p.stage,p.spent_ms,p.time_limit_ms,p.wait_ms,p.allowance,(select result from goal_checks where session_id=s.id order by rowid desc limit 1) as verification from sessions s left join goals g on g.session_id=s.id left join goal_plans p on p.session_id=s.id order by s.rowid desc",&[])?,"audit":a.rows("select b.*,o.status as operation_status from bridge_audit_logs b left join operations o on b.id=o.id order by b.rowid desc limit 500",&[])?,"messages":a.rows("select * from messages where session_id=? order by rowid",&[key])?}),
            );
        }
        "delegate" => {
            let endpoint = field(&v, "endpoint")?;
            let model = field(&v, "model")?;
            if v["allow"] == true {
                let e = a.one("endpoints", endpoint)?;
                ensure!(
                    e["disabled"] == 0 && team::DELEGATABLE_KINDS.contains(&field(&e, "kind")?),
                    "Select a connected direct provider"
                );
                ensure!(
                    model == field(&e, "default_model")?
                        || providers::catalog(&a, endpoint)
                            .await?
                            .as_array()
                            .is_some_and(|list| list.iter().any(|m| m["slug"] == model)),
                    "Refresh the provider catalog and select a listed model"
                );
                a.change("insert or ignore into project_models(project_id,endpoint_id,model) values(?,?,?)",params![key,endpoint,model])?;
            } else {
                a.change(
                    "delete from project_models where project_id=? and endpoint_id=? and model=?",
                    params![key, endpoint, model],
                )?;
            }
        }
        "project" => return folders::save(&a, &v, true),
        "saveFolders" => return folders::save(&a, &v, false),
        "pickFolders" => return folders::pick(v["multiple"] == true).await,
        "discover" => return Ok(providers::discover(&a).await),
        "connect" => {
            login::connect(&a).await?;
        }
        "signout" => {
            login::disconnect(&a).await?;
        }
        "models" => return providers::models(&a, "chatgpt", &v).await,
        "endpointModels" => {
            let kind = field(&v, "kind")?;
            ensure!(
                matches!(kind, "compatible" | "openai" | "anthropic"),
                "Choose an API provider"
            );
            return providers::models(&a, kind, &v).await;
        }
        "usage" => {
            Command::new("/usr/bin/open")
                .arg("https://chatgpt.com/settings/usage")
                .status()
                .await?;
        }
        "remove" => {
            let e = a.one("endpoints", key)?;
            ensure!(a.rows("select id from sessions where endpoint_id=? and status in ('running','waiting_approval')",&[key])?.is_empty(),"Stop sessions using this connection first");
            ensure!(
                a.rows(
                    "select id from projects where validator_endpoint_id=?",
                    &[key]
                )?
                .is_empty(),
                "Change the checker model first"
            );
            if let Some(name) = e["keychain_service"].as_str() {
                security_framework::passwords::delete_generic_password(name, "api")?;
            }
            a.change(
                "update endpoints set disabled=1,keychain_service=null where id=?",
                [key],
            )?;
        }
        "endpoint" => {
            let kind = v["kind"].as_str().unwrap_or("compatible");
            let model = field(&v, "model")?;
            let name = field(&v, "name")?;
            let address = match kind {
                "compatible" => field(&v, "url")?,
                "openai" => "https://api.openai.com/v1",
                "ollama" => "http://127.0.0.1:11434/v1",
                "chatgpt" => {
                    ensure!(
                        a.rows("select active from chatgpt", &[])?[0]["active"] == 1,
                        "Sign in to ChatGPT first"
                    );
                    "https://api.openai.com/v1/responses"
                }
                "anthropic" => "https://api.anthropic.com/v1/messages",
                "apple" => "local://apple",
                k if providers::external(k) => {
                    ensure!(providers::program(k).is_some(), "CLI not installed");
                    "local://agent"
                }
                _ => bail!("Unknown provider"),
            };
            let url = providers::endpoint_url(address, kind != "compatible")?;
            let rates = &v["prices"];
            ensure!(
                rates.as_array().is_some_and(
                    |p| p.len() == 3 && p.iter().all(|n| n.as_f64().is_some_and(|f| f >= 0.))
                ),
                "Enter input, cached and output rates"
            );
            let k = id();
            let service = format!("paper.aero.{k}");
            let secret = v["secret"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            ensure!(
                secret.is_some() || !matches!(kind, "openai" | "anthropic"),
                "Enter an API key"
            );
            ensure!(
                secret.is_none() || matches!(kind, "compatible" | "openai" | "anthropic"),
                "No API key needed"
            );
            if let Some(key) = secret {
                security_framework::passwords::set_generic_password(
                    &service,
                    "api",
                    key.as_bytes(),
                )?;
            }
            a.change(
                "insert into endpoints(id,name,base_url,keychain_service,default_model,models_json,created_at,kind) values(?,?,?,?,?,?,unixepoch(),?)",
                params![
                    k,
                    name,
                    url.as_str().trim_end_matches('/'),
                    secret.map(|_| service),
                    model,
                    rates.to_string(),kind
                ],
            )?;
            return Ok(json!(k));
        }
        "policy" => {
            let mode = field(&v, "mode")?;
            ensure!(
                matches!(mode, "strict" | "balanced" | "trusted"),
                "Invalid mode"
            );
            let checker = v["checker"].as_str().filter(|s| !s.is_empty());
            if let Some(c) = checker {
                let e = a.one("endpoints", c)?;
                ensure!(
                    e["disabled"] == 0
                        && matches!(e["kind"].as_str(), Some("compatible" | "openai" | "ollama")),
                    "Select a Chat Completions checker"
                );
            }
            a.change("update projects set safety_mode=?,validator_endpoint_id=?,validator_model=(select default_model from endpoints where id=?) where id=?",params![mode,checker,checker,key])?;
        }
        "folder" => {
            let project = key.to_owned();
            return tokio::task::spawn_blocking(move || changes::project(&a, &project)).await?;
        }
        "host" => {
            let mut o = json!({});
            for (k, bin, args) in [
                (
                    "Sandbox",
                    "container",
                    vec!["image", "inspect", "paperaero:local"],
                ),
                ("GitHub", "gh", vec!["auth", "status"]),
                ("GitLab", "glab", vec!["auth", "status"]),
                ("Xcode", "xcodebuild", vec!["-version"]),
            ] {
                o[k] = json!(
                    matches!(timeout(Duration::from_secs(5),Command::new(bin).args(args).kill_on_drop(true).output()).await,Ok(Ok(r))if r.status.success())
                )
            }
            return Ok(o);
        }
        "catalog" => return providers::catalog(&a, key).await,
        "reviewSnapshot" => return recheck::review(&a, key, &v).await,
        "recordRecheck" => {
            ensure!(
                a.origin.is_empty(),
                "Only the local verifier can record a recheck"
            );
            let hash = manager::digest(&a, key).await?;
            let evidence = field(&v, "evidence")?;
            ensure!(
                v["digest"] == hash
                    && v["passed"] == true
                    && evidence.len() <= 8192
                    && !evidence.trim().is_empty(),
                "Missing or stale verifier evidence"
            );
            ensure!(a.change("update review_cycles set verified_digest=?2,evidence=?3 where session_id=?1 and round=?4 and verified_digest is null and before_digest!=?2 and round=(select max(round) from review_cycles where session_id=?1) and exists(select 1 from sessions where id=?1 and status='review')",params![key,hash,evidence,v["round"].as_i64()])?==1,"No matching review round");
            agent::message(&a, key, "system", evidence, &V::Null, &V::Null)?;
        }
        "chat" | "repairFindings" => {
            if v["op"] == "repairFindings" {
                ensure!(a.origin.is_empty(), "Expected a local verifier");
            }
            let text = field(&v, "text")?;
            ensure!(text.len() <= 128 * 1024, "Message exceeds 128 KiB");
            let s = a.one("sessions", key)?;
            let endpoint = field(&v, "endpoint")?;
            ensure!(
                s["parent_session_id"].is_null()
                    && s["project_id"] == v["project"]
                    && s["endpoint_id"] == endpoint
                    && s["model"] == v["currentModel"],
                "Session changed. Check the current model before sending."
            );
            let ep = a.one("endpoints", endpoint)?;
            let mode = if !providers::external(field(&ep, "kind")?) {
                agent::Mode::Direct
            } else if field(&s, "model")?.ends_with(" · Review") {
                agent::Mode::Review
            } else {
                ensure!(
                    field(&s, "model")?.ends_with(" · Code"),
                    "Choose and confirm an agent mode first"
                );
                agent::Mode::Code
            };
            return agent::launch(
                a,
                agent::Launch {
                    project: field(&s, "project_id")?,
                    endpoint,
                    task: field(&s, "task")?,
                    parent: None,
                    goal: v.get("goal").filter(|g| !g.is_null()),
                    mode,
                    model: s["model_choice"].as_str(),
                    resume: Some(key),
                    work: None,
                    follow_up: Some((
                        text,
                        field(&s, "model")?,
                        if v["op"] == "repairFindings" {
                            Some(field(&v, "digest")?)
                        } else {
                            None
                        },
                    )),
                },
            )
            .await;
        }
        "start" | "restart" => {
            let ep = a.one("endpoints", field(&v, "endpoint")?)?;
            let mode = if providers::external(field(&ep, "kind")?) {
                match (v["confirmCode"] == true, v["confirmReview"] == true) {
                    (true, false) => agent::Mode::Code,
                    (false, true) => agent::Mode::Review,
                    _ => bail!("Confirm either coding or review for this agent"),
                }
            } else {
                agent::Mode::Direct
            };
            let previous = if v["op"] == "restart" {
                Some(a.one("sessions", key)?)
            } else {
                None
            };
            let (project, task) = if let Some(s) = &previous {
                (field(s, "project_id")?, field(s, "task")?)
            } else {
                (key, field(&v, "task")?)
            };
            return agent::launch(
                a,
                agent::Launch {
                    project,
                    endpoint: field(&v, "endpoint")?,
                    task,
                    parent: None,
                    goal: v.get("goal").filter(|g| !g.is_null()),
                    mode,
                    model: v["model"].as_str(),
                    resume: previous.as_ref().map(|_| key),
                    work: v
                        .get("work")
                        .map(|n| n.as_i64().context("Invalid work number"))
                        .transpose()?,
                    follow_up: None,
                },
            )
            .await;
        }
        "draftGoal" => return milestones::draft(&a, &v).await,
        "extendGoal" => {
            ensure!(a.change("update goal_plans set
                 allowance=allowance+case when (select steps from goals where session_id=?1)>=allowance then 60 else 0 end,
                 time_limit_ms=time_limit_ms+case when spent_ms>=time_limit_ms then 3600000 else 0 end
                 where session_id=?1 and exists(select 1 from sessions where id=?1 and status='paused')
                 and (spent_ms>=time_limit_ms or (select steps from goals where session_id=?1)>=allowance)",[key])?==1,"Only exhausted budgets on paused goals can be extended.");
            agent::message(
                &a,
                key,
                "system",
                "Operator extended the goal budget.",
                &V::Null,
                &V::Null,
            )?;
        }
        "checks" => {
            return Ok(json!(a.rows(
                "select * from goal_checks where session_id=? order by rowid",
                &[key]
            )?));
        }
        "operations" => return Ok(json!(operations::history(&a, key)?)),
        "goalGraph" => return graph::view(&a, key, field(&v, "project")?),
        "workList" => {
            let mut result = work::list(&a, key)?;
            if v["preferences"] == true {
                let rows=a.rows("select endpoint from project_coordinator c join endpoints e on e.id=c.endpoint where project=? and e.disabled=0",&[key])?;
                result["endpoint"] = rows
                    .first()
                    .map(|r| r["endpoint"].clone())
                    .unwrap_or(V::Null);
            }
            return Ok(result);
        }
        "workProvider" => return work::provider(&a, key, &v),
        "workTrack" => return work::track(&a.db.lock().unwrap(), key, &v),
        "workUpdate" => return work::update(&a.db.lock().unwrap(), key, &v),
        "workAsk" => return work::ask(&a, key, &v).await,
        "coordinate" => return autonomous::start(&a, &v),
        "coordinationFolder" => return autonomous::reveal(&a, key, field(&v, "session")?).await,
        "homeFeed" => return home::feed(&a, key),
        "homeSay" => return home::say(&a, key, field(&v, "text")?),
        "landPreview" => return land::preview(&a, key, field(&v, "project")?).await,
        "landGoal" => {
            return land::land(&a, key, field(&v, "project")?, field(&v, "digest")?).await;
        }
        "visualShot" => return visual::shot(&a, key, field(&v, "project")?, field(&v, "size")?),
        "simulatorShot" => {
            use base64::Engine;
            let log = a.one("bridge_audit_logs", key)?;
            ensure!(
                log["binary"] == "paper-mac"
                    && log["exit_code"] == 0
                    && key.len() == 32
                    && key.bytes().all(|b| b.is_ascii_hexdigit()),
                "No simulator evidence"
            );
            let bytes = fs::read(a.dir.join(format!("{key}.png")))?;
            return Ok(json!(format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(bytes)
            )));
        }
        "acknowledgeInterruption" => {
            ensure!(a.change("update operations set status='reviewed',updated_at=unixepoch() where id=? and status='interrupted' and exists(select 1 from sessions where id=operations.session_id and status not in ('running','waiting_approval'))",[key])?==1,"Review interrupted operations while the session is inactive");
        }
        "manager" | "saveManager" => {
            let digest = manager::project_digest(&a, key).await?;
            if v["op"] == "saveManager" {
                manager::save(&a, key, &v)?;
            }
            return manager::view(&a, key, &digest);
        }
        "acknowledgeGoal" => {
            ensure!(a.change("update sessions set status='acknowledged' where id=? and status='review' and exists(select 1 from manager_runs where session_id=sessions.id)",[key])?==1,"No pending managed review");
            agent::message(
                &a,
                key,
                "system",
                "Review dismissed without accepting the project goal.",
                &V::Null,
                &V::Null,
            )?;
        }
        "acceptGoal" => {
            let linked = manager::linked(&a, key)?;
            let revision = if linked {
                let session = a.one("sessions", key)?;
                let project = field(&session, "project_id")?;
                let hash = manager::project_digest(&a, project).await?;
                ensure!(
                    !recheck::pending(&a, key, &hash)?,
                    "Review findings require fresh independent verification"
                );
                ensure!(a.rows("select 1 from supervisor_config c join supervisor_jobs j using(session_id) where c.session_id=? and (j.state!='verified' or coalesce(c.verified_hash,'')!=?)",&[key,&hash])?.is_empty(),"Supervisor requires fresh verification");
                viewer::require_pass(&a, key, &hash)?;
                let board = manager::view(&a, project, &hash)?;
                ensure!(
                    board["runs"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|r| r["session_id"] == key && r["current"] == true),
                    "Project or goal changed. Run the current project goal before accepting."
                );
                board["version"].as_i64()
            } else {
                milestones::require_fresh(&a, key)?;
                None
            };
            // Seal what is accepted, then confirm it is still what was verified.
            land::seal(&a, key)?;
            if !linked {
                milestones::require_fresh(&a, key)?;
            }
            ensure!(a.change("update sessions set status=case when (select result from goal_checks where session_id=sessions.id order by rowid desc limit 1)='finding' then 'finding' else 'completed' end where id=?1 and status='review' and exists(select 1 from goals where session_id=sessions.id and result='review') and (?2 is null or ?2=(select max(version) from manager_versions where project_id=sessions.project_id) and id=(select session_id from manager_runs where project_id=sessions.project_id order by rowid desc limit 1) and 1=(select version from goal_plans where session_id=sessions.id))",params![key,revision])?==1,"Goal is not awaiting review");
            agent::message(
                &a,
                key,
                "system",
                "Accepted by the operator.",
                &V::Null,
                &V::Null,
            )?;
        }
        "verifyViewer" => return viewer::verify(&a, key, &v).await,
        "stop" => agent::stop(&a, key)?,
        "decide" => {
            if v["allow"] == true && (v["retry"] == true || v["viewer"].is_object()) {
                let mut db = a.db.lock().unwrap();
                let tx = db.transaction()?;
                ensure!(
                    tx.execute(
                        "update bridge_audit_logs set human_decision='APPROVED' where id=? and verdict='ASK_HUMAN' and human_decision is null and binary='swift' and args_json=? and relative_cwd='' and session_id in (select id from sessions where status='waiting_approval')",
                        params![key, json!(["test"]).to_string()],
                    )? == 1,
                    "Not a pending Swift test"
                );
                if v["retry"] == true {
                    tx.execute(
                        "insert into swift_retry(audit_id,expires) values(?,unixepoch()+300)",
                        [key],
                    )?;
                }
                if v["viewer"].is_object() {
                    let w = &v["viewer"];
                    ensure!(
                        v["retry"] != true,
                        "Viewer verification is mutually exclusive with retry"
                    );
                    ensure!(w["confirm"] == true, "Viewer verification requires confirm");
                    let ok_path = |name: &str, exec: bool| -> Result<(), anyhow::Error> {
                        let f = w[name].as_str().unwrap_or("");
                        ensure!(
                            !f.is_empty() && f.len() <= 512,
                            "Viewer {} must be a nonempty path of at most 512 bytes",
                            name
                        );
                        ensure!(
                            !f.starts_with('/'),
                            "Viewer {} must be a relative path",
                            name
                        );
                        ensure!(
                            std::path::Path::new(f)
                                .components()
                                .all(|c| matches!(c, std::path::Component::Normal(_))),
                            "Viewer {} must contain only NORMAL components",
                            name
                        );
                        if exec {
                            ensure!(
                                f.starts_with(".build/"),
                                "Executable must start with .build/"
                            );
                        }
                        Ok(())
                    };
                    ok_path("executable", true)?;
                    ok_path("sample", false)?;
                    ok_path("reference", false)?;
                    tx.execute(
                        "insert into viewer_grant(audit_id,config,expires) values(?,?,unixepoch()+300)",
                        params![key, w.to_string()],
                    )?;
                }
                tx.commit()?;
            } else {
                operations::decide(&a, key, v["allow"] == true)?;
            }
        }
        _ => bail!("Unknown operation"),
    }
    Ok(V::Null)
}
async fn git(root: &Path, args: &[&str]) -> Result<String> {
    let out = timeout(
        Duration::from_secs(12),
        Command::new("/usr/bin/git")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .current_dir(root)
            .args([
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "diff.external=",
            ])
            .args(args)
            .kill_on_drop(true)
            .output(),
    )
    .await??;
    ensure!(out.status.success(), "Git operation failed");
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}
#[tokio::main]
async fn main() -> Result<()> {
    if env::args().nth(1).as_deref() == Some("--agent-tools") {
        return agent_tools::proxy();
    }
    use std::os::unix::fs::PermissionsExt;
    let dir = env::var_os("PAPER_HOME")
        .map(PathBuf::from)
        .unwrap_or(PathBuf::from(env::var("HOME")?).join(".paperaero"));
    fs::create_dir_all(&dir)?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    let lock = fs::File::create(dir.join("daemon.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock).context("Paper Aero is already running")?;
    let db = Connection::open(dir.join("state.db"))?;
    db.execute_batch("pragma journal_mode=WAL;pragma foreign_keys=ON;")?;
    db.execute_batch(include_str!("schema.sql"))?;
    if !db
        .prepare("select * from endpoints")?
        .column_names()
        .contains(&"kind")
    {
        db.execute_batch("begin immediate; alter table endpoints add column kind text not null default 'compatible'; alter table endpoints add column disabled integer not null default 0; commit;")?;
    }
    if !db
        .prepare("select * from sessions")?
        .column_names()
        .contains(&"model_choice")
    {
        db.execute_batch("alter table sessions add column model_choice text")?;
    }
    if !db
        .prepare("select * from messages")?
        .column_names()
        .contains(&"author")
    {
        db.execute_batch("alter table messages add column author text")?;
    }
    if !db
        .prepare("select * from sessions")?
        .column_names()
        .contains(&"run_started")
    {
        db.execute_batch("alter table sessions add column run_started integer")?;
    }
    if !db
        .prepare("select * from line_merges")?
        .column_names()
        .contains(&"applied")
    {
        db.execute_batch("begin immediate; alter table line_merges add column applied integer; alter table line_merges add column apply_error text; commit;")?;
    }
    db.execute(
        "insert or ignore into chatgpt(slot,host) values(1,?)",
        [format!("urn:uuid:{}", uuid::Uuid::new_v4())],
    )?;
    if !db
        .prepare("select * from goal_plans")?
        .column_names()
        .contains(&"time_limit_ms")
    {
        db.execute_batch(
            "alter table goal_plans add column time_limit_ms integer not null default 3600000",
        )?;
    }
    // Upgrade earlier single-check goals without trusting unversioned evidence.
    // Charge the last recorded elapsed time on a crash, excluding offline time.
    db.execute_batch("begin immediate;
        update manager_repairs set phase='interrupted' where phase in ('coding','reviewing');
        insert or ignore into goal_plans(session_id, stages)
        select session_id,json_array(json_object('title','Complete the original objective','mac',required_mac,'check',check_cmd)) from goals;
        update goal_plans set spent_ms=spent_ms+(select max(0,elapsed_ms) from sessions where id=goal_plans.session_id)
        where session_id in (select id from sessions where status in ('running','waiting_approval'));
    ")?;
    supervisor_host::install(&db)?;
    recovery::install(&db)?;
    operations::recover(&db)?;
    db.execute("update coordination set phase='blocked', detail='Engine interrupted. Inspect saved evidence before retrying.' where phase in ('planning','coding','verifying','repairing','queued','written')",[])?;
    db.execute_batch("commit")?;
    let pipe = env::args().nth(1).as_deref() == Some("--stdio");
    let listener = if pipe {
        None
    } else {
        Some(
            tokio::net::TcpListener::bind((
                "127.0.0.1",
                env::var("PAPER_PORT")
                    .unwrap_or("0".into())
                    .parse::<u16>()?,
            ))
            .await?,
        )
    };
    let origin = if let Some(l) = &listener {
        format!("http://{}", l.local_addr()?)
    } else {
        String::new()
    };
    let updates = tokio::sync::broadcast::channel(128).0;
    let events = updates.clone();
    let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if res.is_ok() {
            let _ = events.send("files".into());
        }
    })?;
    let server = Arc::new(Server {
        jobs: Default::default(),
        switching: Default::default(),
        runners: tokio::sync::watch::channel(()).0,
        dir,
        watcher: Mutex::new(watcher),
        watched: Default::default(),
        db: Mutex::new(db),
        token: id(),
        origin,
        updates,
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(300))
            .build()?,
    });
    folders::sync_watches(&server)?;
    if let Some(listener) = listener {
        println!("{}/#{}", server.origin, server.token);
        if env::var_os("PAPER_OPEN").is_some() {
            Command::new("/usr/bin/open")
                .arg(format!("{}/#{}", server.origin, server.token))
                .status()
                .await?;
        }
        axum::serve(
            listener,
            Router::new()
                .route("/api", post(api))
                .route("/events", get(ws))
                .fallback(asset)
                .with_state(server.clone()),
        )
        .with_graceful_shutdown(async {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
            tokio::select! {_=tokio::signal::ctrl_c()=>{},_=term.recv()=>{}}
        })
        .await?;
    } else {
        let worker = tokio::spawn(supervisor_host::run(server.clone()));
        if let Err(e) = native::serve(server.clone()).await {
            eprintln!("{e}")
        }
        worker.abort();
        let _ = worker.await;
    }
    let active = server.rows(
        "select id from sessions where status in ('running','waiting_approval')",
        &[],
    )?;
    for row in &active {
        agent::stop(&server, field(row, "id")?)?;
    }
    // Stop marks a session killed before its asynchronous VM cleanup finishes.
    // Wait for those runners even if the active query was already empty.
    let _ = timeout(Duration::from_secs(6), server.runners.closed()).await;
    for row in &active {
        let _ = Command::new("container")
            .args(["delete", "-f", &format!("paper-{}", field(row, "id")?)])
            .output()
            .await;
    }
    Ok(())
}
