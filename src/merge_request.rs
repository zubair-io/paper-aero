//! Strict, std-only parsing helpers: exact `pr merge` argv and GitHub remote URLs. No shell, no IO.

/// Accepts exactly ["pr","merge",N,"--match-head-commit",SHA,"--merge"]; N is a positive
/// canonical decimal u64 and SHA is exactly 40 lowercase hex characters.
pub fn parse(args: &[String]) -> Option<(u64, String)> {
    if args.len() != 6
        || args[0] != "pr"
        || args[1] != "merge"
        || args[3] != "--match-head-commit"
        || args[5] != "--merge"
    {
        return None;
    }
    let num = args[2].as_bytes();
    if num.is_empty() || num[0] == b'0' || !num.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let id: u64 = args[2].parse().ok()?;
    let sha = args[4].as_bytes();
    if sha.len() != 40 || !sha.iter().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    Some((id, args[4].clone()))
}

/// Safe segment: ASCII [A-Za-z0-9._-], no "..", no leading '.' or '-', no trailing '.'.
fn segment_ok(s: &str) -> bool {
    !s.is_empty()
        && !s.contains("..")
        && !s.starts_with('.')
        && !s.starts_with('-')
        && !s.ends_with('.')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Returns "OWNER/NAME" for https://github.com/OWNER/NAME or git@github.com:OWNER/NAME,
/// optional trailing ".git"; anything else (custom host, user, flags, escapes) is None.
pub fn repo(remote: &str) -> Option<String> {
    let path = remote
        .strip_prefix("https://github.com/")
        .or_else(|| remote.strip_prefix("git@github.com:"))?;
    let path = path.strip_suffix(".git").unwrap_or(path);
    let mut p = path.split('/');
    let (Some(owner), Some(name), None) = (p.next(), p.next(), p.next()) else {
        return None;
    };
    if !segment_ok(owner) || !segment_ok(name) {
        return None;
    }
    Some(format!("{owner}/{name}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    fn argv() -> Vec<String> {
        ["pr", "merge", "42", "--match-head-commit", SHA, "--merge"]
            .map(String::from)
            .to_vec()
    }

    #[test]
    fn parse_accepts_exact_shape() {
        let mut a = argv();
        assert_eq!(parse(&a), Some((42, SHA.to_string())));
        for bad in ["", "0", "007", "+7", "-7", " 7", "18446744073709551616"] {
            a[2] = bad.into();
            assert_eq!(parse(&a), None, "num {bad:?}");
        }
        a[2] = u64::MAX.to_string();
        assert_eq!(parse(&a), Some((u64::MAX, SHA.to_string())));
    }

    #[test]
    fn parse_rejects_shape_and_sha() {
        let mut a = argv();
        a.truncate(5);
        assert_eq!(parse(&a), None);
        a.push("--merge".into());
        for slot in [1usize, 3, 5] {
            a[slot] = "--admin".to_string();
            assert_eq!(parse(&a), None, "slot {slot}");
            a[slot] =
                ["pr", "merge", "42", "--match-head-commit", SHA, "--merge"][slot].to_string();
        }
        for bad in [
            "F".repeat(40),
            "a".repeat(39),
            "a".repeat(41),
            "g".repeat(40),
        ] {
            a[4] = bad;
            assert_eq!(parse(&a), None);
        }
        a.swap(3, 5);
        assert_eq!(parse(&a), None);
    }

    #[test]
    fn repo_accepts_github_only() {
        assert_eq!(
            repo("https://github.com/owner/name"),
            Some("owner/name".to_string())
        );
        assert_eq!(
            repo("git@github.com:owner/name.git"),
            Some("owner/name".to_string())
        );
        assert_eq!(
            repo("https://github.com/A-b_c.1/x.git"),
            Some("A-b_c.1/x".to_string())
        );
    }

    #[test]
    fn repo_rejects_everything_else() {
        for r in [
            "",
            "https://gitlab.com/o/n",
            "https://github.com.evil.com/o/n",
            "git@evil.com:o/n",
            "https://user@github.com/o/n",
            "https://GitHub.com/o/n",
            "git@github.com:o/n ",
            "https://github.com/../n",
            "https://github.com/o/../x",
            "https://github.com/-x/n",
            "https://github.com/o/na me",
            "https://github.com/o/n%2Fx",
            "https://github.com/o/n\\x",
            "https://github.com/o/n/m",
            "https://github.com/o/n/",
            "https://github.com/o/..",
            "https://github.com/öz/ör",
        ] {
            assert_eq!(repo(r), None, "should reject {r:?}");
        }
    }
}
