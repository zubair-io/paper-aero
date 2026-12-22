//! Retry classification for Paper Aero streams.
//!
//! This helper only classifies whether a failed stream *may* be retried.
//! The caller remains responsible for the 3-retry cap and for the
//! no-dispatch invariant: a retried request must not dispatch anything
//! that the original attempt did not already authorise.
//!
//! Policy (fail closed):
//! * `transient` — always retryable.
//! * `unclassified` — retryable only for an operator-owned local Ollama
//!   endpoint (`local_ollama == true`) when no credentials are present
//!   (`has_credentials == false`). Without both conditions, an unknown
//!   failure is treated as non-retryable.
//! * Everything else — including `rejected`, `context`,
//!   `authentication`, `content_filter`, and any unknown/future
//!   classification string — is not retryable.
//!
//! Only the Rust standard library is used.

/// Returns whether a stream failure classified as `class` may be retried.
///
/// See the module documentation for the full policy. This function is
/// pure and total: any unrecognised `class` fails closed (`false`).
pub fn retryable_stream(class: &str, local_ollama: bool, has_credentials: bool) -> bool {
    match class {
        "transient" => true,
        "unclassified" => local_ollama && !has_credentials,
        // `rejected`, `context`, `authentication`, `content_filter`,
        // and every unknown/future string fail closed.
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::retryable_stream;

    #[test]
    fn explicit_transient_is_retryable() {
        assert!(retryable_stream("transient", false, false));
        assert!(retryable_stream("transient", false, true));
        assert!(retryable_stream("transient", true, false));
        assert!(retryable_stream("transient", true, true));
    }

    #[test]
    fn unclassified_only_on_local_ollama_without_credentials() {
        assert!(retryable_stream("unclassified", true, false));
        assert!(!retryable_stream("unclassified", true, true));
        assert!(!retryable_stream("unclassified", false, false));
        assert!(!retryable_stream("unclassified", false, true));
    }

    #[test]
    fn rejected_is_not_retryable() {
        assert!(!retryable_stream("rejected", true, false));
        assert!(!retryable_stream("rejected", false, false));
    }

    #[test]
    fn context_is_not_retryable() {
        assert!(!retryable_stream("context", true, false));
        assert!(!retryable_stream("context", false, false));
    }

    #[test]
    fn authentication_is_not_retryable() {
        assert!(!retryable_stream("authentication", true, false));
        assert!(!retryable_stream("authentication", false, false));
    }

    #[test]
    fn content_filter_is_not_retryable() {
        assert!(!retryable_stream("content_filter", true, false));
        assert!(!retryable_stream("content_filter", false, false));
    }

    #[test]
    fn unknown_future_strings_fail_closed() {
        assert!(!retryable_stream("some_future_class", true, false));
        assert!(!retryable_stream("timeout", true, false));
        assert!(!retryable_stream("", true, false));
        assert!(!retryable_stream("Transient", true, false));
        assert!(!retryable_stream("UNCLASSIFIED", true, false));
        assert!(!retryable_stream(" transient", true, false));
    }
}
