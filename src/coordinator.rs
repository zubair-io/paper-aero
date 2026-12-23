use anyhow::{Context, Result, bail};

const MAX_STAGES: usize = 6;
const MAX_TITLE_LEN: usize = 240;
const MAX_FILE_LEN: usize = 200;
const MAX_REPAIRS: usize = 2;

/// Validate untrusted model JSON of the form:
/// `{"stages":[{"title":"...","file":"relative/path"}, ...]}`
///
/// Returns ordered `(title, file)` tuples on success.
pub fn plan(v: &serde_json::Value) -> Result<Vec<(String, String)>> {
    let stages = v
        .get("stages")
        .and_then(|s| s.as_array())
        .context("missing or invalid 'stages' array")?;

    if stages.is_empty() {
        bail!("at least one stage is required");
    }
    if stages.len() > MAX_STAGES {
        bail!("too many stages: maximum is {MAX_STAGES}");
    }

    let mut seen_files: Vec<String> = Vec::with_capacity(stages.len());
    let mut out: Vec<(String, String)> = Vec::with_capacity(stages.len());

    for (idx, stage) in stages.iter().enumerate() {
        let title_raw = stage
            .get("title")
            .and_then(|t| t.as_str())
            .with_context(|| format!("stage {idx} is missing a string 'title'"))?;
        let file_raw = stage
            .get("file")
            .and_then(|f| f.as_str())
            .with_context(|| format!("stage {idx} is missing a string 'file'"))?;

        let title = validate_title(title_raw)
            .with_context(|| format!("stage {idx} has an invalid title"))?;
        let file =
            validate_file(file_raw).with_context(|| format!("stage {idx} has an invalid file"))?;

        if seen_files.iter().any(|f| f.eq_ignore_ascii_case(&file)) {
            bail!("duplicate file: {file}");
        }
        seen_files.push(file.clone());
        out.push((title, file));
    }

    Ok(out)
}

fn validate_title(raw: &str) -> Result<String> {
    if !raw.is_ascii() {
        bail!("title must be ASCII");
    }
    if raw.chars().any(|c| c.is_control()) {
        bail!("title contains control characters");
    }
    let title = raw.trim();
    if title.is_empty() {
        bail!("title must not be empty");
    }
    if title.len() < 3 {
        bail!("title is too short to be meaningful");
    }
    if title.len() > MAX_TITLE_LEN {
        bail!("title exceeds {MAX_TITLE_LEN} characters");
    }
    // Reject shell syntax / markup-like metacharacters in titles as well.
    if title.chars().any(|c| {
        matches!(
            c,
            ';' | '&'
                | '|'
                | '$'
                | '`'
                | '\\'
                | '"'
                | '\''
                | '<'
                | '>'
                | '('
                | ')'
                | '{'
                | '}'
                | '*'
                | '?'
                | '~'
                | '#'
                | '!'
                | '\n'
                | '\r'
                | '\t'
        )
    }) {
        bail!("title contains forbidden characters");
    }
    // Must contain at least one alphabetic character (meaningful, not just punctuation).
    if !title.chars().any(|c| c.is_ascii_alphabetic()) {
        bail!("title must contain letters");
    }
    Ok(title.to_string())
}

fn validate_file(raw: &str) -> Result<String> {
    if raw.is_empty() {
        bail!("file must not be empty");
    }
    if raw.len() > MAX_FILE_LEN {
        bail!("file exceeds {MAX_FILE_LEN} characters");
    }
    if !raw.is_ascii() {
        bail!("file must be ASCII");
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("file must not contain whitespace or control characters");
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        bail!("file must be a relative path");
    }
    if raw.contains('\\') {
        bail!("file must use '/' separators only");
    }
    // Shell syntax and glob / expansion metacharacters.
    if raw.chars().any(|c| {
        matches!(
            c,
            ';' | '&'
                | '|'
                | '$'
                | '`'
                | '"'
                | '\''
                | '<'
                | '>'
                | '('
                | ')'
                | '{'
                | '}'
                | '*'
                | '?'
                | '~'
                | '#'
                | '!'
                | '='
                | '%'
                | '^'
                | ':'
                | '@'
        )
    }) {
        bail!("file contains forbidden shell or special characters");
    }
    if raw.contains("//") || raw.ends_with('/') || raw.ends_with('.') {
        bail!("file has an invalid path structure");
    }

    for component in raw.split('/') {
        if component.is_empty() {
            bail!("file contains an empty path component");
        }
        if component == "." || component == ".." {
            bail!("file contains traversal or current-directory component");
        }
        if component.starts_with('.') {
            bail!("file contains a dotfile or hidden component");
        }
        if !component
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        {
            bail!("file component contains forbidden characters");
        }
        // A component consisting only of dots is already caught above,
        // but guard against names like "a..b" being treated as traversal-adjacent.
        if component.contains("..") {
            bail!("file component contains '..'");
        }
    }

    Ok(raw.to_string())
}

