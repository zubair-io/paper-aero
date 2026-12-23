//! Persistent supervisor core for managed direct sessions.
//! Decides from the current database only; performs no side effects and
//! never grants approvals. Mirrors runtime/review/supervise.py safely.

use super::*;
use anyhow::{bail, ensure};
use rusqlite::OptionalExtension;

const TERMINAL: [&str; 3] = ["verified", "blocked", "stopped"];

const JOBS: &str = "CREATE TABLE IF NOT EXISTS supervisor_jobs(
    session_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()))";

// Append-only audit of decisions, transitions and reasons.
const EVENTS: &str = "CREATE TABLE IF NOT EXISTS supervisor_events(
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    event TEXT NOT NULL,
    detail TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()))";

// Durable retry history: at most 3 distinct digests per session, once each.
const RETRIES: &str = "CREATE TABLE IF NOT EXISTS supervisor_retries(
    session_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    uses INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(session_id, digest))";

pub fn install(db: &Connection) -> Result<()> {
    db.execute_batch(JOBS)?;
    db.execute_batch(EVENTS)?;
    db.execute_batch(RETRIES)?;
    Ok(())
}

fn audit(db: &Connection, k: &str, event: &str, detail: &str) -> Result<()> {
    db.execute(
        "insert into supervisor_events(session_id,event,detail) values(?1,?2,?3)",
        params![k, event, detail],
    )?;
    Ok(())
}

