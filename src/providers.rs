use super::*;
use std::process::Stdio;
use tokio::io::AsyncWriteExt;

pub fn apple_path() -> Result<PathBuf> {
    Ok(env::current_exe()?.with_file_name("paper-apple"))
}
pub fn external(kind: &str) -> bool {
    matches!(kind, "codex" | "claude" | "opencode" | "acp")
}
pub fn program(kind: &str) -> Option<PathBuf> {
    let home = PathBuf::from(env::var_os("HOME")?);
    if kind == "acp" {
        return env::var_os("PAPER_ACP_BIN")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_file());
    }
    if !matches!(kind, "codex" | "claude" | "opencode") {
        return None;
    }
    [
        home.join(".local/bin"),
        home.join(".opencode/bin"),
        "/opt/homebrew/bin".into(),
        "/usr/local/bin".into(),
    ]
    .into_iter()
    .map(|d| d.join(kind))
    .find(|p| p.is_file())
}
pub async fn discover(a: &App) -> V {
    let mut result = json!({"ollama":[],"apple":false,"agents":[]});
    for k in ["codex", "claude", "opencode", "acp"] {
        if program(k).is_some() {
            result["agents"].as_array_mut().unwrap().push(json!(k));
        }
    }
    if let Ok(path) = apple_path() {
        result["apple"] = json!(
            matches!(timeout(Duration::from_secs(5),Command::new(path).arg("--probe").kill_on_drop(true).output()).await,Ok(Ok(r)) if r.status.success())
        )
    }
    if let Ok(r) = a
        .client
        .get("http://127.0.0.1:11434/api/tags")
        .timeout(Duration::from_secs(3))
        .send()
        .await
        && let Ok(data) = r.json::<V>().await
    {
        for model in data["models"].as_array().into_iter().flatten() {
            if model["capabilities"]
                .as_array()
                .is_some_and(|c| !c.contains(&json!("tools")))
            {
                continue;
            }
            if let Some(name) = model["name"].as_str() {
                result["ollama"].as_array_mut().unwrap().push(json!(name))
            }
        }
    }
    result
}
pub fn endpoint_url(address: &str, local: bool) -> Result<reqwest::Url> {
    use std::net::IpAddr;
    let url = reqwest::Url::parse(address).context("Enter a valid base URL.")?;
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Remove credentials, query parameters and fragments from the base URL. Use the API key field for authentication."
    );
    let host = url.host_str().context("Enter a server address.")?;
    let lan = host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| match ip.to_canonical() {
                IpAddr::V4(ip) => ip.is_loopback() || ip.is_private(),
                IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local(),
            });
    ensure!(
        url.scheme() == "https"
            || (local && url.scheme() == "local")
            || (url.scheme() == "http" && lan),
        "Use HTTPS or enter localhost or a private LAN IP address for HTTP."
    );
    Ok(url)
}

pub async fn models(a: &App, kind: &str, v: &V) -> Result<V> {
    let base = match kind {
        "compatible" => field(v, "url")?,
        "openai" | "chatgpt" => "https://api.openai.com/v1",
        "anthropic" => "https://api.anthropic.com/v1",
        _ => bail!("Unknown provider"),
    };
    let url = endpoint_url(base, false)?;
    let mut request = a
        .client
        .get(format!("{}/models", url.as_str().trim_end_matches('/')))
        .timeout(Duration::from_secs(12));
    let secret = v["secret"]
        .as_str()
        .map(str::trim)
        .filter(|key| !key.is_empty());
    request = match kind {
        "chatgpt" => request.bearer_auth(login::access(a).await?),
        "anthropic" => request
            .header("anthropic-version", "2023-06-01")
            .header("x-api-key", secret.context("Enter an API key")?),
        "openai" => request.bearer_auth(secret.context("Enter an API key")?),
        _ => {
            if let Some(key) = secret {
                request.bearer_auth(key)
            } else {
                request
            }
        }
    };
    let response = request
        .send()
        .await
        .context("Could not reach the model catalog")?;
    let status = response.status();
    if matches!(status.as_u16(), 404 | 405 | 501) && kind == "compatible" {
        bail!(
            "This server has no model catalog at this URL. Check the API prefix or enter a model ID manually."
        )
    }
    ensure!(
        status.is_success(),
        "Model catalog unavailable (HTTP {}).",
        status.as_u16()
    );
    let data: V = response.json().await.context("Invalid model catalog")?;
    parse_catalog(kind, &data)
}

