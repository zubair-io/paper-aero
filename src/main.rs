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
mod changes;
mod mcp;
mod native;
use notify::Watcher;
mod agent;
mod bridge;
type App = Arc<Server>;
struct Server {
    dir: PathBuf,
    watcher: Mutex<notify::RecommendedWatcher>,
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
        .map(str::trim)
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
impl Server {
    fn rows(&self, sql: &str, args: &[&str]) -> Result<Vec<V>> {
        let db = self.db.lock().unwrap();
        let mut st = db.prepare(sql)?;
        let cols = st
            .column_names()
            .into_iter()
            .map(String::from)
            .collect::<Vec<_>>();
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
            result.push(o)
        }
        Ok(result)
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
        ([("content-type",mime_guess::from_path(name).first_or_octet_stream().to_string()),("content-security-policy","default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'".into())],a.data.into_owned()).into_response()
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
    let cwd = v["cwd"].as_str().unwrap_or("");
    match field(&v, "op")? {
        "state" => {
            return Ok(
                json!({"projects":a.rows("select * from projects order by name",&[])?,"endpoints":a.rows("select * from endpoints order by name",&[])?,"sessions":a.rows("select * from sessions order by rowid desc",&[])?,"audit":a.rows("select * from bridge_audit_logs order by rowid desc limit 500",&[])?,"messages":a.rows("select * from messages where session_id=? order by rowid",&[key])?}),
            );
        }
        "project" => {
            let p = Path::new(field(&v, "path")?).canonicalize()?;
            let home = PathBuf::from(env::var("HOME")?);
            ensure!(
                p.is_dir()
                    && !home.starts_with(&p)
                    && !a.dir.starts_with(&p)
                    && !p.starts_with(&a.dir)
                    && !p.to_string_lossy().contains([':', ',', '\n']),
                "Choose a project directory"
            );
            let k = id();
            a.change("insert into projects(id,name,root_path,safety_mode,created_at)values(?,?,?,'strict',unixepoch())",params![k,p.file_name().unwrap().to_string_lossy(),p.to_str().context("Invalid path")?])?;
            let _ = a
                .watcher
                .lock()
                .unwrap()
                .watch(&p, notify::RecursiveMode::Recursive);
            return Ok(json!(k));
        }
        "endpoint" => {
            let url = reqwest::Url::parse(field(&v, "url")?)?;
            ensure!(
                url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && (url.scheme() == "https"
                        || (url.scheme() == "http"
                            && matches!(
                                url.host_str(),
                                Some("localhost" | "127.0.0.1" | "[::1]")
                            ))),
                "Use HTTPS or local HTTP without credentials"
            );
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
            if let Some(key) = secret {
                security_framework::passwords::set_generic_password(
                    &service,
                    "api",
                    key.as_bytes(),
                )?;
            }
            a.change(
                "insert into endpoints values(?,?,?,?,?,?,unixepoch())",
                params![
                    k,
                    field(&v, "name")?,
                    url.as_str().trim_end_matches('/'),
                    secret.map(|_| service),
                    field(&v, "model")?,
                    rates.to_string()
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
            a.change("update projects set safety_mode=?,validator_endpoint_id=?,validator_model=(select default_model from endpoints where id=?) where id=?",params![mode,checker,checker,key])?;
        }
        "folder" => {
            let p = a.one("projects", key)?;
            let root = Path::new(field(&p, "root_path")?);
            let mut folders = fs::read_dir(scope(root, cwd)?)?
                .flatten()
                .filter(|d| d.file_type().is_ok_and(|f| f.is_dir()))
                .filter_map(|d| d.file_name().into_string().ok())
                .filter(|s| !s.starts_with('.') && s != "node_modules" && s != "target")
                .collect::<Vec<_>>();
            folders.sort();
            let root = root.to_owned();
            let (status, diff) = tokio::task::spawn_blocking(move || changes::read(&root))
                .await?
                .unwrap_or_else(|_| ("Git changes unavailable".into(), String::new()));
            return Ok(
                json!({"folders":folders,"diff":diff.chars().take(100000).collect::<String>(),"status":status}),
            );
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
        "start" => {
            return agent::launch(
                a,
                key,
                field(&v, "endpoint")?,
                cwd,
                field(&v, "task")?,
                None,
            );
        }
        "stop" => agent::stop(&a, key)?,
        "decide" => {
            ensure!(a.change("update bridge_audit_logs set human_decision=? where id=? and verdict='ASK_HUMAN' and human_decision is null",params![if v["allow"]==true{"APPROVED"}else{"REJECTED"},key])?==1,"Already resolved");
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
    db.execute_batch("update sessions set status='failed',error='Daemon restarted' where status in ('running','waiting_approval'); update bridge_audit_logs set human_decision='REJECTED' where verdict='ASK_HUMAN' and human_decision is null;")?;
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
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if res.is_ok() {
            let _ = events.send("files".into());
        }
    })?;
    for path in db
        .prepare("select root_path from projects")?
        .query_map([], |r| r.get::<_, String>(0))?
        .flatten()
    {
        let _ = watcher.watch(Path::new(&path), notify::RecursiveMode::Recursive);
    }
    let server = Arc::new(Server {
        dir,
        watcher: Mutex::new(watcher),
        db: Mutex::new(db),
        token: id(),
        origin,
        updates,
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(300))
            .build()?,
    });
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
    } else if let Err(e) = native::serve(server.clone()).await {
        eprintln!("{e}")
    }
    let active = server.rows(
        "select id from sessions where status in ('running','waiting_approval')",
        &[],
    )?;
    for row in &active {
        agent::stop(&server, field(row, "id")?)?;
    }
    if !active.is_empty() {
        sleep(Duration::from_secs(2)).await;
    }
    for row in &active {
        let _ = Command::new("container")
            .args(["delete", "-f", &format!("paper-{}", field(row, "id")?)])
            .output()
            .await;
    }
    Ok(())
}
