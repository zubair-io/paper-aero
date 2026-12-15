// Mac-only configuration. Guest commands receive the permitted catalog, never launch settings.
use super::*;
use std::collections::BTreeMap;
mod sources;
mod transport;

fn root(a: &Server, scope: &str) -> Result<Option<PathBuf>> {
    if scope.is_empty() {
        return Ok(None);
    }
    Ok(Some(field(&a.one("projects", scope)?, "root_path")?.into()))
}
fn decode(row: &V, key: &str) -> Result<V> {
    Ok(serde_json::from_str(field(row, key)?)?)
}
fn home() -> Result<PathBuf> {
    Ok(env::var("HOME")?.into())
}
fn permitted(cfg: &V, tool: &V) -> bool {
    cfg["enabled_tools"]
        .as_array()
        .is_none_or(|l| l.contains(tool))
        && !cfg["disabled_tools"]
            .as_array()
            .is_some_and(|l| l.contains(tool))
}
pub async fn settings(a: &Server, v: &V) -> Result<V> {
    let scope = v["scope"].as_str().context("Select a scope")?;
    let dir = root(a, scope)?;
    let home = home()?;
    let op = field(v, "action")?;
    if op == "preview" {
        return Ok(sources::preview(&home, dir.as_deref()));
    }
    if op != "list" {
        let name = field(v, "name")?;
        let rev = v["revision"].as_str().unwrap_or("");
        let changed = match op {
            "add" | "import" => {
                let def = if op == "import" {
                    json!({"source":field(v,"source")?,"hash":field(v,"hash")?})
                } else if v["transport"] == "http" {
                    json!({"url":field(v,"url")?,"bearer_token_env_var":v["tokenEnv"]})
                } else {
                    json!({"command":field(v,"command")?,"args":v.get("args").unwrap_or(&json!([])),"env_vars":v.get("envVars").unwrap_or(&json!([]))})
                };
                let cfg = sources::resolve(&home, dir.as_deref(), name, &def)?;
                let description = json!({"config":def,"target":sources::target(&cfg)});
                a.change("insert into mcp_servers(scope,name,definition,revision) values(?,?,?,?) on conflict(scope,name) do update set definition=excluded.definition,revision=excluded.revision,catalog='[]',permissions='{\"main\":true,\"children\":false,\"tools\":[]}'  where revision=?",params![scope,name,description.to_string(),id(),rev])?
            }
            "remove" => a.change(
                "delete from mcp_servers where scope=? and name=? and revision=?",
                [scope, name, rev],
            )?,
            "discover" | "permissions" => {
                let row = a
                    .rows(
                        "select * from mcp_servers where scope=? and name=? and revision=?",
                        &[scope, name, rev],
                    )?
                    .pop()
                    .context("Reload MCP settings.")?;
                let mut catalog = decode(&row, "catalog")?;
                let mut access = decode(&row, "permissions")?;
                if op == "discover" {
                    let cfg = sources::resolve(
                        &home,
                        dir.as_deref(),
                        name,
                        &decode(&row, "definition")?["config"],
                    )?;
                    catalog = timeout(
                        Duration::from_secs(60),
                        transport::request(&cfg, dir.as_deref().unwrap_or(&home), None),
                    )
                    .await
                    .context("MCP discovery timed out.")??;
                    catalog
                        .as_array_mut()
                        .context("Invalid MCP catalog")?
                        .retain(|t| permitted(&cfg, &t["name"]));
                } else {
                    access = json!({"main":v["main"]==true,"children":v["children"]==true,"tools":v["tools"]});
                }
                access["tools"] = V::Array(
                    catalog
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter(|t| {
                            access["tools"]
                                .as_array()
                                .is_some_and(|l| l.contains(&t["name"]))
                        })
                        .map(|t| t["name"].clone())
                        .collect(),
                );
                a.change("update mcp_servers set catalog=?,permissions=?,revision=? where scope=? and name=? and revision=?",params![catalog.to_string(),access.to_string(),id(),scope,name,rev])?
            }
            _ => bail!("Unknown MCP operation"),
        };
        ensure!(
            changed == 1,
            "Server already exists or changed. Reload before replacing it."
        );
    }
    let mut list = vec![];
    for row in a.rows(
        "select * from mcp_servers where scope=? order by name",
        &[scope],
    )? {
        let info = decode(&row, "definition")?;
        let catalog = decode(&row, "catalog")?;
        let tools: Vec<_> = catalog
            .as_array()
            .unwrap()
            .iter()
            .map(|t| &t["name"])
            .collect();
        list.push(json!({"name":row["name"],"target":info["target"],"source":info["config"]["source"],"revision":row["revision"],"tools":tools,"access":decode(&row,"permissions")?}));
    }
    Ok(json!(list))
}

