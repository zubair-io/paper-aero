use super::*;

pub fn get(a: &Server, k: &str) -> Result<Option<V>> {
    Ok(a.rows("select * from goals where session_id=?", &[k])?
        .pop())
}
pub fn reset(a: &Server, k: &str) -> Result<()> {
    a.change(
        "update goals set attempts=0,since_log=(select coalesce(max(rowid),0) from bridge_audit_logs),result='running',evidence='' where session_id=?",
        [k],
    )?;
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
    let owner = if get(a, k)?.is_some() {
        Some(k.to_owned())
    } else {
        manager::owner(a, k)?
    };
    if let Some(owner) = owner {
        let k = owner.as_str();
        ensure!(
            a.change(
                "update goals set steps=steps+1 where session_id=? and steps<coalesce((select allowance from goal_plans where session_id=goals.session_id),60)",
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
    let rows = operations::history(a, k)?;
    let stage = operations::stage(a, k)?;
    let plan = milestones::plan(a, k)?;
    let routes = plan
        .as_ref()
        .and_then(|p| milestones::current(p)["routes"].as_array());
    let raw = plan
        .as_ref()
        .and_then(|p| milestones::current(p)["rawFiles"].as_u64());
    let mut remaining = routes.cloned().unwrap_or_default();
    let mut seen = false;
    for row in rows.iter().filter(|r| r["stage"] == stage) {
        let args: V = serde_json::from_str(field(row, "args_json")?)?;
        let op = args[0].as_str().unwrap_or("");
        if op == "ios-static" && routes.is_some_and(|names| !names.contains(&args[1])) {
            continue;
        }
        if op == "ios-static" {
            remaining.retain(|pkg| pkg != &args[1]);
        }
        if !seen && op == required && !required.is_empty() {
            seen = true;
            passed = row["status"] == "succeeded"
                && row["exit_code"] == 0
                && raw.is_none_or(|n| row["file_count"] == n)
                && milestones::fresh(a, k, row)?;
            if passed && op == "ios-static" && mac::repeated_demo(&a.dir, &rows, row)? {
                passed = false;
                summary.push(mac::DEMO_REPEAT.to_string());
            }
        }
        denied |= row["status"] == "declined" && op == required;
        if passed && op == required && matches!(op, "xcode-open" | "ios-device") {
            summary.push(field(row, "output")?.chars().take(450).collect());
            break;
        }
        if summary.len() < 5 {
            summary.push(format!("{} {}", row["args_json"], row["status"]));
            if row["status"] == "failed" {
                summary.push(
                    row["output"]
                        .as_str()
                        .unwrap_or("")
                        .chars()
                        .take(500)
                        .collect(),
                );
            }
        }
    }
    if !passed {
        if let Some(n) = raw {
            summary.push(format!("Require delivery of exactly {n} RAW files. Supply the relative fixture folder to ios-static or identify the missing data."));
        }
        summary.push(format!("Missing successful Mac operation {required}"));
        if let Some(next) = remaining.first() {
            summary.push(format!("Try the untested package {next} now. Inspect its Cargo.toml and launcher before requesting ios-static."));
        }
    }
    Ok((passed, denied, summary.join(". ")))
}

pub async fn verify(guest: &agent_tools::Guest<'_>) -> Result<Option<String>> {
    let (a, k) = (guest.a, guest.k);
    ensure!(agent::active(a, k), "Stopped");
    let Some(goal) = get(a, k)? else {
        return Ok(None);
    };
    if goal["result"] == "blocked" {
        return Ok(None);
    }
    if goal["attempts"].as_i64().unwrap_or(0) >= 3 {
        pause(
            a,
            k,
            "Verification budget reached. Resume to run fresh checks.",
        )?;
        return Ok(None);
    }
    if let Some(p) = milestones::plan(a, k)?
        && milestones::current(&p)["manual"] == true
    {
        record(
            a,
            k,
            "review",
            "Follow-up response ready for manual review. No automated acceptance check was set for this request.",
        )?;
        return Ok(None);
    }
    let check = goal["check_cmd"].as_str().unwrap_or("");
    // A check that modifies its own inputs cannot certify the resulting project.
    let managed =
        manager::linked(a, k)? && milestones::plan(a, k)?.is_some_and(|p| p["version"] == 1);
    let mut before = if managed {
        Some(manager::digest(a, k).await?)
    } else {
        None
    };
    let mut checks = vec![];
    let mut ok = true;
    let active_children=!a.rows("with recursive tree(id) as (select id from sessions where parent_session_id=? union all select s.id from sessions s join tree on s.parent_session_id=tree.id) select id from sessions where id in tree and status in ('running','waiting_approval')",&[k])?.is_empty();
    if !active_children && let Some(source) = before.as_deref() {
        match manager::repair_if_blocked(a, k, source).await {
            Ok(Some(updated)) => before = Some(updated),
            Ok(None) => (),
            Err(error) => {
                a.change("update manager_repairs set phase='stopped' where session_id=? and blocked_review is not null",[k])?;
                blocked(a, k, &format!("Automatic repair stopped. {error}"))?;
                return Ok(None);
            }
        }
    }
    let missing = if managed
        && let Some(plan) = milestones::plan(a, k)?
        && plan["stage"].as_u64().unwrap_or(0) + 1
            == plan["stages"].as_array().unwrap().len() as u64
    {
        manager::missing_role(&a.db.lock().unwrap(), k, before.as_deref().unwrap_or(""))?
    } else {
        None
    };
    if active_children {
        checks.push("Wait for all active sub-agents before verification.".to_string());
        ok = false;
    } else if let Some(reason) = missing {
        checks.push(reason);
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
    // A plan opts in to Swift milestone behavior via the marker on its final
    // stage check line; once opted in, approved `swift test` evidence is
    // required for EVERY stage, including the first skeleton. The marker on
    // the current check line also opts in. Unmarked plans are unchanged.
    let plan = milestones::plan(a, k)?;
    let swift_opted_in = plan.as_ref().is_some_and(|p| {
        p["stages"]
            .as_array()
            .and_then(|s| s.last())
            .is_some_and(|stage| swift_test_marker(milestones::check(stage)))
    }) || swift_test_marker(check);
    if managed && swift_opted_in {
        let mut approved = false;
        if let Some(ev) = bridge::swift_test_evidence(a, k)? {
            let decision = ev["human_decision"].as_str().unwrap_or("");
            if decision == "REJECTED" || decision == "EXPIRED" {
                pause(
                    a,
                    k,
                    "swift test approval was rejected or expired. Fix failures and request fresh approval.",
                )?;
                return Ok(None);
            }
            approved = decision == "APPROVED"
                && ev["exit_code"].as_u64() == Some(0)
                && before.is_some()
                && ev["digest"].as_str() == before.as_deref();
        }
        if !approved {
            ok = false;
            checks.push(
                "Missing approved `swift test` evidence: batch all of your edits first, then run `swift test` from the repository root, fix any failures, and request human approval for the current sources. Adding or updating files is never sufficient on its own; only an approved passing `swift test` run matching the current digest counts.".into(),
            );
        } else {
            checks.push(
                "swift test approved: exit code 0 and digest matches the reviewed sources.".into(),
            );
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
    let mut evidence = checks.join("\n");
    if let Some(p) = milestones::plan(a, k)? {
        let index = p["stage"].as_u64().unwrap_or(0) as usize;
        let rows: Vec<_> = operations::history(a, k)?
            .into_iter()
            .filter(|r| r["stage"] == index)
            .collect();
        let negative = !ok && milestones::alternatives_exhausted(milestones::current(&p), &rows);
        // Later edits can break a previously passing check. Re-run prior
        // acceptance tests before advancing, in the same isolated guest.
        let mut invalid = None;
        if ok {
            for i in followup::start(&p)..index {
                let prior = milestones::check(&p["stages"][i]);
                if prior.is_empty() {
                    continue;
                }
                let (out, status) = guest
                    .shell(&format!("set -eo pipefail\n{prior}"), 120)
                    .await?;
                if status != 0 {
                    agent::message(
                        a,
                        k,
                        "tool",
                        &out.chars().take(3000).collect::<String>(),
                        &json!(prior),
                        &V::Null,
                    )?;
                    invalid = Some(i);
                    break;
                }
            }
            if invalid.is_none() {
                invalid = milestones::stale_stage(a, k, &p, true)?;
            }
        }
        if let Some(stale) = invalid {
            milestones::set(a, k, &p, stale)?;
            let reason = format!(
                "Milestone {} inputs changed. Recheck affected work.",
                stale + 1
            );
            milestones::record(a, k, &p, "invalidated", &reason, "")?;
            agent::message(a, k, "system", &reason, &V::Null, &V::Null)?;
            return Ok(Some(milestones::brief(a, k)?));
        }
        if ok
            && index + 1 == p["stages"].as_array().unwrap().len()
            && let Some(source) = before.as_deref()
            && let Some((passed, summary)) = visual::verify(a, k, source).await?
        {
            ok = passed;
            evidence.push_str(&format!("\n{summary}"));
        }
        if managed
            && ok
            && index + 1 == p["stages"].as_array().unwrap().len()
            && let Some(proof) = viewer::automatic(a, k).await?
        {
            ok = proof["passed"] == true;
            evidence.push_str(&format!(
                "\n{}",
                proof["summary"]
                    .as_str()
                    .unwrap_or("Viewer verification returned no summary")
            ));
        }
        let digest = if let Some(before) = before {
            let after = manager::digest(a, k).await?;
            if after != before {
                ok = false;
                evidence.push_str(
                    "\nSource changed during verification. Use read-only checks and retry.",
                );
            }
            after
        } else if ok || negative {
            let root = milestones::root(a, k)?;
            tokio::task::spawn_blocking(move || sources::snapshot(&root, None)).await??
        } else {
            String::new()
        };
        // These commands just ran again on the same inputs as the final check.
        if managed && ok {
            for i in followup::start(&p)..index {
                if !milestones::check(&p["stages"][i]).is_empty() {
                    let mut prior = p.clone();
                    prior["stage"] = json!(i);
                    milestones::record(
                        a,
                        k,
                        &prior,
                        "passed",
                        "Rechecked with later criteria. Exit 0.",
                        &digest,
                    )?;
                }
            }
        }
        milestones::record(
            a,
            k,
            &p,
            if ok {
                "passed"
            } else if negative {
                "finding"
            } else {
                "failed"
            },
            &evidence,
            &digest,
        )?;
        if ok && index + 1 < p["stages"].as_array().unwrap().len() {
            milestones::set(a, k, &p, index + 1)?;
            agent::message(
                a,
                k,
                "system",
                &format!("Milestone {} passed. {evidence}", index + 1),
                &V::Null,
                &V::Null,
            )?;
            return Ok(Some(milestones::brief(a, k)?));
        }
        if negative {
            record(
                a,
                k,
                "review",
                "Both build routes produced compiler diagnostics. Review the logs before accepting a negative finding. No working port has been verified.",
            )?;
            return Ok(None);
        }
    }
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
    if (denied && goal["required_mac"] != "ios-static")
        || attempt >= 3
        || (attempt >= 2 && goal["evidence"] == evidence && goal["required_mac"] != "ios-static")
    {
        let reason = if denied {
            "Host approval declined."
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

pub fn expired(a: &App, k: &str) -> Result<bool> {
    if a.rows("select 1 as expired from bridge_audit_logs b join goals g on b.session_id=g.session_id where b.session_id=? and b.rowid>g.since_log and b.human_decision='EXPIRED' limit 1",&[k])?.is_empty(){return Ok(false)}
    pause(
        a,
        k,
        "Approval expired without a decision. Resume to request fresh approval.",
    )?;
    Ok(true)
}

const SWIFT_TEST_MARKER: &str = "# require: swift test";

/// True when any line of `text` is exactly the opt-in marker.
pub(crate) fn swift_test_marker(text: impl AsRef<str>) -> bool {
    text.as_ref()
        .lines()
        .any(|line| line.trim() == SWIFT_TEST_MARKER)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_swift_test_marker() {
        assert!(swift_test_marker("# require: swift test"));
        assert!(swift_test_marker("swift build\n  # require: swift test\n"));
        assert!(!swift_test_marker("swift build"));
        assert!(!swift_test_marker("# require: swift tests"));
        assert!(!swift_test_marker("echo '# require: swift test'"));
    }
}
