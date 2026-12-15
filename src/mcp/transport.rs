use super::*;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines, Take};
const LIMIT: u64 = 4 * 1024 * 1024;
const VERSION: &str = "2025-06-18";

enum Connection {
    Local {
        _child: tokio::process::Child,
        tx: tokio::process::ChildStdin,
        rx: Lines<BufReader<Take<tokio::process::ChildStdout>>>,
    },
    Http {
        client: reqwest::Client,
        url: reqwest::Url,
        headers: HeaderMap,
    },
}
fn variable(name: &str) -> Result<String> {
    ensure!(
        !name.is_empty() && !name.contains(['=', '\0']),
        "Invalid environment variable name"
    );
    env::var(name).context("Required environment variable unavailable to Paper Aero.")
}
fn expand(value: &str) -> Result<String> {
    if let Some(name) = value.strip_prefix("${").and_then(|s| s.strip_suffix('}')) {
        variable(name)
    } else {
        Ok(value.into())
    }
}
impl Connection {
    fn open(cfg: &V, dir: &Path) -> Result<Self> {
        if let Some(address) = cfg["url"].as_str() {
            let url = providers::endpoint_url(address, false)?;
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()?;
            let mut headers = HeaderMap::new();
            for key in ["headers", "http_headers", "env_http_headers"] {
                for (name, value) in cfg[key].as_object().into_iter().flatten() {
                    let raw = value.as_str().context("Invalid header")?;
                    let value = if key == "env_http_headers" {
                        variable(raw)?
                    } else {
                        expand(raw)?
                    };
                    headers.insert(
                        HeaderName::from_bytes(name.as_bytes())?,
                        HeaderValue::from_str(&value)?,
                    );
                }
            }
            if let Some(name) = cfg["bearer_token_env_var"]
                .as_str()
                .filter(|s| !s.is_empty())
            {
                headers.insert(
                    "authorization",
                    HeaderValue::from_str(&format!("Bearer {}", variable(name)?))?,
                );
            }
            headers.insert(
                "accept",
                HeaderValue::from_static("application/json, text/event-stream"),
            );
            return Ok(Self::Http {
                client,
                url,
                headers,
            });
        }
        let mut cmd = Command::new(field(cfg, "command")?);
        cmd.env_clear();
        for key in ["HOME", "USER", "LANG", "TMPDIR", "SHELL", "LOGNAME"] {
            if let Some(value) = env::var_os(key) {
                cmd.env(key, value);
            }
        }
        cmd.env(
            "PATH",
            format!(
                "{}:/opt/homebrew/bin:/usr/local/bin",
                env::var("PATH").unwrap_or_default()
            ),
        );
        for arg in cfg["args"].as_array().into_iter().flatten() {
            cmd.arg(expand(arg.as_str().context("Invalid argument")?)?);
        }
        for key in cfg["env_vars"].as_array().into_iter().flatten() {
            let key = key.as_str().context("Invalid variable")?;
            if !key.contains(['=', '\0'])
                && let Ok(val) = env::var(key)
            {
                cmd.env(key, val);
            }
        }
        for (key, value) in cfg["env"].as_object().into_iter().flatten() {
            ensure!(!key.contains(['=', '\0']), "Invalid environment variable");
            cmd.env(key, expand(value.as_str().context("Invalid variable")?)?);
        }
        let cwd = cfg["cwd"]
            .as_str()
            .map(|s| dir.join(s))
            .unwrap_or_else(|| dir.into());
        let mut child = cmd
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("Cannot start MCP server. Check the executable and working directory.")?;
        let tx = child.stdin.take().unwrap();
        let rx = BufReader::new(child.stdout.take().unwrap().take(LIMIT)).lines();
        Ok(Self::Local {
            _child: child,
            tx,
            rx,
        })
    }

