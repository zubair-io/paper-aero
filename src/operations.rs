use super::*;

pub fn stage(a: &Server, k: &str) -> Result<i64> {
    Ok(
        a.rows("select stage from goal_plans where session_id=?", &[k])?
            .first()
            .and_then(|v| v["stage"].as_i64())
            .unwrap_or(0),
    )
}
pub fn history(a: &Server, k: &str) -> Result<Vec<V>> {
    a.rows("select o.id,o.stage,o.status,o.input,f.file_count,f.byte_count,f.digest as fixture_digest,b.relative_cwd,b.args_json,b.exit_code,substr(o.output,1,1200) as output from operations o join bridge_audit_logs b on b.id=o.id left join fixture_receipts f on f.operation_id=o.id where o.session_id=? order by o.rowid desc limit 100",&[k])
}
pub fn mark(a: &Server, log: &str, status: &str, output: &str) -> Result<()> {
    a.change(
        "update operations set status=?,output=?,updated_at=unixepoch() where id=? and status in ('requested','executing')",
        params![status, output, log],
    )?;
    Ok(())
}
pub fn fingerprint(dir: &Path, args: &[String]) -> Result<String> {
    if args[0] == "source" {
        return Ok(args[1..].join("@"));
    }
    sources::snapshot(dir, None)
}
pub fn prior(a: &Server, k: &str, cwd: &str, args: &[String], digest: &str) -> Result<Option<V>> {
    let found=a.rows("select o.id,o.status,o.output from operations o join bridge_audit_logs b on b.id=o.id where o.session_id=? and o.stage=? and b.args_json=? and b.relative_cwd=? and o.input=? order by o.rowid desc limit 1",&[k,&stage(a,k)?.to_string(),&json!(args).to_string(),cwd,digest])?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    match row["status"].as_str() {
        Some("declined") => bail!(
            "Operator declined this operation. Use an alternative or request explicit reconsideration."
        ),
        Some("succeeded") if args[0] == "source" || args[0] == "ios-static" => {
            if args[0] == "source" {
                let sha = field(row, "output")?
                    .split("/sources/")
                    .nth(1)
                    .and_then(|s| s.split_whitespace().next())
                    .context("Missing source ID")?;
                if !sources::base(a, k).join(sha).is_dir() {
                    return Ok(None);
                }
            } else if !a.dir.join(format!("{}.png", field(row, "id")?)).is_file() {
                return Ok(None);
            }
            Ok(Some(json!([
                format!(
                    "Verified operation {} already complete. {}\n",
                    row["id"], row["output"]
                ),
                0
            ])))
        }
        Some("executing" | "interrupted") => bail!(
            "Prior execution outcome unknown. Review operation {} before repeating.",
            row["id"]
        ),
        _ => Ok(None),
    }
}
pub fn finish(a: &Server, k: &str, why: &str) -> Result<()> {
    a.change("update bridge_audit_logs set human_decision=? where session_id=? and verdict='ASK_HUMAN' and human_decision is null",params![why,k])?;
    a.change("update operations set status=case when status='executing' then 'interrupted' else 'cancelled' end,updated_at=unixepoch() where session_id=? and status in ('requested','executing')",[k])?;
    Ok(())
}
pub fn recover(db: &Connection) -> Result<()> {
    db.execute_batch("update sessions set status=case when id in (select session_id from goals) then 'paused' else 'failed' end,error='Runner interrupted. Review host operations before resuming.' where status in ('running','waiting_approval');
    update bridge_audit_logs set human_decision='EXPIRED' where verdict='ASK_HUMAN' and human_decision is null;
    update operations set status=case when status='executing' then 'interrupted' else 'expired' end where status in ('requested','executing');")?;
    Ok(())
}
pub fn decide(a: &Server, key: &str, permit: bool) -> Result<()> {
    ensure!(a.change("update bridge_audit_logs set human_decision=? where id=? and verdict='ASK_HUMAN' and human_decision is null and exists(select 1 from sessions where id=bridge_audit_logs.session_id and status in ('running','waiting_approval'))",params![if permit{"APPROVED"}else{"REJECTED"},key])?==1,"Already resolved or no longer active");
    Ok(())
}

#[test]
fn restart_preserves_unknown_outcomes_and_expires_waiting_requests() -> Result<()> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(include_str!("schema.sql"))?;
    db.execute_batch("PRAGMA foreign_keys=OFF;
 insert into sessions(id,project_id,endpoint_id,model,container_name,task,status,created_at) values ('s','p','e','m','vm','goal','waiting_approval',0);
 insert into goals(session_id,check_cmd,required_mac,review) values ('s','','ios-static',1);
 insert into bridge_audit_logs(id,session_id,binary,args_json,relative_cwd,tier,verdict,reason,created_at,human_decision) values
 ('a','s','paper-mac','[]','','human','ASK_HUMAN','',0,null),
 ('b','s','paper-mac','[]','','human','ASK_HUMAN','',0,'APPROVED');
 insert into operations(id,session_id,stage,input,status) values ('a','s',0,'','requested'),('b','s',0,'','executing');")?;
    recover(&db)?;
    recover(&db)?;
    let read = |sql: &str| db.query_row(sql, [], |r| r.get::<_, String>(0));
    assert_eq!(read("select status from sessions")?, "paused");
    assert_eq!(
        read("select human_decision from bridge_audit_logs where id='a'")?,
        "EXPIRED"
    );
    assert_eq!(
        read("select status from operations where id='a'")?,
        "expired"
    );
    assert_eq!(
        read("select status from operations where id='b'")?,
        "interrupted"
    );
    assert_eq!(
        read("select human_decision from bridge_audit_logs where id='b'")?,
        "APPROVED"
    );
    Ok(())
}
