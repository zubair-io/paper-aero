use super::*;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
};
pub struct Guest<'a> {
    pub a: &'a App,
    pub k: &'a str,
    pub name: &'a str,
    pub cwd: &'a str,
}
impl Guest<'_> {
    pub async fn execute(&self, command: &str, params: &V) -> Result<String> {
        goals::charge(self.a, self.k)?;
        self.execute_charged(command, params).await
    }
    pub(super) async fn execute_charged(&self, command: &str, params: &V) -> Result<String> {
        let sec = params["timeout_sec"].as_u64().unwrap_or(120).clamp(1, 600);
        let sec = if command.contains("paper-mac ") {
            600
        } else {
            sec
        };
        let goal = goals::get(self.a, self.k)?;
        // Keep the original command in the transcript. A successful log filter
        // must not hide a failed producer from the next model turn.
        let script = if goal.is_some() {
            format!("set -o pipefail\nexport CARGO_NET_OFFLINE=true\n{command}")
        } else {
            command.to_owned()
        };
        // Shell filters or a trailing echo can erase the result of a reviewed build.
        // Scope receipts to this command, including paper-mac invoked via scripts.
        let since = if goal.is_some() {
            Some(
                self.a.rows(
                    "select coalesce(max(rowid),0) as mark from operations where session_id=?",
                    &[self.k],
                )?[0]["mark"]
                    .to_string(),
            )
        } else {
            None
        };
        let (mut body, code) = self.shell(&script, sec).await?;
        let mut receipts = String::new();
        if let Some(mark) = since {
            for op in self.a.rows(
                "select id,status from operations where session_id=? and rowid>? order by rowid",
                &[self.k, &mark],
            )? {
                let status = field(&op, "status")?;
                let note = match status {
                    "expired" => "Approval expired. No build ran. Request fresh approval.",
                    "declined" => "Permission denied. Do not retry this operation.",
                    "succeeded" => "Check milestone evidence before claiming completion.",
                    _ => "No verified success. Check the operation log.",
                };
                receipts.push_str(&format!(
                    "\nRunner: Mac operation {} {status}. {note}",
                    field(&op, "id")?
                ));
            }
            body.push_str(&receipts);
        }
        if code != 0
            && command.contains("cargo")
            && !command.contains("paper-mac")
            && let Some(g) = goal.as_ref()
            && [
                "offline mode",
                "--offline",
                "Could not resolve host",
                "failed to download",
                "Unable to update",
            ]
            .iter()
            .any(|s| body.contains(s))
        {
            body.push_str("\nRunner: The VM has no network. Missing dependencies here do not prove that the project cannot build. ");
            body.push_str(match g["required_mac"].as_str(){
                Some("ios-static")=>"From the Cargo workspace request paper-mac ios-static PACKAGE path/to/main.m [fixture-folder]. The reviewed Mac recipe resolves dependencies, builds and launches. Do not rewrite pinned dependencies solely for the VM.",
                Some("cargo-ios")=>"From the locked Cargo workspace request paper-mac cargo-ios for a reviewed target check.",
                _=>"Use paper-mac list to find an approved build path or request missing inputs."
            });
        }
        if goal.is_some() && (body.contains('\0') || body.len() > 12000) {
            let dir = sources::base(self.a, self.k).join("logs");
            fs::create_dir_all(&dir)?;
            let key = id();
            fs::write(dir.join(&key), &body)?;
            if body.contains('\0') {
                return Ok(format!(
                    "Binary output omitted. Full output in /sources/logs/{key}{receipts}"
                ));
            }
            let end: String = body
                .chars()
                .rev()
                .take(4200)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            return Ok(format!(
                "{}\nFull output in /sources/logs/{key}\n{end}",
                body.chars().take(3000).collect::<String>()
            ));
        }
        Ok(body)
    }
    pub async fn shell(&self, command: &str, sec: u64) -> Result<(String, i32)> {
        let name = self.name;
        let cwd = self.cwd;
        ensure!(agent::active(self.a, self.k), "Stopped");

        // Existing runtime images have only the original mcp-call shim.
        let command = format!(
            "mcp() {{ if [ \"$1\" = call ]; then shift; fi; mcp-call \"$@\"; }}\npaper-mac() {{ (exec -a paper-mac /usr/local/bin/host-shim \"$@\"); }}\n{command}"
        );
        let cmd = Command::new("container")
            .args([
                "exec",
                "--user",
                "501:20",
                "-w",
                &format!("/workspace/{cwd}"),
                name,
                "timeout",
                "-k",
                "3",
                &sec.to_string(),
                "bash",
                "-lc",
                &command,
            ])
            .kill_on_drop(true)
            .output();
        let out = timeout(Duration::from_secs(sec + 10), cmd).await??;
        let body = format!(
            "{}{}\nexit {}",
            String::from_utf8_lossy(&out.stdout[..out.stdout.len().min(64000)]),
            String::from_utf8_lossy(&out.stderr[..out.stderr.len().min(16000)]),
            out.status.code().unwrap_or(1)
        );
        Ok((body, out.status.code().unwrap_or(1)))
    }
}

