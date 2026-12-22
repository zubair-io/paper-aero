//! Fail-closed resource budgets for supervised native commands.

use std::path::Path;
use std::process::Command;

use anyhow::{Context, Result, ensure};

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
