//! Model cost estimation for token usage pricing.
//!
//! Rates are expressed in USD per million tokens:
//! `[input, cached_input, output]`.

const PER_MILLION: f64 = 1_000_000.0;

/// Estimate the USD cost of one model call.
///
/// * `input` — total prompt tokens, including the cached portion.
/// * `cached` — prompt tokens served from cache; clamped to `input`.
/// * `output` — completion tokens.
/// * `rates` — per-million-token prices `[input, cached_input, output]`.
///
/// Returns `None` when the rate table is invalid (negative, non-finite, or
/// all zeros, which means the prices are unknown) or when the computed cost
/// is not finite.
pub fn estimate(input: u64, cached: u64, output: u64, rates: [f64; 3]) -> Option<f64> {
    if rates.iter().any(|r| !r.is_finite() || *r < 0.0) {
        return None;
    }
    if rates.iter().all(|r| *r == 0.0) {
        return None;
    }

    let cached = cached.min(input);
    let uncached = input - cached;

    let cost = (uncached as f64) * rates[0] / PER_MILLION
        + (cached as f64) * rates[1] / PER_MILLION
        + (output as f64) * rates[2] / PER_MILLION;

    if cost.is_finite() { Some(cost) } else { None }
}

#[cfg(test)]
mod tests {
    use super::estimate;

    fn close(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-9, "expected {b}, got {a}");
    }

    #[test]
    fn basic_uncached_cost() {
        // 1M input @ $3, 1M output @ $15.
        close(
            estimate(1_000_000, 0, 1_000_000, [3.0, 0.3, 15.0]).unwrap(),
            18.0,
        );
    }

    #[test]
    fn cached_tokens_billed_at_cached_rate() {
        // 1M input of which 800k cached @ $0.3/M, 200k uncached @ $3/M.
        close(
            estimate(1_000_000, 800_000, 0, [3.0, 0.3, 15.0]).unwrap(),
            200_000.0 * 3.0 / 1e6 + 800_000.0 * 0.3 / 1e6,
        );
    }

    #[test]
    fn cached_clamped_to_input() {
        // cached > input behaves as if all input was cached.
        close(
            estimate(1_000, 5_000, 0, [3.0, 0.3, 15.0]).unwrap(),
            1_000.0 * 0.3 / 1e6,
        );
    }

    #[test]
    fn zero_usage_is_free_not_unknown() {
        close(estimate(0, 0, 0, [3.0, 0.3, 15.0]).unwrap(), 0.0);
    }

    #[test]
    fn all_zero_rates_are_unknown() {
        assert_eq!(estimate(1_000, 0, 1_000, [0.0, 0.0, 0.0]), None);
    }

    #[test]
    fn invalid_rates_rejected() {
        assert_eq!(estimate(1_000, 0, 1_000, [-1.0, 0.3, 15.0]), None);
        assert_eq!(estimate(1_000, 0, 1_000, [3.0, f64::NAN, 15.0]), None);
        assert_eq!(estimate(1_000, 0, 1_000, [f64::INFINITY, 0.3, 15.0]), None);
        assert_eq!(
            estimate(1_000, 0, 1_000, [3.0, 0.3, f64::NEG_INFINITY]),
            None
        );
    }

    #[test]
    fn nonfinite_result_rejected() {
        assert_eq!(
            estimate(u64::MAX, 0, u64::MAX, [f64::MAX, 0.0, f64::MAX]),
            None
        );
    }

    #[test]
    fn partial_zero_rates_allowed() {
        // Free input/output with paid cached input is a valid table.
        close(
            estimate(1_000_000, 1_000_000, 1_000_000, [0.0, 1.0, 0.0]).unwrap(),
            1.0,
        );
    }
}
