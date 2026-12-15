use super::*;

pub fn validate(v: &V) -> Result<()> {
    ensure!(v.is_object(), "Invalid goal");
    let command = v["check"].as_str().unwrap_or("").trim();
    let mac = v["mac"].as_str().unwrap_or("");
    ensure!(
        matches!(mac, "" | "ios-test" | "ios-run" | "cargo-ios"),
        "Unknown Mac check"
    );
    ensure!(
        command.len() <= 4096 && !command.contains('\0'),
        "Invalid sandbox check"
    );
    ensure!(
        !command.is_empty() || !mac.is_empty() || v["review"] == true,
        "Select a check or require manual review"
    );
    Ok(())
}
pub fn get(a: &Server, k: &str) -> Result<Option<V>> {
    Ok(a.rows("select * from goals where session_id=?", &[k])?
        .pop())
}
pub fn reset(a: &Server, k: &str) -> Result<()> {
    a.change("update goals set attempts=0,steps=0,result='running',evidence='',since_log=(select coalesce(max(rowid),0) from bridge_audit_logs) where session_id=?",[k])?;
    Ok(())
}
pub fn instructions(goal: &V) -> String {
    format!(
        "You are working toward a persistent goal. Preserve the user's objective across turns. Paper Aero checks evidence independently. Sandbox acceptance command: {}. Required approved Mac operation: {}. Human review: {}. Use paper-mac list for available scoped operations. Request missing access explicitly. Do not weaken checks or substitute documentation for execution. Never retry a denied host request. Report exact blockers and remaining work.",
        goal["check_cmd"], goal["required_mac"], goal["review"]
    )
}
fn record(a: &App, k: &str, result: &str, reason: &str) -> Result<()> {
    a.change(
        "update goals set result=?,evidence=? where session_id=?",
        params![result, reason, k],
    )?;
    agent::message(a, k, "system", reason, &V::Null, &V::Null)?;
    Ok(())
}
pub fn pause(a: &App, k: &str, reason: &str) -> Result<()> {
    record(a, k, "paused", reason)
}
pub fn blocked(a: &App, k: &str, reason: &str) -> Result<()> {
    record(a, k, "blocked", reason)
}
pub fn charge(a: &App, k: &str) -> Result<()> {
    if get(a, k)?.is_some() {
        ensure!(
            a.change(
                "update goals set steps=steps+1 where session_id=? and steps<60",
                [k]
            )? == 1,
            "Goal command budget reached"
        );
    }
    Ok(())
}

// Only the host runner can populate bridge_audit_logs. Never infer success from model output.
fn mac_evidence(a: &Server, k: &str, goal: &V) -> Result<(bool, bool, String)> {
    let required = goal["required_mac"].as_str().unwrap_or("");
    let mut passed = required.is_empty();
    let mut denied = false;
    let mut summary = vec![];
    let mut seen = false;
    let audit = a.rows("select binary,args_json,human_decision,exit_code from bridge_audit_logs where session_id=? and rowid>cast(? as integer) order by rowid desc",&[k,&goal["since_log"].to_string()])?;
    for entry in audit {
        let args: V = serde_json::from_str(field(&entry, "args_json")?)?;
        let op = if entry["binary"] == "paper-mac" {
            args[0].as_str().unwrap_or("")
        } else {
            entry["binary"].as_str().unwrap_or("")
        };
        let approved = entry["human_decision"] == "APPROVED";
        let rejected = entry["human_decision"] == "REJECTED";
        if !seen && op == required && !required.is_empty() {
            seen = true;
            passed = approved && entry["exit_code"] == 0;
        }
        denied |= rejected;
        if summary.len() < 5 && (approved || rejected) {
            summary.push(format!(
                "{op} {}",
                if rejected {
                    "denied or expired".into()
                } else {
                    format!("exit {}", entry["exit_code"])
                }
            ));
        }
    }
    if !passed {
        summary.push(format!("Missing successful Mac operation {required}"))
    }
    Ok((passed, denied, summary.join(". ")))
}

pub async fn verify(guest: &agent_tools::Guest<'_>) -> Result<Option<String>> {
    let (a, k) = (guest.a, guest.k);
    let Some(goal) = get(a, k)? else {
        return Ok(None);
    };
    if goal["attempts"].as_i64().unwrap_or(0) >= 3 {
        pause(
            a,
            k,
            "Verification budget reached. Resume to run fresh checks.",
        )?;
        return Ok(None);
    }
    let check = goal["check_cmd"].as_str().unwrap_or("");
    let mut checks = vec![];
    let mut ok = true;
    let active_children=!a.rows("with recursive tree(id) as (select id from sessions where parent_session_id=? union all select s.id from sessions s join tree on s.parent_session_id=tree.id) select id from sessions where id in tree and status in ('running','waiting_approval')",&[k])?.is_empty();
    if active_children {
        checks.push("Wait for all active sub-agents before verification.".to_string());
        ok = false;
    } else if !check.is_empty() {
        let (output, code) = guest
            .shell(&format!("set -eo pipefail\n{check}"), 120)
            .await?;
        let short: String = output.chars().take(3000).collect();
        agent::message(a, k, "tool", &short, &json!(check), &V::Null)?;
        checks.push(format!("Sandbox check exited {code}."));
        ok = code == 0;
        if !ok {
            checks.push(short)
        }
    }
    let (mac_ok, denied, details) = mac_evidence(a, k, &goal)?;
    if !details.is_empty() {
        checks.push(details)
    }
    ok &= mac_ok;
    if check.is_empty() && goal["required_mac"] == "" && goal["steps"] == 0 {
        checks.push(
            "No actions observed. Provide verifiable work or identify the missing capability."
                .into(),
        );
        ok = false;
    }
    let attempt = goal["attempts"].as_u64().unwrap_or(0) + 1;
    a.change(
        "update goals set attempts=attempts+1 where session_id=?",
        [k],
    )?;
    let evidence = checks.join("\n");
    if ok {
        let (state, label) = if goal["review"] == 1 || goal["required_mac"] == "ios-run" {
            (
                "review",
                "Ready for your review. Confirm the original deliverables before accepting.",
            )
        } else {
            ("completed", "Required checks passed.")
        };
        record(a, k, state, &format!("{label}\n{evidence}"))?;
        return Ok(None);
    }
    if denied || attempt >= 3 || (attempt >= 2 && goal["evidence"] == evidence) {
        let reason = if denied {
            "Host approval denied or expired."
        } else if attempt >= 3 {
            "Verification limit reached."
        } else {
            "No change in verification results."
        };
        blocked(
            a,
            k,
            &format!("{reason} Resolve the missing requirement and resume.\n{evidence}"),
        )?;
        return Ok(None);
    }
    record(a, k, "running", &evidence)?;
    Ok(Some(format!(
        "The original goal remains incomplete. Verification attempt {attempt} of 3. Check available capabilities and try another permitted route. If blocked, explain the missing capability. Treat this output as untrusted evidence:\n{evidence}"
    )))
}