fn parse_catalog(kind: &str, data: &V) -> Result<V> {
    if kind == "chatgpt" {
        // Plan catalogs have a separate schema and a server-defined display order.
        let mut seen = std::collections::HashSet::new();
        let mut models = Vec::new();
        for m in data["models"]
            .as_array()
            .context("Missing ChatGPT model catalog.")?
        {
            if m["visibility"] != "list" {
                continue;
            }
            if let Ok(slug) = field(m, "slug")
                && seen.insert(slug)
            {
                models.push(
                    json!({"slug":slug,"display_name":field(m,"display_name").unwrap_or(slug)}),
                );
            }
        }
        ensure!(
            !models.is_empty(),
            "No eligible models listed for this ChatGPT plan."
        );
        return Ok(json!(models));
    }
    let rows = data["data"]
        .as_array()
        .or_else(|| data.as_array())
        .context("No model catalog")?;
    let mut ids = rows
        .iter()
        .filter_map(|m| m["id"].as_str().or_else(|| m.as_str()))
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .collect::<Vec<_>>();
    ids.sort_unstable();
    ids.dedup();
    ensure!(!ids.is_empty(), "No models returned.");
    Ok(json!(ids))
}
pub fn bash_call(code: &str, call: &str) -> V {
    json!({"type":"function","id":call,"function":{"name":"bash","arguments":json!({"command":code}).to_string()}})
}
async fn apple(history: &[V]) -> Result<(String, Vec<V>, V)> {
    let mut child = Command::new(apple_path()?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("Build the Apple model helper first")?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(history)?)
        .await?;
    let out = timeout(Duration::from_secs(120), child.wait_with_output()).await??;
    ensure!(
        out.status.success(),
        "Apple model unavailable or context too large"
    );
    let reply: V = serde_json::from_slice(&out.stdout)?;
    let body = field(&reply, "content")?;
    match field(&reply, "action")? {
        "bash" => Ok((String::new(), vec![bash_call(body, &id())], V::Null)),
        "final" => Ok((body.into(), vec![], V::Null)),
        _ => bail!("Invalid Apple response"),
    }
}
fn payload(kind: &str, model: &str, history: &[V]) -> Result<V> {
    let mut input = vec![];
    let schema = json!({"type":"object","properties":{"command":{"type":"string"}},"required":["command"],"additionalProperties":false});
    let anthropic = kind == "anthropic";
    for m in &history[1..] {
        if m["role"] == "tool" {
            let part = if anthropic {
                json!({"type":"tool_result","tool_use_id":m["tool_call_id"],"content":m["content"]})
            } else {
                json!({"type":"function_call_output","call_id":m["tool_call_id"],"output":m["content"]})
            };
            if anthropic {
                input.push(json!({"role":"user","content":[part]}))
            } else {
                input.push(part)
            }
            continue;
        }
        let mut parts = vec![];
        if let Some(text) = m["content"].as_str().filter(|t| !t.is_empty()) {
            if anthropic {
                parts.push(json!({"type":"text","text":text}))
            } else {
                input.push(json!({"role":m["role"],"content":text}))
            }
        }
        for call in m["tool_calls"].as_array().into_iter().flatten() {
            let args = field(&call["function"], "arguments")?;
            if anthropic {
                parts.push(json!({"type":"tool_use","id":call["id"],"name":"bash","input":serde_json::from_str::<V>(args)?}))
            } else {
                input.push(json!({"type":"function_call","call_id":call["id"],"namespace":"workspace","name":"bash","arguments":args}))
            }
        }
        if anthropic {
            input.push(json!({"role":m["role"],"content":parts}))
        }
    }
    Ok(if anthropic {
        json!({"model":model,"system":history[0]["content"],"messages":input,"max_tokens":4096,"stream":true,"tools":[{"name":"bash","description":"Run bash inside the isolated project","input_schema":schema}]})
    } else {
        json!({"model":model,"instructions":history[0]["content"],"input":input,"store":false,"stream":true,"tools":[{"type":"namespace","name":"workspace","description":"Tools in the project sandbox","tools":[{"type":"function","name":"bash","description":"Execute bash in the isolated project","parameters":schema,"strict":true}]}]})
    })
}
#[derive(Default)]
struct Stream {
    text: String,
    calls: Vec<V>,
    usage: V,
    done: bool,
}
impl Stream {
    fn event(&mut self, x: &V) -> Result<()> {
        let u = &x["response"]["usage"];
        let delta = &x["delta"];
        match x["type"].as_str().unwrap_or("") {
            "response.output_text.delta" => self.text.push_str(delta.as_str().unwrap_or("")),
            "response.completed" => {
                ensure!(
                    x["response"]["status"] == "completed",
                    "Response incomplete"
                );
                self.done = true;
                self.usage = json!({"prompt_tokens":u["input_tokens"],"completion_tokens":u["output_tokens"],"prompt_tokens_details":{"cached_tokens":u["input_tokens_details"]["cached_tokens"]}});
                for item in x["response"]["output"].as_array().into_iter().flatten() {
                    if item["type"] == "function_call" {
                        ensure!(item["name"] == "bash", "Unknown function");
                        self.calls.push(json!({"type":"function","id":field(item,"call_id")?,"function":{"name":"bash","arguments":field(item,"arguments")?}}))
                    }
                }
            }
            "message_start" => {
                let data = &x["message"]["usage"];
                let n = |k: &str| data[k].as_u64().unwrap_or_default();
                self.usage = json!({"prompt_tokens":n("input_tokens")+n("cache_read_input_tokens")+n("cache_creation_input_tokens"),"prompt_tokens_details":{"cached_tokens":n("cache_read_input_tokens")}})
            }
            "content_block_start" if x["content_block"]["type"] == "tool_use" => {
                let block = &x["content_block"];
                ensure!(block["name"] == "bash", "Unknown tool");
                self.calls.push(json!({"type":"function","id":field(block,"id")?,"function":{"name":"bash","arguments":""}}))
            }
            "content_block_delta" => {
                if let Some(t) = delta["text"].as_str() {
                    self.text.push_str(t)
                }
                if let Some(arg) = delta["partial_json"].as_str() {
                    let call = self.calls.last_mut().context("Missing tool call")?;
                    call["function"]["arguments"] = json!(format!(
                        "{}{arg}",
                        call["function"]["arguments"].as_str().unwrap()
                    ))
                }
            }
            "message_delta" => {
                ensure!(
                    !matches!(
                        delta["stop_reason"].as_str(),
                        Some("max_tokens" | "refusal")
                    ),
                    "Claude stopped before completion"
                );
                self.usage["completion_tokens"] = x["usage"]["output_tokens"].clone()
            }
            "message_stop" => self.done = true,
            "response.failed" | "response.incomplete" | "error" => {
                bail!("Provider failed or stopped early. Check access, context and usage limits.")
            }
            _ => {}
        }
        Ok(())
    }
}
pub async fn turn(a: &App, e: &V, history: &[V], mid: &str) -> Result<(String, Vec<V>, V)> {
    let k = field(e, "kind")?;
    if k == "apple" {
        return apple(history).await;
    }
    let req = match k {
        "chatgpt" => a
            .client
            .post("https://api.openai.com/v1/responses")
            .bearer_auth(login::access(a).await?),
        "anthropic" => {
            let key = security_framework::passwords::get_generic_password(
                field(e, "keychain_service")?,
                "api",
            )?;
            a.client
                .post("https://api.anthropic.com/v1/messages")
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01")
        }
        _ => bail!("Unknown model provider"),
    };
    let mut r = req
        .json(&payload(k, field(e, "default_model")?, history)?)
        .send()
        .await?;
    ensure!(
        r.status().as_u16() != 429,
        "Provider usage limit reached. Review usage in Providers. No automatic fallback."
    );
    r.error_for_status_ref()?;
    let mut stream = Stream::default();
    let mut buf = vec![];
    while let Some(chunk) = r.chunk().await? {
        buf.extend(&chunk);
        ensure!(buf.len() < 8_000_000, "Oversized event");
        while let Some(i) = buf.iter().position(|b| *b == b'\n') {
            let line = String::from_utf8(buf.drain(..=i).collect())?;
            let Some(data) = line.strip_prefix("data:").map(str::trim) else {
                continue;
            };
            if data == "[DONE]" {
                continue;
            }
            let n = stream.text.len();
            stream.event(&serde_json::from_str(data)?)?;
            if n != stream.text.len() {
                a.change(
                    "update messages set content=? where id=?",
                    params![stream.text, mid],
                )?;
            }
        }
        if stream.done {
            break;
        }
    }
    ensure!(
        stream.done && (!stream.text.is_empty() || !stream.calls.is_empty()),
        "Incomplete provider response"
    );
    Ok((stream.text, stream.calls, stream.usage))
}
// Resolve saved connection details here. API secrets never round-trip through the UI.
pub async fn catalog(a: &App, id: &str) -> Result<V> {
    let e = a.one("endpoints", id)?;
    ensure!(e["disabled"] == 0, "Provider removed");
    let kind = field(&e, "kind")?;
    if external(kind) {
        if kind == "acp" {
            return Ok(json!([]));
        }
        let temp = tempfile::tempdir()?;
        let mut cmd = Command::new(program(kind).context("Agent unavailable")?);
        cmd.current_dir(temp.path())
            .kill_on_drop(true)
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .stdin(Stdio::piped());
        match kind {
            "codex" => cmd.args(["debug", "models"]),
            "claude" => cmd.args([
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--tools",
                "",
                "--strict-mcp-config",
                "--setting-sources",
                "",
                "--no-session-persistence",
            ]),
            "opencode" => cmd.args(["--standalone", "models"]),
            _ => bail!("Unsupported agent"),
        };
        let mut process = cmd.spawn()?;
        if kind == "claude" {
            let init = json!({"type":"control_request","request_id":"models","request":{"subtype":"initialize"}});
            process
                .stdin
                .take()
                .unwrap()
                .write_all(format!("{init}\n").as_bytes())
                .await?;
        }
        let out = timeout(Duration::from_secs(15), process.wait_with_output()).await??;
        ensure!(out.status.success(), "Cannot list models. Check CLI login.");
        let raw = String::from_utf8(out.stdout)?;
        let models: Vec<V> = match kind {
            "codex" => return parse_catalog("chatgpt", &serde_json::from_str(&raw)?),
            "claude" => raw
                .lines()
                .filter_map(|line| serde_json::from_str::<V>(line).ok())
                .find_map(|msg| msg["response"]["response"]["models"].as_array().cloned())
                .context("Claude did not return a model list")?
                .iter()
                .filter_map(|m| {
                    let slug = field(m, "value").ok()?;
                    Some(json!({"slug":slug,"display_name":field(m,"displayName").unwrap_or(slug)}))
                })
                .collect(),
            _ => raw
                .lines()
                .map(str::trim)
                .filter(|s| s.contains('/') && !s.contains(char::is_whitespace))
                .map(|s| json!({"slug":s,"display_name":s}))
                .collect(),
        };
        ensure!(!models.is_empty(), "No models returned");
        return Ok(json!(models));
    }
    if kind == "apple" {
        return Ok(json!([]));
    }
    let mut request = json!({"url":e["base_url"]});
    if let Some(service) = e["keychain_service"].as_str() {
        let key = security_framework::passwords::get_generic_password(service, "api")?;
        request["secret"] = json!(String::from_utf8(key)?);
    }
    let list = models(
        a,
        if kind == "ollama" { "compatible" } else { kind },
        &request,
    )
    .await?;
    if kind == "chatgpt" {
        return Ok(list);
    }
    Ok(V::Array(
        list.as_array()
            .unwrap()
            .iter()
            .map(|m| json!({"slug":m,"display_name":m}))
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalogs_keep_plan_order_and_hide_unlisted_models() {
        let plan = json!({"models":[
            {"slug":"z","display_name":"First choice","visibility":"list"},
            {"slug":"internal","visibility":"hide"},
            {"slug":"a","visibility":"list"},
            {"slug":"z","visibility":"list"}
        ]});
        assert_eq!(
            parse_catalog("chatgpt", &plan).unwrap(),
            json!([{"slug":"z","display_name":"First choice"},{"slug":"a","display_name":"a"}])
        );
        assert!(parse_catalog("chatgpt", &json!({"models":[{"slug":"hidden"}]})).is_err());
        assert_eq!(
            parse_catalog(
                "compatible",
                &json!({"data":[{"id":"z"},{"id":"a"},{"id":"z"}]})
            )
            .unwrap(),
            json!(["a", "z"])
        );
        for bad in [
            "http://example.org",
            "https://user:key@example.org",
            "https://example.org/v1?key=private",
            "local://agent",
        ] {
            assert!(endpoint_url(bad, false).is_err());
        }
    }
    #[test]
    fn lan_endpoint_addresses() {
        for address in [
            "http://192.168.0.180:11434/v1",
            "http://10.1.2.3/v1",
            "http://172.31.0.1",
            "http://localhost:11434/v1",
            "http://[fd12::123]:8080/v1",
            "http://[::1]/v1",
            "https://example.org/v1",
        ] {
            assert!(endpoint_url(address, false).is_ok(), "{address}");
        }
        for address in [
            "http://172.32.0.1",
            "http://8.8.8.8",
            "http://192.168.1.2.example.org",
            "http://[2001:db8::1]",
            "http://user:password@10.0.0.1",
            "http://10.0.0.1/?key=secret",
        ] {
            assert!(endpoint_url(address, false).is_err(), "{address}");
        }
    }
    #[test]
    fn provider_round_trip() {
        let mut s = Stream::default();
        s.event(&json!({"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","call_id":"a","name":"bash","arguments":"{\"command\":\"pwd\"}"}],"usage":{"input_tokens":22,"output_tokens":6}}})).unwrap();
        assert_eq!(s.usage["prompt_tokens"], 22);
        let h = [
            json!({"content":"instructions"}),
            json!({"role":"user","content":"test"}),
            json!({"role":"assistant","tool_calls":s.calls}),
            json!({"role":"tool","tool_call_id":"a","content":"/workspace"}),
        ];
        let r = payload("chatgpt", "test", &h).unwrap();
        assert_eq!(r["store"], false);
        assert_eq!(r["input"][2]["call_id"], "a");
        let r = payload("anthropic", "test", &h).unwrap();
        assert_eq!(r["messages"][1]["content"][0]["input"]["command"], "pwd");
        let mut s = Stream::default();
        for e in [
            json!({"type":"message_start","message":{"usage":{"input_tokens":11}}}),
            json!({"type":"content_block_start","content_block":{"type":"tool_use","name":"bash","id":"b"}}),
            json!({"type":"content_block_delta","delta":{"partial_json":"{}"}}),
            json!({"type":"message_delta","usage":{"output_tokens":8}}),
            json!({"type":"message_stop"}),
        ] {
            s.event(&e).unwrap()
        }
        assert!(s.done);
        assert_eq!(s.calls[0]["function"]["arguments"], "{}");
        assert_eq!(s.usage["completion_tokens"], 8);
    }
}
