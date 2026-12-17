//! Delegated model access: which `endpoint_id/model` pairs a project may hand
//! to child agents. Only enabled endpoints of a delegatable kind qualify, and a
//! project only ever sees the models recorded for itself in `project_models`.

use rusqlite::Connection;
use rusqlite::types::Value;

/// Endpoint kinds that may be delegated to a child agent.
pub const DELEGATABLE_KINDS: [&str; 5] = ["compatible", "ollama", "anthropic", "openai", "apple"];

/// The `endpoint_id/model` strings project `project` may delegate, sorted.
///
/// Reads `project_models(project_id, endpoint_id, model)` joined to
/// `endpoints(id, disabled, kind)`, keeping only rows of enabled endpoints whose
/// kind is delegatable. Nothing is defaulted or synthesised: a project with no
/// recorded models (or whose endpoints were disabled or dropped) gets an empty
/// list, and models of other projects never leak through.
pub fn choices(db: &Connection, project: &str) -> rusqlite::Result<Vec<String>> {
    let placeholders = vec!["?"; DELEGATABLE_KINDS.len()].join(",");
    let sql = format!(
        "select distinct pm.endpoint_id || '/' || pm.model as choice
           from project_models pm
           join endpoints e on e.id = pm.endpoint_id
          where pm.project_id = ?
            and e.disabled = 0
            and e.kind in ({placeholders})
          order by choice"
    );
    let mut args = vec![Value::Text(project.to_owned())];
    for kind in DELEGATABLE_KINDS {
        args.push(Value::Text(kind.to_owned()));
    }
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(args), |row| {
        row.get::<_, String>(0)
    })?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::choices;
    use rusqlite::{Connection, params};

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "create table endpoints (
                 id text primary key,
                 disabled integer not null default 0,
                 kind text not null
             );
             create table project_models (
                 project_id text not null,
                 endpoint_id text not null,
                 model text not null
             );",
        )
        .unwrap();
        db
    }

    fn endpoint(db: &Connection, id: &str, kind: &str, disabled: i64) {
        db.execute(
            "insert into endpoints(id, disabled, kind) values(?,?,?)",
            params![id, disabled, kind],
        )
        .unwrap();
    }

    fn grant(db: &Connection, project: &str, endpoint_id: &str, model: &str) {
        db.execute(
            "insert into project_models(project_id, endpoint_id, model) values(?,?,?)",
            params![project, endpoint_id, model],
        )
        .unwrap();
    }

    #[test]
    fn lists_scoped_choices_sorted() {
        let db = db();
        endpoint(&db, "openai", "openai", 0);
        endpoint(&db, "ollama", "ollama", 0);
        endpoint(&db, "anthropic", "anthropic", 0);
        endpoint(&db, "gateway", "compatible", 0);
        grant(&db, "alpha", "openai", "gpt-4o");
        grant(&db, "alpha", "openai", "gpt-4o-mini");
        grant(&db, "alpha", "gateway", "qwen3");
        grant(&db, "alpha", "ollama", "llama3");
        grant(&db, "alpha", "anthropic", "claude-sonnet-4");
        assert_eq!(
            choices(&db, "alpha").unwrap(),
            vec![
                "anthropic/claude-sonnet-4".to_string(),
                "gateway/qwen3".to_string(),
                "ollama/llama3".to_string(),
                "openai/gpt-4o".to_string(),
                "openai/gpt-4o-mini".to_string(),
            ]
        );
    }

    #[test]
    fn isolates_projects_and_has_no_defaults() {
        let db = db();
        endpoint(&db, "openai", "openai", 0);
        grant(&db, "alpha", "openai", "gpt-4o");
        grant(&db, "beta", "openai", "gpt-4o-mini");
        assert_eq!(
            choices(&db, "alpha").unwrap(),
            vec!["openai/gpt-4o".to_string()]
        );
        assert_eq!(
            choices(&db, "beta").unwrap(),
            vec!["openai/gpt-4o-mini".to_string()]
        );
        // A project with nothing recorded gets nothing, even though endpoints exist.
        assert!(choices(&db, "gamma").unwrap().is_empty());
        // An unknown project id is not an error either.
        assert!(choices(&db, "missing").unwrap().is_empty());
    }

    #[test]
    fn drops_disabled_and_deleted_endpoints() {
        let db = db();
        endpoint(&db, "openai", "openai", 0);
        endpoint(&db, "ollama", "ollama", 0);
        endpoint(&db, "gone", "openai", 0);
        grant(&db, "alpha", "openai", "gpt-4o");
        grant(&db, "alpha", "ollama", "llama3");
        grant(&db, "alpha", "gone", "retired-model");
        assert_eq!(choices(&db, "alpha").unwrap().len(), 3);

        // Removing the provider takes its models out of the delegation set.
        db.execute("delete from endpoints where id='gone'", [])
            .unwrap();
        assert_eq!(
            choices(&db, "alpha").unwrap(),
            vec!["ollama/llama3".to_string(), "openai/gpt-4o".to_string()]
        );

        // Disabling an endpoint also removes it, and revoking the grant removes it
        // even though the endpoint itself stays enabled.
        db.execute("update endpoints set disabled=1 where id='ollama'", [])
            .unwrap();
        db.execute(
            "delete from project_models where project_id='alpha' and endpoint_id='openai'",
            [],
        )
        .unwrap();
        assert!(choices(&db, "alpha").unwrap().is_empty());
    }

    #[test]
    fn excludes_unsupported_kinds() {
        let db = db();
        for kind in [
            "compatible",
            "ollama",
            "anthropic",
            "openai",
            "apple",
            "chatgpt",
            "claude",
            "codex",
            "opencode",
            "acp",
            "custom",
            "",
        ] {
            let id = format!("ep-{kind}");
            endpoint(&db, &id, kind, 0);
            grant(&db, "alpha", &id, "m");
        }
        assert_eq!(
            choices(&db, "alpha").unwrap(),
            vec![
                "ep-anthropic/m".to_string(),
                "ep-apple/m".to_string(),
                "ep-compatible/m".to_string(),
                "ep-ollama/m".to_string(),
                "ep-openai/m".to_string(),
            ]
        );
    }
}
