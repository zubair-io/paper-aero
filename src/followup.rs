use super::*;

// Completed turns retain their checks and audit rows. Only the newest objective
// participates in verification. Messages during active work are still steering.
fn objective(text: &str) -> Vec<V> {
    let request = text.to_lowercase();
    let deploy = ["phone", "physical device", "ios device"]
        .iter()
        .any(|w| request.contains(w))
        && ["deploy", "install", "run ", "launch", "put "]
            .iter()
            .any(|w| request.contains(w));
    let open = request.contains("xcode") && request.contains("open");
    let title: String = text.chars().take(280).collect();
    let mut stages = vec![];
    if open || deploy {
        stages.push(json!({"title":format!("Open the requested project in Xcode and confirm the workspace loaded. {title}"),"mac":"xcode-open"}));
    }
    if deploy {
        stages.push(json!({"title":format!("Use paper-mac ios-devices then ios-device from the same workspace. Verify a signed launch on the approved iPhone. {title}"),"mac":"ios-device"}));
    }
    if stages.is_empty() {
        stages.push(json!({"title":title,"manual":true}));
    }
    stages[0]["followup"] = json!(true);
    stages
}
pub fn begin(tx: &rusqlite::Transaction<'_>, k: &str, text: &str) -> Result<()> {
    use rusqlite::OptionalExtension;
    let old: Option<String> = tx
        .query_row(
            "select stages from goal_plans where session_id=?",
            [k],
            |r| r.get(0),
        )
        .optional()?;
    let new = objective(text);
    if old.is_none() && new[0]["manual"] == true {
        return Ok(());
    }
    let mut list: Vec<V> = serde_json::from_str(old.as_deref().unwrap_or("[]"))?;
    let start = list.len();
    let required = milestones::op(&new[0]).to_string();
    list.extend(new);
    tx.execute("insert into goals(session_id,check_cmd,required_mac,review,since_log) values(?1,'',?2,1,(select coalesce(max(rowid),0) from bridge_audit_logs)) on conflict(session_id) do update set check_cmd='',required_mac=excluded.required_mac,review=1,attempts=0,result='running',evidence='',since_log=excluded.since_log",params![k,required])?;
    tx.execute("insert into goal_plans(session_id,stages,stage) values(?,?,?) on conflict(session_id) do update set version=version+1,stages=excluded.stages,stage=excluded.stage,allowance=(select steps+60 from goals where session_id=excluded.session_id),time_limit_ms=spent_ms+3600000,updated_at=unixepoch()",params![k,json!(list).to_string(),start])?;
    Ok(())
}
pub fn start(plan: &V) -> usize {
    let idx = plan["stage"].as_u64().unwrap_or(0) as usize;
    (0..=idx)
        .rev()
        .find(|i| plan["stages"][*i]["followup"] == true)
        .unwrap_or(0)
}
#[test]
fn no_reused_report() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    db.execute_batch("pragma foreign_keys=off;")?;
    db.execute_batch(include_str!("schema.sql"))?;
    db.execute_batch("insert into goals(session_id,check_cmd,required_mac,review,steps) values('s','test -s old.md','',1,448);insert into goal_plans(session_id,stages) values('s','[{}]');")?;
    let tx = db.transaction()?;
    begin(&tx, "s", "Can you deploy the app to my phone?")?;
    let (check,op,stage,limit):(String,String,i64,i64)=tx.query_row("select check_cmd,required_mac,stage,allowance from goals join goal_plans using(session_id)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
    assert_eq!(
        (check.as_str(), op.as_str(), stage, limit),
        ("", "xcode-open", 1, 508)
    );
    assert_eq!(objective("deploy to my phone")[1]["mac"], "ios-device");
    assert_eq!(objective("open in Xcode").len(), 1);
    assert_eq!(objective("what changed?")[0]["manual"], true);
    Ok(())
}