    async fn send(&mut self, id: u32, method: &str, params: V) -> Result<V> {
        let mut msg = json!({"jsonrpc":"2.0","method":method,"params":params});
        if id != 0 {
            msg["id"] = json!(id)
        }
        let response = match self {
            Self::Local { tx, rx, .. } => {
                tx.write_all(format!("{msg}\n").as_bytes()).await?;
                if id == 0 {
                    return Ok(V::Null);
                }
                loop {
                    let line = rx
                        .next_line()
                        .await?
                        .context("Server closed or response too large.")?;
                    let r: V = serde_json::from_str(&line).context("Invalid MCP response")?;
                    if r["id"] == id && r.get("method").is_none() {
                        break r;
                    }
                }
            }
            Self::Http {
                url,
                headers,
                client,
            } => {
                let res = client
                    .post(url.clone())
                    .headers(headers.clone())
                    .json(&msg)
                    .send()
                    .await
                    .map_err(|_| anyhow::anyhow!("Cannot connect to MCP server."))?;
                ensure!(
                    res.status().is_success(),
                    "MCP returned HTTP {}",
                    res.status()
                );
                if id == 0 {
                    return Ok(V::Null);
                }
                if id == 1
                    && let Some(session) = res.headers().get("mcp-session-id")
                {
                    headers.insert("mcp-session-id", session.clone());
                }
                let r = http_result(res, id).await?;
                if id == 1 {
                    let protocol = r["result"]["protocolVersion"].as_str().unwrap_or(VERSION);
                    headers.insert("mcp-protocol-version", HeaderValue::from_str(protocol)?);
                }
                r
            }
        };
        ensure!(
            response["id"] == id && response["error"].is_null() && response["result"].is_object(),
            "MCP {method} failed."
        );
        Ok(response["result"].clone())
    }
}
async fn http_result(mut res: reqwest::Response, id: u32) -> Result<V> {
    let sse = res
        .headers()
        .get("content-type")
        .and_then(|h| h.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream"));
    let mut buf = Vec::new();
    let mut data = String::new();
    let mut total = 0;
    while let Some(chunk) = res.chunk().await.context("Cannot read MCP response")? {
        total += chunk.len();
        ensure!(total <= LIMIT as usize, "MCP response too large");
        buf.extend_from_slice(&chunk);
        if !sse {
            continue;
        }
        let mut start = 0;
        for (i, b) in buf.iter().enumerate() {
            if *b != b'\n' {
                continue;
            }
            let line = std::str::from_utf8(&buf[start..i])?.trim_end_matches('\r');
            start = i + 1;
            if let Some(part) = line.strip_prefix("data:") {
                data.push_str(part);
                data.push('\n')
            }
            if line.is_empty() && !data.is_empty() {
                let r: V = serde_json::from_str(&data)?;
                if r["id"] == id && r.get("method").is_none() {
                    return Ok(r);
                }
                data.clear()
            }
        }
        buf.drain(..start);
    }
    serde_json::from_slice(&buf).context("Invalid MCP response")
}
pub(super) async fn request(cfg: &V, dir: &Path, call: Option<V>) -> Result<V> {
    let mut server = Connection::open(cfg, dir)?;
    server.send(1,"initialize",json!({"protocolVersion":VERSION,"capabilities":{},"clientInfo":{"name":"Paper Aero","version":"0.1.0"}})).await?;
    server
        .send(0, "notifications/initialized", json!({}))
        .await?;
    if let Some(params) = call {
        return server.send(2, "tools/call", params).await;
    }
    let mut tools = vec![];
    let mut params = json!({});
    for id in 2..34 {
        let result = server.send(id, "tools/list", params).await?;
        for t in result["tools"].as_array().context("Missing tool list")? {
            tools.push(json!({"name":field(t,"name")?,"description":t["description"],"inputSchema":t["inputSchema"]}));
        }
        let Some(cursor) = result["nextCursor"].as_str().filter(|c| !c.is_empty()) else {
            return Ok(V::Array(tools));
        };
        params = json!({"cursor":cursor});
    }
    bail!("Too many MCP tool pages")
}
