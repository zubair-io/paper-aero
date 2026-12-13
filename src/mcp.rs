// Only the Mac operator can configure an executable and its permitted tools.
use super::*;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
pub fn config(a: &Server, args: &[String]) -> Result<V> {
    let [server, tool, data] = args else {
        bail!("Expected server, tool and JSON object")
    };
    let registry: V = serde_json::from_slice(&fs::read(a.dir.join("mcp.json"))?)?;
    let cfg = &registry[server];
    ensure!(
        Path::new(field(cfg, "command")?).is_absolute(),
        "Absolute executable required"
    );
    ensure!(
        cfg["tools"]
            .as_array()
            .is_some_and(|list| list.contains(&json!(tool)))
            && serde_json::from_str::<V>(data)?.is_object(),
        "Unknown MCP tool or invalid arguments"
    );
    Ok(cfg.clone())
}
pub async fn call(cfg: V, args: &[String], dir: &Path) -> Result<(String, i32)> {
    let mut cmd = Command::new(field(&cfg, "command")?);
    if let Some(flags) = cfg["args"].as_array() {
        for f in flags {
            cmd.arg(f.as_str().context("Invalid server arguments")?);
        }
    }
    let mut child = cmd
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut tx = child.stdin.take().unwrap();
    let mut rx = BufReader::new(child.stdout.take().unwrap()).lines();
    let data: V = serde_json::from_str(&args[2])?;
    for (id, method, params) in [
        (
            1,
            "initialize",
            json!({"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"Paper Aero","version":"0.1.0"}}),
        ),
        (0, "notifications/initialized", json!({})),
        (2, "tools/call", json!({"name":args[1],"arguments":data})),
    ] {
        let mut msg = json!({"jsonrpc":"2.0","method":method,"params":params});
        if id != 0 {
            msg["id"] = json!(id)
        }
        tx.write_all(format!("{msg}\n").as_bytes()).await?;
        if id == 0 {
            continue;
        }
        loop {
            let line = rx.next_line().await?.context("MCP server closed")?;
            let r: V = serde_json::from_str(&line)?;
            if r["id"] != id {
                continue;
            }
            ensure!(
                r["error"].is_null() && r["result"].is_object(),
                "MCP request failed"
            );
            if id == 2 {
                return Ok((
                    r["result"].to_string(),
                    if r["result"]["isError"] == true { 1 } else { 0 },
                ));
            }
            break;
        }
    }
    bail!("No MCP result")
}
