use super::*;

pub fn price(a: &Server, e: &V) -> Result<[f64; 3]> {
    let stored = a.rows(
        "select rates from model_rates where endpoint_id=? and model=?",
        &[field(e, "id")?, field(e, "default_model")?],
    )?;
    let rates = stored
        .first()
        .and_then(|r| r["rates"].as_str())
        .unwrap_or(field(e, "models_json")?);
    Ok(serde_json::from_str(rates)?)
}

pub fn save(a: &Server, v: &V) -> Result<()> {
    let key = field(v, "id")?;
    let ep = a.one("endpoints", key)?;
    ensure!(
        ep["disabled"] == 0
            && matches!(
                ep["kind"].as_str(),
                Some("compatible" | "openai" | "anthropic" | "ollama")
            ),
        "Select a connected API provider"
    );
    let rates: [f64; 3] =
        serde_json::from_value(v["prices"].clone()).context("Enter three rates")?;
    ensure!(
        rates.iter().all(|r| (0.0..=1e9).contains(r)),
        "Enter valid nonnegative rates"
    );
    a.change(
        "insert or replace into model_rates(endpoint_id,model,rates) values(?,?,?)",
        params![key, field(v, "model")?, json!(rates).to_string()],
    )?;
    Ok(())
}

pub fn report(a: &Server, k: &str, days: &V) -> Result<V> {
    let start = match days.as_u64() {
        Some(7) => "-7 days",
        Some(30) => "-30 days",
        _ => "-200 years",
    };
    let rows=a.rows("select m.*,e.name from model_usage m join sessions s on s.id=m.session_id join endpoints e on e.id=m.endpoint_id where s.project_id=? and m.created_at>=unixepoch('now',?) order by m.id",&[k,start])?;
    Ok(json!({"rows":rows,"rates":a.rows("select * from model_rates",&[])?}))
}

pub fn record(
    a: &Server,
    k: &str,
    e: &V,
    u: &V,
    rates: [f64; 3],
    ms: i64,
    elapsed: i64,
) -> Result<(u64, u64, u64, Option<f64>)> {
    let count = |v: &V| v.as_u64().unwrap_or(0).min(1_000_000_000);
    let input = count(&u["prompt_tokens"]);
    let output = count(&u["completion_tokens"]);
    let cached = count(&u["prompt_tokens_details"]["cached_tokens"]).min(input);
    let cost = if u["prompt_tokens"].is_u64() && u["completion_tokens"].is_u64() {
        pricing::estimate(input, cached, output, rates)
    } else {
        None
    };
    {
        let mut db = a.db.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute("insert into model_usage(session_id,endpoint_id,model,input,cached,output,ms,usd) values(?,?,?,?,?,?,?,?)",params![k,field(e,"id")?,field(e,"default_model")?,input,cached,output,ms,cost])?;
        tx.execute("update sessions set tokens_in=tokens_in+?,tokens_out=tokens_out+?,tokens_cached=tokens_cached+?,context=?,elapsed_ms=? where id=?",params![input,output,cached,input+output,elapsed,k])?;
        rollup_session_cost(&tx, k, cost)?;
        tx.commit()?;
    }
    a.signal("update");
    Ok((input, output, cached, cost))
}

/// Increment a session's accumulated cost. Unknown prices (`None`) leave cost_usd untouched.
pub fn rollup_session_cost(
    conn: &rusqlite::Connection,
    session_id: &str,
    cost: Option<f64>,
) -> rusqlite::Result<()> {
    if let Some(cost) = cost {
        conn.execute(
            "update sessions set cost_usd=cost_usd+? where id=?",
            params![cost, session_id],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_cost_rollup_keeps_cost_when_price_unknown() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "create table sessions (id integer primary key, cost_usd real not null default 0.0, tokens_in integer not null default 0, tokens_out integer not null default 0, tokens_cached integer not null default 0, context integer default 0, elapsed_ms integer not null default 0)",
        )
        .unwrap();
        conn.execute(
            "insert into sessions(id,cost_usd,tokens_in,tokens_out,tokens_cached,context,elapsed_ms) values(1,0.0,0,0,0,0,0)",
            [],
        )
        .unwrap();
        let cost_usd = |c: &rusqlite::Connection| -> f64 {
            c.query_row("select cost_usd from sessions where id=1", [], |r| r.get(0))
                .unwrap()
        };
        rollup_session_cost(&conn, "1", Some(1.5)).unwrap();
        assert_eq!(cost_usd(&conn), 1.5);
        rollup_session_cost(&conn, "1", None).unwrap();
        assert_eq!(cost_usd(&conn), 1.5);
    }
}