// The CLI starts this executable in proxy mode. Only the parent daemon owns
// project paths, the container name, and the authenticated host bridge.
pub fn proxy() -> Result<()> {
    use std::io;
    let mut socket = std::os::unix::net::UnixStream::connect(
        env::args_os().nth(2).context("Missing tool socket")?,
    )?;
    let mut writer = socket.try_clone()?;
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut writer);
        let _ = writer.shutdown(std::net::Shutdown::Write);
    });
    io::copy(&mut socket, &mut io::stdout().lock())?;
    Ok(())
}

impl Guest<'_> {
    pub async fn serve(
        &self,
        listener: UnixListener,
        used: Arc<std::sync::atomic::AtomicBool>,
    ) -> Result<()> {
        let mut tasks = tokio::task::JoinSet::new();
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        loop {
            let (conn, _) = tokio::select! {
                c=listener.accept()=>c?,
                Some(done)=tasks.join_next()=>{done??;continue;}
            };
            let (a, k, name, cwd) = (
                self.a.clone(),
                self.k.to_owned(),
                self.name.to_owned(),
                self.cwd.to_owned(),
            );
            let used = used.clone();
            let lock = lock.clone();
            tasks.spawn(async move {
                let guest = Guest {
                    a: &a,
                    k: &k,
                    name: &name,
                    cwd: &cwd,
                };
                guest.connection(conn, &lock, &used).await
            });
        }
    }
    async fn connection(
        &self,
        mut conn: tokio::net::UnixStream,
        lock: &tokio::sync::Mutex<()>,
        used: &std::sync::atomic::AtomicBool,
    ) -> Result<()> {
        let (rx, mut tx) = conn.split();
        let mut lines = BufReader::new(rx).lines();
        while let Some(line) = lines.next_line().await? {
            ensure!(line.len() <= 1024 * 1024, "Agent request too large");
            let msg: V = serde_json::from_str(&line)?;
            let id = &msg["id"];
            if id.is_null() {
                continue;
            }
            let mut reply = json!({"jsonrpc":"2.0","id":id});
            let params = &msg["params"];
            reply["result"] = match msg["method"].as_str() {
                Some("initialize") => {
                    json!({"protocolVersion":params["protocolVersion"].as_str().unwrap_or("2025-06-18"),"capabilities":{"tools":{}},"serverInfo":{"name":"paper","version":env!("CARGO_PKG_VERSION")}})
                }
                Some("ping") => json!({}),
                Some("tools/list") => {
                    json!({"tools":[{"name":"bash","description":"Run bash in the Paper Aero project VM. Read and edit files and run tests here.","inputSchema":{"type":"object","properties":{"command":{"type":"string"},"timeout_sec":{"type":"integer","minimum":1,"maximum":600}},"required":["command"],"additionalProperties":false}}]})
                }
                Some("tools/call") if params["name"] == "bash" => {
                    let args = &params["arguments"];
                    let command = field(args, "command")?;
                    let _guard = lock.lock().await;
                    let result = self.execute(command, args).await?;
                    agent::message(self.a, self.k, "tool", &result, &json!(command), &V::Null)?;
                    used.store(true, std::sync::atomic::Ordering::Relaxed);
                    json!({"content":[{"type":"text","text":result}],"isError":!result.ends_with("\nexit 0")})
                }
                _ => {
                    reply["error"] =
                        json!({"code":-32601,"message":"Unsupported agent tool or method"});
                    tx.write_all(format!("{reply}\n").as_bytes()).await?;
                    continue;
                }
            };
            tx.write_all(format!("{reply}\n").as_bytes()).await?;
        }
        Ok(())
    }
}
