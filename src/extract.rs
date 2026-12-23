//! Paper Aero autonomous coordinator: worker response source extraction.
//!
//! This module extracts exactly one text source file from a worker response.
//! It never executes, evaluates, or writes anything; it only parses text.

use anyhow::{Result, bail};

/// Maximum accepted size of a worker response, in bytes.
pub const MAX_REPLY_BYTES: usize = 262_144;

/// Extract one text source file from a worker response.
///
/// Behaviour:
/// - An optional leading `<think>...</think>` block is stripped.
/// - Exactly one Markdown code fence (with an optional language tag) is
///   unwrapped when present.
/// - Bare code without fences is returned as-is (trimmed).
/// - Empty input, NUL bytes, unclosed fences, multiple fences, trailing
///   prose after a closing fence, and responses larger than
///   [`MAX_REPLY_BYTES`] bytes are rejected.
pub fn source(reply: &str) -> Result<String> {
    if reply.len() > MAX_REPLY_BYTES {
        bail!(
            "worker response exceeds maximum size of {MAX_REPLY_BYTES} bytes (got {})",
            reply.len()
        );
    }
    if reply.contains('\0') {
        bail!("worker response contains NUL byte");
    }

    let mut text = reply.trim();

    // Strip an optional leading <think>...</think> prefix.
    if let Some(rest) = text.strip_prefix("<think>") {
        let Some(end) = rest.find("</think>") else {
            bail!("unclosed <think> block in worker response");
        };
        text = rest[end + "</think>".len()..].trim();
    }

    if text.is_empty() {
        bail!("worker response is empty");
    }

    // Bare code: no fence markers anywhere.
    if !text.contains("```") {
        if text.len() > MAX_REPLY_BYTES {
            bail!("extracted source exceeds maximum size of {MAX_REPLY_BYTES} bytes");
        }
        return Ok(text.to_string());
    }

    // Fenced code: the fence must be the entire (remaining) response.
    let Some(first_newline) = text.find('\n') else {
        bail!("unclosed code fence in worker response");
    };
    let opening = text[..first_newline].trim_end_matches('\r');
    let Some(language) = opening.strip_prefix("```") else {
        bail!("unexpected prose before code fence in worker response");
    };
    // Optional language tag: a single token of identifier-like characters.
    if !language
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '+' | '.'))
    {
        bail!("invalid code fence language tag: {language:?}");
    }

    let body = &text[first_newline + 1..];

    // Find the closing fence: a line consisting solely of ``` (allowing
    // surrounding whitespace / CR). Anything after it must be whitespace.
    {
        let Some(pos) = body.find("```") else {
            bail!("unclosed code fence in worker response");
        };
        let fence_start = pos;

        // The fence must start at the beginning of a line.
        let at_line_start = fence_start == 0 || body.as_bytes()[fence_start - 1] == b'\n';
        if !at_line_start {
            bail!("unexpected code fence marker inside source");
        }

        // The fence must end at the end of a line (only whitespace / CR
        // before the newline or end of input).
        let after = &body[fence_start + 3..];
        let line_end = after.find('\n').unwrap_or(after.len());
        let rest_of_line = &after[..line_end];
        if !rest_of_line.trim_end_matches('\r').trim().is_empty() {
            bail!("unexpected content on closing code fence line");
        }

        let content = body[..fence_start].trim_end_matches(['\n', '\r']);
        let trailing = &after[line_end.min(after.len())..];
        if !trailing.trim().is_empty() {
            bail!("trailing prose after code fence in worker response");
        }

        if content.trim().is_empty() {
            bail!("code fence contains no source");
        }
        if content.contains('\0') {
            bail!("extracted source contains NUL byte");
        }
        if content.len() > MAX_REPLY_BYTES {
            bail!("extracted source exceeds maximum size of {MAX_REPLY_BYTES} bytes");
        }
        // A second fence would have been caught above as trailing prose
        // or as a fence marker inside the content; guard explicitly.
        if content.contains("```") {
            bail!("multiple code fences in worker response");
        }
        return Ok(content.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_code_is_returned() {
        assert_eq!(source("fn main() {}\n").unwrap(), "fn main() {}");
    }

    #[test]
    fn fenced_code_with_language_is_unwrapped() {
        let input = "```rust\nfn main() {}\n```\n";
        assert_eq!(source(input).unwrap(), "fn main() {}");
    }

    #[test]
    fn fenced_code_without_language_is_unwrapped() {
        let input = "```\nlet x = 1;\n```";
        assert_eq!(source(input).unwrap(), "let x = 1;");
    }

    #[test]
    fn think_prefix_is_stripped() {
        let input = "<think>reasoning here</think>\n```rust\nfn main() {}\n```\n";
        assert_eq!(source(input).unwrap(), "fn main() {}");
    }

    #[test]
    fn think_prefix_with_bare_code_is_stripped() {
        let input = "<think>hmm</think>fn main() {}";
        assert_eq!(source(input).unwrap(), "fn main() {}");
    }

    #[test]
    fn empty_is_rejected() {
        assert!(source("").is_err());
        assert!(source("   \n  ").is_err());
        assert!(source("<think>only thinking</think>").is_err());
    }

    #[test]
    fn nul_is_rejected() {
        assert!(source("fn main() {}\0").is_err());
        assert!(source("```rust\nfn main() {}\0\n```").is_err());
    }

    #[test]
    fn unclosed_fence_is_rejected() {
        assert!(source("```rust\nfn main() {}\n").is_err());
        assert!(source("```rust").is_err());
    }

    #[test]
    fn unclosed_think_is_rejected() {
        assert!(source("<think>never closed\nfn main() {}").is_err());
    }

    #[test]
    fn multiple_blocks_are_rejected() {
        let input = "```rust\nfn a() {}\n```\n```rust\nfn b() {}\n```\n";
        assert!(source(input).is_err());
    }

    #[test]
    fn trailing_prose_is_rejected() {
        assert!(source("```rust\nfn main() {}\n```\nHere is the code.").is_err());
        assert!(source("```rust\nfn main() {}\n``` extra").is_err());
    }

    #[test]
    fn prose_before_fence_is_rejected() {
        assert!(source("Here you go:\n```rust\nfn main() {}\n```").is_err());
    }

    #[test]
    fn empty_fence_is_rejected() {
        assert!(source("```rust\n```").is_err());
        assert!(source("```rust\n\n```").is_err());
    }

    #[test]
    fn oversized_is_rejected() {
        let big = "x".repeat(MAX_REPLY_BYTES + 1);
        assert!(source(&big).is_err());
        let fenced = format!("```rust\n{}\n```", "x".repeat(MAX_REPLY_BYTES));
        assert!(source(&fenced).is_err());
    }

    #[test]
    fn exactly_max_bare_is_accepted() {
        let ok = "x".repeat(MAX_REPLY_BYTES);
        assert_eq!(source(&ok).unwrap().len(), MAX_REPLY_BYTES);
    }

    #[test]
    fn whitespace_after_closing_fence_is_allowed() {
        assert_eq!(
            source("```rust\nfn main() {}\n```\n\n  \n").unwrap(),
            "fn main() {}"
        );
    }

    #[test]
    fn crlf_fences_are_accepted() {
        assert_eq!(
            source("```rust\r\nfn main() {}\r\n```\r\n").unwrap(),
            "fn main() {}"
        );
    }
}