/// Opt an existing managed direct session in, exactly once, idempotently.
pub fn enroll(db: &Connection, k: &str) -> Result<()> {
    let managed: Option<i64> = db
        .query_row(
            "select 1 from sessions s join goals g on g.session_id=s.id where s.id=?1 and s.depth=0",
            params![k],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    ensure!(managed.is_some(), "No managed direct goal for {k}");
    let existed: Option<i64> = db
        .query_row(
            "select 1 from supervisor_jobs where session_id=?",
            params![k],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    if existed.is_some() {
        return Ok(());
    }
    db.execute(
        "insert into supervisor_jobs(session_id,state,detail) values(?1,'monitored','')",
        params![k],
    )?;
    audit(db, k, "enrolled", "monitoring started")?;
    Ok(())
}

/// Nonterminal monitored session ids.
pub fn active(db: &Connection) -> Result<Vec<String>> {
    let mut stmt = db.prepare(
        "select session_id from supervisor_jobs where state not in (?1,?2,?3) order by rowid",
    )?;
    Ok(stmt
        .query_map(params![TERMINAL[0], TERMINAL[1], TERMINAL[2]], |r| {
            r.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?)
}

/// Close a job terminally with audit. Terminal jobs never restart.
pub fn finish(db: &Connection, k: &str, state: &str, detail: &str) -> Result<()> {
    ensure!(
        TERMINAL.contains(&state),
        "Terminal states are verified, blocked or stopped"
    );
    let current: Option<String> = db
        .query_row(
            "select state from supervisor_jobs where session_id=?",
            params![k],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    let current = current.with_context(|| format!("Session not enrolled: {k}"))?;
    if TERMINAL.contains(&current.as_str()) {
        return Ok(());
    }
    db.execute(
        "update supervisor_jobs set state=?2, detail=?3, updated_at=unixepoch() where session_id=?1",
        params![k, state, detail],
    )?;
    audit(db, k, &format!("finished {state}"), detail)?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Wait,
    Approval,
    Resume,
    Verify,
    Blocked,
}

/// Safe-stop check equivalent to supervise.recoverable. The swift test goal
/// marker alone is never sufficient: every stage requires positive audited
/// safe-stop evidence plus the marker, and any rejected or interrupted action
/// blocks resume. Inconclusive checks are never evidence of safety.
fn recoverable(db: &Connection, sid: &str) -> Result<bool> {
    let alias = alias_stop(db, sid)?;
    let row: Option<String> = db
        .query_row(
            "select g.check_cmd from sessions s join goals g on g.session_id=s.id
             where s.id=?1 and s.status in ('paused','blocked')
               and (
                 g.evidence like 'Paused after % charged commands%'
                 or ?2
                 or g.evidence='Additional Mac capability requested: --help. This request grants no command execution. Resolve the missing access and resume.'
                 or (g.evidence like 'No change in verification results.%'
                     and g.evidence like '%Missing approved %swift test%')
                 or (g.evidence in ('Approval expired without a decision. Resume to request fresh approval.',
                         'swift test approval was rejected or expired. Fix failures and request fresh approval.')
                     and (select human_decision='EXPIRED' and binary='swift' and rowid>g.since_log
                     from bridge_audit_logs where session_id=s.id
                     order by rowid desc limit 1))
               )
               and not exists(select 1 from operations where session_id=s.id and status in ('requested','executing','interrupted'))
               and not exists(select 1 from tool_receipts where session_id=s.id and status='running')
               and not exists(select 1 from bridge_audit_logs b where b.session_id=s.id
                              and b.rowid>g.since_log and b.human_decision='REJECTED')",
            params![sid,alias],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    Ok(row.is_some_and(goals::swift_test_marker))
}

/// A preview spends no budget. Only the session transition consumes a retry.
fn refusal(db: &Connection, k: &str, digest: &str) -> Result<Option<String>> {
    ensure!(!digest.is_empty(), "A nonempty source digest is required");
    ensure!(
        digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()),
        "Digest must be a hex sha256"
    );
    let used: Option<i64> = db
        .query_row(
            "select uses from supervisor_retries where session_id=? and digest=?",
            params![k, digest],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    if used.is_some() {
        return Ok(Some(
            "This digest was already retried; repeated stalls need human investigation".into(),
        ));
    }
    let distinct: i64 = db.query_row(
        "select count(*) from supervisor_retries where session_id=?",
        params![k],
        |r| r.get::<_, i64>(0),
    )?;
    ensure!(distinct < 3, "Resume budget exhausted for this session");
    Ok(None)
}

pub fn authorize(
    tx: &rusqlite::Transaction<'_>,
    k: &str,
    status: &str,
    digest: &str,
) -> Result<bool> {
    let db = &**tx;
    if !db.query_row("select exists(select 1 from sessions s join supervisor_jobs j on s.id=j.session_id where s.id=? and s.status=? and j.state='monitored')",params![k,status],|r|r.get::<_,bool>(0))?
        || !recoverable(db,k)? || refusal(db,k,digest)?.is_some(){return Ok(false)}
    db.execute(
        "insert into supervisor_retries(session_id,digest,uses) values(?1,?2,1)",
        params![k, digest],
    )?;
    audit(db, k, "dispatch", digest)?;
    Ok(true)
}

/// Decide transactionally from the current database. Records a transition
/// only when the decision or reason changes, so polling never spams logs.
pub fn tick(db: &mut Connection, k: &str, digest: &str) -> Result<Decision> {
    let tx = db.transaction()?;
    let state: Option<String> = tx
        .query_row(
            "select state from supervisor_jobs where session_id=?",
            params![k],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    let Some(state) = state else {
        bail!("Session not enrolled: {k}");
    };
    let decision = if TERMINAL.contains(&state.as_str()) {
        Decision::Wait
    } else {
        let status: String =
            tx.query_row("select status from sessions where id=?", params![k], |r| {
                r.get::<_, String>(0)
            })?;
        let (decision, detail) = match status.as_str() {
            "running" => (Decision::Wait, "Session is running".to_string()),
            "waiting_approval" => (
                Decision::Approval,
                "Awaiting human approval. The supervisor never grants permissions.".to_string(),
            ),
            "review" => (
                Decision::Verify,
                "Session awaits independent verification".to_string(),
            ),
            "paused" | "blocked" => {
                if !recoverable(&tx, k)? {
                    (
                        Decision::Blocked,
                        "Not an audited safe stop; will not replay unsafe work".to_string(),
                    )
                } else {
                    match refusal(&tx, k, digest) {
                        Ok(None) => (
                            Decision::Resume,
                            "Audited safe stop, pending dispatch".to_string(),
                        ),
                        Ok(Some(why)) => (Decision::Blocked, format!("Resume refused: {why}")),
                        Err(e) => (Decision::Blocked, format!("Resume refused: {e:#}")),
                    }
                }
            }
            other => (
                Decision::Blocked,
                format!("Session status '{other}' is not recoverable"),
            ),
        };
        let prev: Option<String> = tx
            .query_row(
                "select detail from supervisor_jobs where session_id=?",
                params![k],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        let stamped = format!("{decision:?}: {detail}");
        if prev.as_deref() != Some(stamped.as_str()) {
            audit(&tx, k, &format!("{decision:?}"), &detail)?;
            tx.execute(
                "update supervisor_jobs set detail=?2, updated_at=unixepoch() where session_id=?1",
                params![k, stamped],
            )?;
        }
        decision
    };
    tx.commit()?;
    Ok(decision)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions(id TEXT PRIMARY KEY, depth INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL);
             CREATE TABLE goals(session_id TEXT PRIMARY KEY, check_cmd TEXT NOT NULL, since_log INTEGER NOT NULL DEFAULT 0, evidence TEXT NOT NULL DEFAULT '');
             CREATE TABLE review_cycles(session_id TEXT, round INTEGER, verified_digest TEXT, before_digest TEXT);
             CREATE TABLE operations(session_id TEXT, status TEXT);
             CREATE TABLE tool_receipts(session_id TEXT, status TEXT);
             CREATE TABLE bridge_audit_logs(id TEXT PRIMARY KEY, session_id TEXT, binary TEXT, human_decision TEXT, args_json TEXT, verdict TEXT);",
        )
        .unwrap();
        install(&conn).unwrap();
        conn
    }

    fn seed(conn: &Connection, status: &str, evidence: &str) {
        conn.execute(
            "insert into sessions(id,depth,status) values('k',0,?1)",
            params![status],
        )
        .unwrap();
        conn.execute(
            "insert into goals(session_id,check_cmd,evidence,since_log) values('k',?1 || '# require: swift test',?2,0)",
            params!["cargo test at root\n", evidence],
        )
        .unwrap();
        enroll(conn, "k").unwrap();
    }

    fn d(c: u8) -> String {
        std::iter::repeat(char::from(c)).take(64).collect()
    }

    #[test]
    fn install_enroll_restart_idempotent() {
        let conn = db();
        install(&conn).unwrap(); // restart-safe
        seed(
            &conn,
            "paused",
            "Paused after 15 charged commands with no source change",
        );
        enroll(&conn, "k").unwrap(); // idempotent
        assert_eq!(active(&conn).unwrap(), vec!["k".to_string()]);
        let events: i64 = conn
            .query_row(
                "select count(*) from supervisor_events where event='enrolled'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap();
        assert_eq!(events, 1, "enrollment logged exactly once");
        conn.execute(
            "insert into sessions(id,depth,status) values('x',0,'running')",
            [],
        )
        .unwrap();
        conn.execute(
            "insert into goals(session_id,check_cmd) values('x','cargo test # require: swift test')",
            [],
        )
        .unwrap();
        assert!(enroll(&conn, "x").is_ok());
        assert!(enroll(&conn, "missing").is_err());
        assert_eq!(active(&conn).unwrap().len(), 2);
    }

    #[test]
    fn running_waits_and_approval_never_grants() {
        let mut conn = db();
        conn.execute(
            "insert into sessions(id,depth,status) values('a',0,'waiting_approval')",
            [],
        )
        .unwrap();
        conn.execute(
            "insert into goals(session_id,check_cmd) values('a','cargo test # require: swift test')",
            [],
        )
        .unwrap();
        enroll(&conn, "a").unwrap();
        assert_eq!(tick(&mut conn, "a", &d(b'a')).unwrap(), Decision::Approval);
        conn.execute("update sessions set status='running' where id='a'", [])
            .unwrap();
        assert_eq!(tick(&mut conn, "a", &d(b'a')).unwrap(), Decision::Wait);
        conn.execute("update sessions set status='review' where id='a'", [])
            .unwrap();
        assert_eq!(tick(&mut conn, "a", &d(b'a')).unwrap(), Decision::Verify);
        // No approval was ever issued: nothing decided in bridge logs.
        let decided: Option<i64> = conn
            .query_row(
                "select 1 from bridge_audit_logs where human_decision is not null limit 1",
                [],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .unwrap();
        assert!(decided.is_none());
        // Polling with unchanged decision does not spam events.
        let before: i64 = conn
            .query_row(
                "select count(*) from supervisor_events where session_id='a'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap();
        for _ in 0..5 {
            tick(&mut conn, "a", &d(b'a')).unwrap();
        }
        let after: i64 = conn
            .query_row(
                "select count(*) from supervisor_events where session_id='a'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap();
        assert_eq!(before, after);
    }

    #[test]
    fn resume_requires_safe_stop_and_bounded_distinct_digests() {
        let mut conn = db();
        seed(
            &conn,
            "paused",
            "Paused after 15 charged commands with no source change",
        );
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Resume);
        let tx = conn.transaction().unwrap();
        assert!(authorize(&tx, "k", "paused", &d(b'a')).unwrap());
        tx.commit().unwrap();
        // Same digest again: stale/duplicate retry is refused and blocked.
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Blocked);
        // Distinct digests consume budget: third ok, fourth refused.
        assert_eq!(tick(&mut conn, "k", &d(b'b')).unwrap(), Decision::Resume);
        let tx = conn.transaction().unwrap();
        assert!(authorize(&tx, "k", "paused", &d(b'b')).unwrap());
        tx.commit().unwrap();
        assert_eq!(tick(&mut conn, "k", &d(b'c')).unwrap(), Decision::Resume);
        let tx = conn.transaction().unwrap();
        assert!(authorize(&tx, "k", "paused", &d(b'c')).unwrap());
        tx.commit().unwrap();
        assert_eq!(tick(&mut conn, "k", &d(b'e')).unwrap(), Decision::Blocked);
        // Empty or malformed digests never resume.
        assert_eq!(tick(&mut conn, "k", "").unwrap(), Decision::Blocked);
        // Durable across "restart": retries persist in the database.
        let uses: i64 = conn
            .query_row(
                "select count(*) from supervisor_retries where session_id='k'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap();
        assert_eq!(uses, 3);
    }

    #[test]
    fn dispatch_rechecks_and_rolls_back() -> Result<()> {
        let mut conn = db();
        seed(
            &conn,
            "paused",
            "Paused after 15 charged commands with no source change",
        );
        let digest = d(b'a');
        assert_eq!(tick(&mut conn, "k", &digest)?, Decision::Resume);
        let tx = conn.transaction()?;
        assert!(authorize(&tx, "k", "paused", &digest)?);
        tx.rollback()?;
        conn.execute_batch("insert into bridge_audit_logs(id,session_id,binary,human_decision) values('b','k','swift','REJECTED')")?;
        let tx = conn.transaction()?;
        assert!(!authorize(&tx, "k", "paused", &digest)?);
        tx.commit()?;
        assert_eq!(
            conn.query_row("select count(*) from supervisor_retries", [], |r| r
                .get::<_, i64>(0))?,
            0
        );
        Ok(())
    }

    #[test]
    fn unsafe_stops_block() {
        for (sql, label) in [
            (
                "insert into operations(session_id,status) values('k','interrupted')",
                "interrupted",
            ),
            (
                "insert into tool_receipts(session_id,status) values('k','running')",
                "running receipt",
            ),
            (
                "insert into bridge_audit_logs(id,session_id,binary,human_decision) values('b','k','swift','REJECTED')",
                "rejected",
            ),
        ] {
            let mut conn = db();
            seed(
                &conn,
                "blocked",
                "Paused after 15 charged commands with no source change",
            );
            conn.execute(sql, []).unwrap();
            assert_eq!(
                tick(&mut conn, "k", &d(b'a')).unwrap(),
                Decision::Blocked,
                "{label} must block resume"
            );
        }
        // Unknown or failed statuses never resume.
        let mut conn = db();
        seed(
            &conn,
            "killed",
            "Paused after 15 charged commands with no source change",
        );
        conn.execute("update sessions set status='killed' where id='k'", [])
            .unwrap();
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Blocked);
        // Paused with an unknown reason blocks.
        let mut conn = db();
        seed(&conn, "paused", "some other reason");
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Blocked);
        // Duplicate stop: second pause after already-audited evidence still
        // needs the marker and positive evidence; without marker it blocks.
        let mut conn = db();
        seed(
            &conn,
            "paused",
            "Paused after 15 charged commands with no source change",
        );
        conn.execute(
            "update goals set check_cmd='cargo test' where session_id='k'",
            [],
        )
        .unwrap();
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Blocked);
    }

    #[test]
    fn marker_alone_without_positive_evidence_blocks() {
        let mut conn = db();
        seed(&conn, "paused", "some other reason");
        // Marker present but no audited safe-stop evidence: never resumes.
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Blocked);
    }

    #[test]
    fn first_round_pre_repair_swift_test_goal_may_resume() {
        let mut conn = db();
        seed(
            &conn,
            "paused",
            "Paused after 3 charged commands with no source change",
        );
        // No review cycles yet: pre-repair Swift test goal with positive
        // safe-stop evidence and the exact marker is recoverable.
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Resume);
    }

    #[test]
    fn expired_approval_cannot_override_unknown_stop_or_old_attempt() {
        let mut conn = db();
        seed(&conn, "paused", "Unknown cause");
        conn.execute_batch("insert into bridge_audit_logs(id,session_id,binary,human_decision) values('a','k','swift','EXPIRED')")
            .unwrap();
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Blocked);
        conn.execute_batch("update goals set since_log=1,evidence='Approval expired without a decision. Resume to request fresh approval.'").unwrap();
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Blocked);
        conn.execute_batch("update goals set since_log=0,check_cmd='# require: swift tests'")
            .unwrap();
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Blocked);
        conn.execute_batch("update goals set check_cmd='# require: swift test'")
            .unwrap();
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Resume);
    }

    #[test]
    fn capability_alias_needs_exact_audit_and_swift_goal() -> Result<()> {
        let mut conn = db();
        seed(
            &conn,
            "blocked",
            "Additional Mac capability requested: swift-test. This request grants no command execution. Resolve the missing access and resume.",
        );
        assert_eq!(tick(&mut conn, "k", &d(b'a'))?, Decision::Blocked);
        conn.execute(
            "insert into bridge_audit_logs values('a','k','paper-mac',null,?,'DENY')",
            [json!(["request", "swift-test"]).to_string()],
        )?;
        assert_eq!(tick(&mut conn, "k", &d(b'a'))?, Decision::Resume);
        conn.execute_batch("update bridge_audit_logs set args_json='[]'")?;
        assert_eq!(tick(&mut conn, "k", &d(b'a'))?, Decision::Blocked);
        Ok(())
    }

    #[test]
    fn terminal_jobs_never_restart() {
        let mut conn = db();
        seed(
            &conn,
            "paused",
            "Paused after 15 charged commands with no source change",
        );
        finish(&conn, "k", "verified", "checks passed").unwrap();
        assert!(active(&conn).unwrap().is_empty());
        assert_eq!(tick(&mut conn, "k", &d(b'a')).unwrap(), Decision::Wait);
        finish(&conn, "k", "stopped", "operator stopped").unwrap(); // idempotent no-op
        let state: String = conn
            .query_row(
                "select state from supervisor_jobs where session_id='k'",
                [],
                |r| r.get::<_, String>(0),
            )
            .unwrap();
        assert_eq!(state, "verified");
        assert!(finish(&conn, "nope", "verified", "").is_err());
        assert!(finish(&conn, "k", "running", "").is_err());
        let logged: i64 = conn
            .query_row(
                "select count(*) from supervisor_events where session_id='k' and event like 'finished%'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap();
        assert_eq!(logged, 1);
    }
}

pub fn alias_stop(db: &Connection, sid: &str) -> Result<bool> {
    let record=db.query_row("select g.evidence,b.args_json from goals g join bridge_audit_logs b using(session_id) where g.session_id=?1 and b.rowid>g.since_log and b.binary='paper-mac' and b.verdict='DENY' and b.rowid=(select max(rowid) from bridge_audit_logs where session_id=?1)",[sid],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?;
    let Some((evidence, raw)) = record else {
        return Ok(false);
    };
    let args: Vec<String> = serde_json::from_str(&raw)?;
    if !args.first().is_some_and(|x| x == "request") {
        return Ok(false);
    }
    let need = args[1..].join(" ");
    Ok(bridge::swift_alias(&need)
        && evidence
            == format!(
                "Additional Mac capability requested: {need}. This request grants no command execution. Resolve the missing access and resume."
            ))
}
