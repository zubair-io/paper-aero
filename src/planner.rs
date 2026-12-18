use super::{App, agent};
use anyhow::{Result, ensure};
use serde_json::{Value as V, json};

const SYSTEM: &str = "You are a planning assistant. Reply with only JSON in the form {\"stages\":[{\"title\":\"...\",\"file\":\"relative/path\"}]}. Propose 2 to 5 ordered milestones toward the objective. Each stage names a concrete deliverable file at a relative path (no leading slash, no .., plain letters, digits, underscore, dot, hyphen or slash only). The final stage must include an actual executable test that verifies the work. When the user requests a native Mac prototype, suggest a Swift Package Manager layout and a packaging script as stages. Do not include commands, secrets or absolute paths.";

pub fn safe_path(raw: &str) -> Result<String> {
    ensure!(!raw.is_empty() && raw.len() <= 512, "Invalid file path");
    ensure!(raw.is_ascii(), "File path must be ASCII");
    ensure!(
        raw.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-' | '/')),
        "File path may only use letters, digits, underscore, dot, hyphen and slash"
    );
    ensure!(
        !raw.starts_with('/') && !raw.ends_with('/'),
        "Invalid file path"
    );
    for seg in raw.split('/') {
        ensure!(
            !seg.is_empty() && seg != "." && seg != "..",
            "Invalid file path"
        );
    }
    Ok(raw.to_string())
}

fn clean(stages: &[V]) -> Result<Vec<V>> {
    ensure!(
        stages.len() >= 2 && stages.len() <= 5,
        "Return 2 to 5 stages"
    );
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for s in stages {
        let title = s["title"].as_str().unwrap_or_default().trim();
        ensure!(
            !title.is_empty() && title.chars().count() <= 500,
            "Invalid stage title"
        );
        ensure!(
            !title.chars().any(|c| c.is_control()),
            "Stage title contains control characters"
        );
        let file = safe_path(s["file"].as_str().unwrap_or_default().trim())?;
        ensure!(seen.insert(file.clone()), "Duplicate file in stages");
        out.push(json!({"title":title,"check":format!("test -s {file}")}));
    }
    Ok(out)
}

pub async fn draft(a: &App, e: &V, model: &str, objective: &str) -> Result<V> {
    let body = json!({"model":model,"response_format":{"type":"json_object"},"messages":[
        {"role":"system","content":SYSTEM},
        {"role":"user","content":objective}
    ]});
    let answer: V = agent::request(a, e, body)
        .await
        .map_err(|_| anyhow::anyhow!("Planner request to the provider failed"))?
        .json()
        .await
        .map_err(|_| anyhow::anyhow!("Planner returned an unreadable response"))?;
    let content = answer["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Planner returned no content"))?;
    let spec: V = serde_json::from_str(content)
        .map_err(|_| anyhow::anyhow!("Planner did not return a usable plan"))?;
    let stages = spec["stages"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| anyhow::anyhow!("Planner returned no stages"))?;
    Ok(json!({"stages":clean(stages)?,"usage":answer["usage"]}))
}

pub async fn action(a: &App, key: &str, v: &V) -> Result<V> {
    let p = a.one("projects", key)?;
    ensure!(!p["id"].is_null(), "Unknown project");
    let objective = v["objective"].as_str().unwrap_or_default().trim();
    ensure!(
        !objective.is_empty() && objective.chars().count() <= 8000,
        "Enter an objective of 1 to 8000 characters"
    );
    let eid = v["endpoint"].as_str().unwrap_or_default().trim();
    let e = a.one("endpoints", eid)?;
    ensure!(
        e["disabled"] == 0 && matches!(e["kind"].as_str(), Some("compatible" | "ollama")),
        "Select an enabled compatible or ollama endpoint"
    );
    let model = v["model"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| e["default_model"].as_str().unwrap_or_default());
    ensure!(!model.is_empty(), "Select a model");
    draft(a, &e, model, objective).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_malicious_paths() {
        for bad in [
            "../etc/passwd",
            "/bin/sh",
            "a/./b",
            "a/../b",
            "a\\b",
            "x;rm -rf //",
            "a//b",
            "",
            "p ät h",
            "$(id)",
        ] {
            assert!(safe_path(bad).is_err(), "accepted {bad:?}");
        }
        assert_eq!(safe_path("src/main.rs").unwrap(), "src/main.rs");
        assert_eq!(safe_path("a-b_c/d.txt").unwrap(), "a-b_c/d.txt");
    }

    #[test]
    fn rejects_empty_data() {
        let err = clean(&[]).unwrap_err();
        assert!(err.to_string().contains("2 to 5"));
        let err = clean(&[json!({"title":" ","file":"a.rs"})]).unwrap_err();
        assert!(!err.to_string().is_empty());
        let err = clean(&[
            json!({"title":"a","file":"x.rs"}),
            json!({"title":"b","file":"x.rs"}),
        ])
        .unwrap_err();
        assert!(err.to_string().contains("Duplicate"));
    }

    #[test]
    fn accepts_valid_response() {
        let spec: V = serde_json::from_str(
            r#"{"stages":[{"title":"Scaffold","file":"Package.swift"},{"title":"Test","file":"Tests/AppTests.swift"}]}"#
        ).unwrap();
        let out = clean(spec["stages"].as_array().unwrap()).unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["check"], json!("test -s Package.swift"));
        assert!(out[1]["title"].as_str().unwrap().len() <= 500);
    }
}
