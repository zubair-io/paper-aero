//! Fail-closed resource budgets for supervised native commands.

use std::path::Path;
use std::process::Command;

use anyhow::{Context, Result, ensure};

/// Limits and the minimum amount of free space required by a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    pub max_output: i64,
    pub max_elapsed_ms: i64,
    pub max_turn: i64,
    pub min_free_bytes: u64,
}

/// Return the remaining per-turn token allowance, clamped to `max_turn`.
///
/// Negative metrics are invalid rather than equivalent to zero. All limits
/// must be positive, output and elapsed usage must not exceed their limits,
/// and the selected filesystem must have at least `min_free_bytes` available.
pub fn allowance(b: &Budget, output: i64, elapsed_ms: i64, free_bytes: u64) -> Result<i64> {
    ensure!(b.max_output > 0, "Invalid output budget");
    ensure!(b.max_elapsed_ms > 0, "Invalid elapsed-time budget");
    ensure!(b.max_turn > 0, "Invalid turn budget");
    ensure!(output >= 0, "Invalid output metric");
    ensure!(elapsed_ms >= 0, "Invalid elapsed-time metric");
    ensure!(output <= b.max_output, "Output budget exhausted");
    ensure!(
        elapsed_ms < b.max_elapsed_ms,
        "Elapsed-time budget exhausted"
    );
    ensure!(
        free_bytes >= b.min_free_bytes,
        "Insufficient free disk space"
    );

    // checked_sub makes an inconsistent metric fail closed instead of wrapping.
    let remaining_output = b
        .max_output
        .checked_sub(output)
        .context("Output budget arithmetic overflow")?;
    ensure!(remaining_output > 0, "Output budget exhausted");
    Ok(remaining_output.min(b.max_turn))
}

/// Query free bytes for the filesystem containing `path`.
///
/// This invokes `/bin/df` directly, without a shell, and requires an absolute
/// path so its result cannot be changed by the caller's working directory.
pub fn free_bytes(path: &Path) -> Result<u64> {
    ensure!(path.is_absolute(), "Filesystem path must be absolute");
    let output = Command::new("/bin/df")
        .arg("-Pk")
        .arg(path)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .output()
        .context("Cannot execute /bin/df")?;
    ensure!(output.status.success(), "Cannot query free disk space");

    let stdout = String::from_utf8(output.stdout).context("Non-UTF-8 df output")?;
    let line = stdout.lines().nth(1).context("Missing df filesystem row")?;
    let available_kib: u64 = line
        .split_whitespace()
        .nth(3)
        .context("Missing df available-space column")?
        .parse()
        .context("Invalid df available-space value")?;
    available_kib
        .checked_mul(1024)
        .context("Free disk space overflow")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn budget() -> Budget {
        Budget {
            max_output: 1_000,
            max_elapsed_ms: 30_000,
            max_turn: 200,
            min_free_bytes: 1024,
        }
    }

    #[test]
    fn allowance_is_clamped_and_uses_remaining_output() {
        assert_eq!(allowance(&budget(), 100, 500, 4096).unwrap(), 200);
        assert_eq!(allowance(&budget(), 900, 500, 4096).unwrap(), 100);
    }

    #[test]
    fn allowance_fails_closed_on_invalid_or_exhausted_inputs() {
        let mut b = budget();
        b.max_output = 0;
        assert!(allowance(&b, 0, 0, 4096).is_err());
        b = budget();
        b.max_elapsed_ms = -1;
        assert!(allowance(&b, 0, 0, 4096).is_err());
        b = budget();
        b.max_turn = 0;
        assert!(allowance(&b, 0, 0, 4096).is_err());
        assert!(allowance(&budget(), -1, 0, 4096).is_err());
        assert!(allowance(&budget(), 0, -1, 4096).is_err());
        assert!(allowance(&budget(), 1_001, 0, 4096).is_err());
        assert!(allowance(&budget(), 0, 30_000, 4096).is_err());
        assert!(allowance(&budget(), 1_000, 0, 4096).is_err());
        assert!(allowance(&budget(), 0, 0, 1023).is_err());
    }

    #[test]
    fn allowance_handles_extreme_values_without_overflow() {
        let b = Budget {
            max_output: i64::MAX,
            max_elapsed_ms: i64::MAX,
            max_turn: i64::MAX,
            min_free_bytes: 0,
        };
        assert_eq!(allowance(&b, 0, 0, 0).unwrap(), i64::MAX);
        assert_eq!(allowance(&b, i64::MAX - 1, i64::MAX - 1, 0).unwrap(), 1);
        assert!(allowance(&b, i64::MAX, 0, 0).is_err());
    }

    #[test]
    fn free_bytes_requires_an_absolute_path() {
        assert!(free_bytes(Path::new("relative/path")).is_err());
    }
}
