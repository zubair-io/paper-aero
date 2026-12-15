use super::*;
use sha2::{Digest, Sha256};

fn locations(home: &Path, root: Option<&Path>) -> Vec<(&'static str, PathBuf)> {
    let mut files = vec![
        (
            "Codex",
            env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"))
                .join("config.toml"),
        ),
        ("Claude Code", home.join(".claude.json")),
        (
            "Claude Desktop",
            home.join("Library/Application Support/Claude/claude_desktop_config.json"),
        ),
    ];
    if let Some(p) = root {
        files.extend([
            ("Project Codex", p.join(".codex/config.toml")),
            ("Project Claude", p.join(".mcp.json")),
            ("Claude Code project", home.join(".claude.json")),
        ]);
    }
    files
}

fn read(source: &str, path: &Path, root: Option<&Path>) -> Result<V> {
    ensure!(
        path.is_file() && path.metadata()?.len() <= 16 * 1024 * 1024,
        "Invalid source file"
    );
    let text = fs::read_to_string(path)?;
    let mut data: V = if source.ends_with("Codex") {
        serde_json::to_value(
            toml::from_str::<toml::Value>(&text)
                .map_err(|_| anyhow::anyhow!("Invalid Codex TOML"))?,
        )?
    } else {
        serde_json::from_str(&text).context("Invalid Claude JSON")?
    };
    if source == "Claude Code project" {
        data = data["projects"][root.context("Missing project")?.to_string_lossy().as_ref()].take();
    }
    Ok(data[if source.ends_with("Codex") {
        "mcp_servers"
    } else {
        "mcpServers"
    }]
    .take())
}
fn fingerprint(cfg: &V) -> String {
    format!("{:x}", Sha256::digest(cfg.to_string()))
}

pub(super) fn preview(home: &Path, root: Option<&Path>) -> V {
    let mut items = vec![];
    let mut errors = vec![];
    for (source, path) in locations(home, root) {
        if !path.exists() {
            continue;
        }
        let Ok(data) = read(source, &path, root) else {
            errors.push(source);
            continue;
        };
        for (name, cfg) in data.as_object().into_iter().flatten() {
            let problem = validate(name, cfg).err().map(|e| e.to_string());
            items.push(
                json!({"source":source,"name":name,"hash":fingerprint(cfg),"problem":problem,
                "disabled":cfg["enabled"]==false || cfg["disabled"]==true,
                "file":path,"target":target(cfg)}),
            );
        }
    }
    json!({"items":items,"errors":errors})
}

pub(super) fn resolve(home: &Path, root: Option<&Path>, name: &str, def: &V) -> Result<V> {
    let cfg = if let Some(source) = def["source"].as_str() {
        let (_, path) = locations(home, root)
            .into_iter()
            .find(|(s, _)| *s == source)
            .context("Unknown source")?;
        let cfg = read(source, &path, root)
            .context("Cannot read MCP source. Check the file and import again.")?[name]
            .take();
        ensure!(
            !cfg.is_null() && def["hash"] == fingerprint(&cfg),
            "Server definition changed. Review and import it again."
        );
        cfg
    } else {
        def.clone()
    };
    validate(name, &cfg)?;
    Ok(cfg)
}

pub(super) fn target(cfg: &V) -> String {
    if let Some(url) = cfg["url"].as_str() {
        reqwest::Url::parse(url)
            .map(|u| u.origin().ascii_serialization())
            .unwrap_or_else(|_| "HTTP".into())
    } else {
        cfg["command"].as_str().unwrap_or("Unknown").into()
    }
}

fn validate(name: &str, cfg: &V) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= 128
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
        "Use letters, numbers, dots, underscores or dashes for the server name."
    );
    ensure!(
        matches!(
            cfg["type"].as_str(),
            None | Some("stdio" | "http" | "streamable-http")
        ),
        "Only stdio and Streamable HTTP are supported."
    );
    if !cfg["url"].is_null() {
        ensure!(cfg["command"].is_null(), "Choose one transport.");
        providers::endpoint_url(field(cfg, "url")?, false).context(
            "Use an HTTPS or local HTTP MCP URL without credentials, query or fragment.",
        )?;
    } else {
        let command = field(cfg, "command")?;
        ensure!(
            Path::new(command).is_absolute()
                || (!command.contains('/') && !command.starts_with('.')),
            "Use an absolute executable path or command name."
        );
    }
    for key in ["args", "env_vars", "enabled_tools", "disabled_tools"] {
        if let Some(value) = cfg.get(key) {
            ensure!(
                value.as_array().is_some_and(|l| l.iter().all(V::is_string)),
                "Expected a list of strings for {key}."
            );
        }
    }
    for key in ["env", "headers", "http_headers", "env_http_headers"] {
        if let Some(value) = cfg.get(key) {
            ensure!(
                value
                    .as_object()
                    .is_some_and(|m| m.values().all(V::is_string)),
                "Expected string values in {key}."
            );
        }
    }
    Ok(())
}
