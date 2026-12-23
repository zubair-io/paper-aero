//! Recovery policies for Paper Aero.
//!
//! Self-contained, std-only, Rust 2024 module. Engine wiring is separate.

/// Wait on elevated memory pressure (anything other than `1`) for local
/// inference or any native build; never for remote inference alone.
pub fn wait_for_memory(local: bool, native: bool, pressure: u32) -> bool {
    pressure != 1 && (local || native)
}

/// Delay before retrying a transient stream not yet dispatched.
///
/// Attempts `0`, `1`, and `2` return `2`, `4`, and `8` seconds; later
/// attempts, non-transient streams, and already-dispatched streams stop.
pub fn retry_delay(attempt: usize, transient: bool, dispatched: bool) -> Option<u64> {
    if !transient || dispatched {
        return None;
    }
    match attempt {
        0 => Some(2),
        1 => Some(4),
        2 => Some(8),
        _ => None,
    }
}

/// First required file that is missing or empty (`false` in `ready`).
///
/// Order is `Sources/Preview.swift`, `Sources/main.swift`, `Tests/main.swift`;
/// `true` means already nonempty, so a returned file is never repeated.
pub fn next_file(ready: [bool; 3]) -> Option<&'static str> {
    if !ready[0] {
        Some("Sources/Preview.swift")
    } else if !ready[1] {
        Some("Sources/main.swift")
    } else if !ready[2] {
        Some("Tests/main.swift")
    } else {
        None
    }
}

/// Terminal mapping: `(goal result, supervisor state)`.
///
/// Only `failed` and `killed` are terminal; success is never inferred.
pub fn terminal(status: &str) -> Option<(&'static str, &'static str)> {
    match status {
        "failed" => Some(("blocked", "blocked")),
        "killed" => Some(("stopped", "stopped")),
        _ => None,
    }
}

/// Context budget by case-insensitive model prefix.
pub fn context_bytes(model: &str) -> usize {
    let lower = model.to_ascii_lowercase();
    if lower.starts_with("muse-glimmer") {
        19_000
    } else if lower.starts_with("mistral-5-nano") {
        240_000
    } else {
        100_000
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_for_memory_rules() {
        assert!(!wait_for_memory(false, false, 2));
        assert!(!wait_for_memory(false, false, 0));
        assert!(wait_for_memory(true, false, 2));
        assert!(wait_for_memory(false, true, 2));
        assert!(wait_for_memory(true, true, 0));
        assert!(wait_for_memory(true, false, u32::MAX));
        assert!(!wait_for_memory(true, false, 1));
        assert!(!wait_for_memory(false, true, 1));
        assert!(!wait_for_memory(true, true, 1));
    }

    #[test]
    fn retry_delay_rules() {
        assert_eq!(retry_delay(0, true, false), Some(2));
        assert_eq!(retry_delay(1, true, false), Some(4));
        assert_eq!(retry_delay(2, true, false), Some(8));
        assert_eq!(retry_delay(3, true, false), None);
        assert_eq!(retry_delay(usize::MAX, true, false), None);
        assert_eq!(retry_delay(0, false, false), None);
        assert_eq!(retry_delay(0, true, true), None);
        assert_eq!(retry_delay(2, false, true), None);
    }

    #[test]
    fn next_file_order() {
        assert_eq!(
            next_file([false, false, false]),
            Some("Sources/Preview.swift")
        );
        assert_eq!(next_file([true, false, false]), Some("Sources/main.swift"));
        assert_eq!(next_file([true, true, false]), Some("Tests/main.swift"));
        assert_eq!(
            next_file([false, true, true]),
            Some("Sources/Preview.swift")
        );
        assert_eq!(next_file([true, true, true]), None);
    }

    #[test]
    fn terminal_rules() {
        assert_eq!(terminal("failed"), Some(("blocked", "blocked")));
        assert_eq!(terminal("killed"), Some(("stopped", "stopped")));
        assert_eq!(terminal("success"), None);
        assert_eq!(terminal("completed"), None);
        assert_eq!(terminal("running"), None);
        assert_eq!(terminal(""), None);
        assert_eq!(terminal("FAILED"), None);
    }

    #[test]
    fn context_bytes_rules() {
        assert_eq!(context_bytes("muse-glimmer"), 19_000);
        assert_eq!(context_bytes("MUSE-Glimmer-2"), 19_000);
        assert_eq!(context_bytes("mistral-5-nano"), 240_000);
        assert_eq!(context_bytes("Mistral-5-Nano-x"), 240_000);
        assert_eq!(context_bytes("other-model"), 100_000);
        assert_eq!(context_bytes("muse-glimme"), 100_000);
        assert_eq!(context_bytes(""), 100_000);
    }
}

use super::*;

pub fn limit(a: &Server, k: &str) -> Result<usize> {
    let model = a.one("sessions", k)?;
    Ok(env::var("PAPER_CONTEXT_LIMIT_BYTES")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| context_bytes(model["model"].as_str().unwrap_or(""))))
}
pub fn local_host(url: &str) -> bool {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .is_none_or(|h| {
            h == "localhost"
                || h.trim_matches(['[', ']'])
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
        })
}
pub fn memory_event(a: &App, k: &str, event: &str, note: &str) -> Result<()> {
    a.change(
        "insert into supervisor_events(session_id,event,detail) values(?,?,?)",
        params![k, event, note],
    )?;
    agent::message(
        a,
        k,
        "system",
        &format!("Recovery: {note}"),
        &V::Null,
        &V::Null,
    )?;
    Ok(())
}