fn registry(a: &Server, project: &str, child: bool) -> Result<BTreeMap<String, V>> {
    let mut map = BTreeMap::new();
    let path = a.dir.join("mcp.json");
    if path.exists() {
        let legacy: V = serde_json::from_slice(&fs::read(path)?)?;
        for (name, cfg) in legacy.as_object().context("Invalid mcp.json")? {
            if Path::new(field(cfg, "command")?).is_absolute() {
                let tools: Vec<_> = cfg["tools"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|n| json!({"name":n}))
                    .collect();
                map.insert(name.clone(), json!({"legacy":cfg,"tools":tools}));
            }
        }
    }
    for row in a.rows(
        "select * from mcp_servers where scope='' or scope=? order by length(scope)",
        &[project],
    )? {
        let name = field(&row, "name")?;
        map.remove(name);
        let access = decode(&row, "permissions")?;
        if access[if child { "children" } else { "main" }] != true {
            continue;
        }
        let mut tools = decode(&row, "catalog")?;
        tools.as_array_mut().unwrap().retain(|t| {
            access["tools"]
                .as_array()
                .is_some_and(|l| l.contains(&t["name"]))
        });
        if tools.as_array().unwrap().is_empty() {
            continue;
        }
        map.insert(name.into(),json!({"tools":tools,"definition":decode(&row,"definition")?["config"],"scope":row["scope"]}));
    }
    Ok(map)
}

pub fn lookup(a: &Server, session: &V, args: &[String]) -> Result<V> {
    let servers = registry(
        a,
        field(session, "project_id")?,
        session["depth"].as_i64().unwrap_or(0) > 0,
    )?;
    match args {
        [op] if op == "list" => Ok(json!(servers.keys().collect::<Vec<_>>())),
        [op, name] if op == "tools" => {
            Ok(servers.get(name).context("MCP server unavailable")?["tools"].clone())
        }
        [name, tool, data] => {
            let row = servers.get(name).context("MCP server unavailable")?;
            ensure!(
                row["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|t| t["name"] == *tool)
                    && serde_json::from_str::<V>(data)?.is_object(),
                "Tool unavailable or invalid arguments"
            );
            if let Some(cfg) = row.get("legacy") {
                return Ok(cfg.clone());
            }
            let cfg = sources::resolve(
                &home()?,
                root(a, row["scope"].as_str().unwrap())?.as_deref(),
                name,
                &row["definition"],
            )?;
            ensure!(permitted(&cfg, &json!(tool)), "Tool disabled");
            Ok(cfg)
        }
        _ => bail!("Expected list, tools SERVER or SERVER TOOL JSON"),
    }
}

pub async fn call(cfg: V, args: &[String], dir: &Path) -> Result<(String, i32)> {
    let data: V = serde_json::from_str(&args[2])?;
    let result =
        transport::request(&cfg, dir, Some(json!({"name":args[1],"arguments":data}))).await?;
    Ok((result.to_string(), i32::from(result["isError"] == true)))
}