/// Execution state machine decision.
///
/// Priority: invalid counts / exhausted repairs -> failure -> incomplete -> unverified -> review.
pub fn decide(
    done: usize,
    total: usize,
    failed: bool,
    verified: bool,
    repairs: usize,
) -> &'static str {
    if total == 0 || done > total || repairs > MAX_REPAIRS {
        return "blocked";
    }
    // Failure beats proof.
    if failed {
        if repairs < MAX_REPAIRS {
            return "repair";
        }
        return "blocked";
    }
    if done < total {
        return "dispatch";
    }
    if !verified {
        return "verify";
    }
    "review"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(s: &str) -> serde_json::Value {
        serde_json::from_str(s).unwrap()
    }

    #[test]
    fn valid_plan_returns_ordered_tuples() {
        let v = json(
            r#"{"stages":[{"title":"Write core","file":"src/core.rs"},{"title":"Add tests","file":"tests/core.rs"}]}"#,
        );
        let p = plan(&v).unwrap();
        assert_eq!(
            p,
            vec![
                ("Write core".to_string(), "src/core.rs".to_string()),
                ("Add tests".to_string(), "tests/core.rs".to_string()),
            ]
        );
    }

    #[test]
    fn rejects_malicious_paths() {
        for file in [
            "../escape.rs",
            "src/../../escape.rs",
            "/absolute/path.rs",
            ".hidden/file.rs",
            "src/.hidden.rs",
            "src/file name.rs",
            "src/file;rm -rf .rs",
            "src/file$(whoami).rs",
            "src/file`id`.rs",
            "src/file|cat.rs",
            "src\\windows.rs",
            "src//double.rs",
            "./src/file.rs",
            "src/../file.rs",
            "src/file*.rs",
            "src/file?.rs",
            "src/file~.rs",
            "src/file.rs ",
            "",
            "src/",
            "src/file..rs",
        ] {
            let v = serde_json::json!({"stages":[{"title":"Do work","file":file}]});
            assert!(plan(&v).is_err(), "should reject {file:?}");
        }
    }

    #[test]
    fn rejects_duplicate_files() {
        let v = json(
            r#"{"stages":[{"title":"First task","file":"src/a.rs"},{"title":"Second task","file":"src/a.rs"}]}"#,
        );
        assert!(plan(&v).is_err());
    }

    #[test]
    fn rejects_bad_stage_counts_and_titles() {
        assert!(plan(&json(r#"{"stages":[]}"#)).is_err());
        assert!(plan(&json(r#"{}"#)).is_err());
        assert!(plan(&json(r#"{"stages":[{"title":"","file":"a.rs"}]}"#)).is_err());
        assert!(plan(&json(r#"{"stages":[{"title":"ab","file":"a.rs"}]}"#)).is_err());
        assert!(plan(&json(r#"{"stages":[{"title":"123","file":"a.rs"}]}"#)).is_err());
        assert!(plan(&json(r#"{"stages":[{"title":"Do; work","file":"a.rs"}]}"#)).is_err());
        assert!(plan(&json(r#"{"stages":[{"title":"Do work","file":"a.rs"},{"title":"More work","file":"b.rs"},{"title":"Third work","file":"c.rs"},{"title":"Fourth work","file":"d.rs"},{"title":"Fifth work","file":"e.rs"},{"title":"Sixth work","file":"f.rs"},{"title":"Seventh work","file":"g.rs"}]}"#)).is_err());
    }

    #[test]
    fn decide_dispatch_and_verify() {
        assert_eq!(decide(0, 3, false, false, 0), "dispatch");
        assert_eq!(decide(2, 3, false, false, 0), "dispatch");
        assert_eq!(decide(3, 3, false, false, 0), "verify");
        assert_eq!(decide(3, 3, false, true, 0), "review");
    }

    #[test]
    fn decide_failure_beats_proof_and_repairs_exhaust() {
        assert_eq!(decide(3, 3, true, true, 0), "repair");
        assert_eq!(decide(1, 3, true, true, 1), "repair");
        assert_eq!(decide(1, 3, true, false, 2), "blocked");
        assert_eq!(decide(3, 3, true, true, 2), "blocked");
    }

    #[test]
    fn decide_blocks_invalid_counts_and_false_completion() {
        assert_eq!(decide(0, 0, false, false, 0), "blocked");
        assert_eq!(decide(4, 3, false, true, 0), "blocked");
        // Claiming verified while work is incomplete must not reach review.
        assert_eq!(decide(1, 3, false, true, 0), "dispatch");
        // Complete but unverified must not reach review.
        assert_eq!(decide(3, 3, false, false, 0), "verify");
    }
}