// Triggers run in the session writer's transaction, including operator stops.
// Reconcile stale goals in older profiles without resuming a terminal job.
pub fn install(db: &Connection) -> Result<()> {
    for status in ["failed", "killed"] {
        let (goal, job) = terminal(status).unwrap();
        db.execute_batch(&format!("
        CREATE TRIGGER IF NOT EXISTS terminal_{status} AFTER UPDATE OF status ON sessions
        WHEN NEW.status='{status}' AND OLD.status!=NEW.status BEGIN
          UPDATE goals SET result='{goal}' WHERE session_id=NEW.id AND result!='completed';
          INSERT INTO supervisor_events(session_id,event,detail)
            SELECT NEW.id,'finished {job}',coalesce(NEW.error,NEW.status) FROM supervisor_jobs WHERE session_id=NEW.id AND state='monitored';
          UPDATE supervisor_jobs SET state='{job}',detail=coalesce(NEW.error,NEW.status),updated_at=unixepoch() WHERE session_id=NEW.id AND state='monitored';
        END;
        UPDATE goals SET result='{goal}' WHERE result='running' AND session_id IN (SELECT id FROM sessions WHERE status='{status}');
        "))?;
    }
    db.execute_batch("CREATE TRIGGER IF NOT EXISTS supervisor_block AFTER UPDATE OF state ON supervisor_jobs
      WHEN NEW.state='blocked' AND OLD.state!='blocked' BEGIN
        UPDATE goals SET result='blocked' WHERE session_id=NEW.session_id AND result IN ('running','review','paused');
        UPDATE sessions SET status='blocked',error=NEW.detail WHERE id=NEW.session_id AND status IN ('review','paused');
      END;")?;
    Ok(())
}

pub fn checkpoint(a: &App, k: &str) -> Result<Option<String>> {
    if !isolated_m0::enabled(a, k)? {
        return Ok(None);
    }
    let root = milestones::root(a, k)?;
    let files = [
        "Sources/Preview.swift",
        "Sources/main.swift",
        "Tests/main.swift",
    ];
    let sizes = files.map(|name| {
        let p = root.join(name);
        if p.canonicalize().ok().as_ref() != Some(&p) {
            return 0;
        }
        p.metadata()
            .ok()
            .filter(|m| m.is_file())
            .map_or(0, |m| m.len())
    });
    let next = next_file(sizes.map(|n| n > 0));
    let state = json!({"bytes":sizes,"next":next}).to_string();
    a.change("insert into supervisor_events(session_id,event,detail) select ?1,'checkpoint',?2 where ?2 is not (select detail from supervisor_events where session_id=?1 and event='checkpoint' order by id desc limit 1)",params![k,state])?;
    let advice=match next{
        Some(path)=>format!("If the existing file is unfinished, complete it first. Otherwise write {path} now with mkdir -p Sources Tests and a bash heredoc. Use one focused bash call. Keep each edit under 900 tokens. For large files, write a first section and complete it with append calls before moving on. The task already contains the M0 contract. Avoid repeated discovery or reading the whole PRD again. Preserve existing work."),
        None=>"All files exist, which does not prove correctness. Address outstanding verifier diagnostics, otherwise finish now to trigger the native checks.".to_owned()
    };
    Ok(Some(format!(
        "Current workspace bytes for {files:?}: {sizes:?}. {advice}"
    )))
}

pub fn provider_error(v: &V) -> &'static str {
    let s = v.to_string().to_ascii_lowercase();
    if [
        "auth",
        "permission",
        "api key",
        "unauthorized",
        "content_filter",
        "quota",
        "billing",
        "forbidden",
        "invalid_request",
        "denied",
        "policy",
    ]
    .iter()
    .any(|k| s.contains(k))
    {
        "rejected"
    } else if s.contains("context length") || s.contains("context_length") {
        "context"
    } else if [
        "timeout",
        "timed out",
        "overload",
        "unavailable",
        "connection",
        "reset",
        "rate_limit",
        "eof",
        "server_error",
        "error parsing tool",
        "failed to parse tool",
        "busy",
        "broken pipe",
        "temporar",
        "stream interrupted",
        "runner process",
        "429",
        "503",
    ]
    .iter()
    .any(|k| s.contains(k))
    {
        "transient"
    } else {
        "unclassified"
    }
}

#[cfg(test)]
mod integration {
    use super::*;
    #[test]
    fn failures_are_atomic() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("create table sessions(id text,status text,error text);create table goals(session_id text,result text);insert into sessions values('s','running',null);insert into goals values('s','running');")?;
        supervisor::install(&db)?;
        install(&db)?;
        db.execute_batch("insert into supervisor_jobs(session_id,state) values('s','monitored'); begin;update sessions set status='failed',error='cause';")?;
        let read = || {
            db.query_row(
                "select status||':'||result||':'||state from sessions,goals,supervisor_jobs",
                [],
                |r| r.get::<_, String>(0),
            )
        };
        assert_eq!(read()?, "failed:blocked:blocked");
        db.execute_batch("rollback")?;
        assert_eq!(read()?, "running:running:monitored");
        db.execute_batch("update sessions set status='killed'")?;
        assert_eq!(read()?, "killed:stopped:stopped");
        Ok(())
    }
    #[test]
    fn pressure_and_error_scope() {
        assert!(local_host("http://[::1]:11434/v1"));
        assert!(local_host("http://127.0.0.1:11434/v1"));
        assert!(!local_host("http://192.168.0.200:11434/v1"));
        assert_eq!(
            provider_error(&json!({"message":"server temporarily unavailable secret"})),
            "transient"
        );
        assert_eq!(provider_error(&json!("auth failed 503")), "rejected");
    }
}

pub fn local_ollama(e: &V) -> bool {
    let Some(url) = e["base_url"]
        .as_str()
        .and_then(|s| reqwest::Url::parse(s).ok())
    else {
        return false;
    };
    url.port() == Some(11434)
        && (local_host(url.as_str())
            || url
                .host_str()
                .and_then(|h| h.parse::<std::net::Ipv4Addr>().ok())
                .is_some_and(|ip| ip.is_private()))
}

pub fn output_limit(model: &str) -> i64 {
    let name = model.to_ascii_lowercase();
    if name.starts_with("muse-glimmer") {
        4096
    } else if name.starts_with("mistral-5-nano") {
        8192
    } else {
        isolated_m0::MAX_TURN
    }
}
