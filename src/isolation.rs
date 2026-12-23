//! Native macOS sandbox launch construction.
//!
//! The caller supplies trusted paths and appends only the intended argv.
//! There is deliberately no unsandboxed fallback in this module.

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{Context, Result, ensure};
use tokio::process::Command;

/// Build a command which executes `executable` under a macOS sandbox profile.
pub fn command(profile: &Path, work: &Path, executable: &Path) -> Result<Command> {
    ensure!(profile.is_absolute(), "Sandbox profile must be absolute");
    ensure!(work.is_absolute(), "Work directory must be absolute");
    ensure!(executable.is_absolute(), "Executable must be absolute");

    let profile = trusted_path(profile, "Sandbox profile")?;
    let work = trusted_path(work, "Work directory")?;
    ensure!(profile.is_file(), "Expected a profile file");
    // Swift uses argv[0] to select driver mode. Only the pinned Xcode driver
    // may be a link, and only to the adjacent toolchain frontend.
    let executable = if executable == Path::new(crate::isolated_m0::SWIFTC) {
        ensure!(
            executable.canonicalize()? == executable.with_file_name("swift-frontend"),
            "Unexpected Swift toolchain"
        );
        executable.to_owned()
    } else {
        trusted_path(executable, "Executable")?
    };
    ensure!(work.is_dir(), "Work path is not a directory");
    ensure!(executable.is_file(), "Executable is not a file");
    ensure!(
        !profile.starts_with(&work),
        "Sandbox profile must be outside the work directory"
    );

    // These directories are data, not trusted inputs. Keep both inside the
    // disposable work directory so sandbox profiles can confine them together.
    let home = work.join("home");
    let tmpdir = work.join("tmp");
    for dir in [&home, &tmpdir] {
        fs::create_dir_all(dir)?;
        ensure!(dir.canonicalize()? == *dir, "Redirected private directory");
    }

    let work_arg = path_argument(&work, "work directory")?;
    let executable_arg = path_argument(&executable, "executable")?;
    let profile_arg = path_argument(&profile, "sandbox profile")?;
    let home_arg = path_argument(&home, "home directory")?;
    let tmpdir_arg = path_argument(&tmpdir, "temporary directory")?;

    let mut command = Command::new("/usr/bin/sandbox-exec");
    command
        .arg("-D")
        .arg({
            let mut v = OsString::from("WORK=");
            v.push(work_arg);
            v
        })
        .arg("-D")
        .arg({
            let mut v = OsString::from("EXEC=");
            v.push(&executable_arg);
            v
        })
        .arg("-f")
        .arg(profile_arg)
        .arg(executable_arg)
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("HOME", home_arg)
        .env("TMPDIR", tmpdir_arg)
        .current_dir(&work)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    Ok(command)
}

/// Canonicalize an existing path while rejecting a symlink at its final component.
fn trusted_path(path: &Path, description: &str) -> Result<PathBuf> {
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("{description} does not exist or cannot be inspected"))?;
    ensure!(
        !metadata.file_type().is_symlink(),
        "{description} must not be a final symlink"
    );
    path.canonicalize()
        .with_context(|| format!("Cannot canonicalize {description}"))
}

fn path_argument(path: &Path, description: &str) -> Result<OsString> {
    ensure!(
        path.is_absolute(),
        "Canonical {description} must be absolute"
    );
    Ok(path.as_os_str().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    struct Fixture {
        root: PathBuf,
        work: PathBuf,
        profile: PathBuf,
        executable: PathBuf,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let root = tempfile::Builder::new()
                .prefix(name)
                .tempdir()
                .unwrap()
                .keep()
                .canonicalize()
                .unwrap();
            let work = root.join("work");
            let profile = root.join("profile.sb");
            let executable = root.join("executable");
            fs::create_dir_all(&work).unwrap();
            fs::write(&profile, "(version 1)\n").unwrap();
            fs::write(&executable, "not executed\n").unwrap();
            Self {
                root,
                work,
                profile,
                executable,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn command_uses_only_sandbox_exec_with_isolated_arguments_and_environment() {
        let fixture = Fixture::new("arguments");
        let mut command = command(&fixture.profile, &fixture.work, &fixture.executable).unwrap();
        command.arg("--caller-argument");
        let standard = command.as_std();

        assert_eq!(standard.get_program(), "/usr/bin/sandbox-exec");
        let arguments: Vec<_> = standard.get_args().collect();
        let expected = [
            "-D".into(),
            format!("WORK={}", fixture.work.canonicalize().unwrap().display()).into(),
            "-D".into(),
            format!(
                "EXEC={}",
                fixture.executable.canonicalize().unwrap().display()
            )
            .into(),
            "-f".into(),
            fixture.profile.canonicalize().unwrap().into_os_string(),
            fixture.executable.canonicalize().unwrap().into_os_string(),
            "--caller-argument".into(),
        ];
        assert_eq!(arguments, expected);
        assert_eq!(standard.get_current_dir(), Some(fixture.work.as_path()));

        let env: std::collections::HashMap<_, _> = standard
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.unwrap().to_os_string()))
            .collect();
        assert_eq!(env.len(), 3);
        assert_eq!(env["PATH"], "/usr/bin:/bin:/usr/sbin:/sbin");
        assert_eq!(env["HOME"], fixture.work.join("home"));
        assert_eq!(env["TMPDIR"], fixture.work.join("tmp"));
    }

    #[test]
    fn command_rejects_missing_final_symlink_and_nested_profile() {
        let fixture = Fixture::new("rejections");
        assert!(command(Path::new("relative.sb"), &fixture.work, &fixture.executable).is_err());
        assert!(command(&fixture.profile, Path::new("relative"), &fixture.executable).is_err());
        assert!(command(&fixture.profile, &fixture.work, Path::new("relative")).is_err());
        assert!(
            command(
                &fixture.root.join("missing"),
                &fixture.work,
                &fixture.executable
            )
            .is_err()
        );

        let profile_link = fixture.root.join("profile-link");
        symlink(&fixture.profile, &profile_link).unwrap();
        assert!(command(&profile_link, &fixture.work, &fixture.executable).is_err());

        let work_link = fixture.root.join("work-link");
        symlink(&fixture.work, &work_link).unwrap();
        assert!(command(&fixture.profile, &work_link, &fixture.executable).is_err());

        let executable_link = fixture.root.join("executable-link");
        symlink(&fixture.executable, &executable_link).unwrap();
        assert!(command(&fixture.profile, &fixture.work, &executable_link).is_err());

        let nested_profile = fixture.work.join("nested.sb");
        fs::write(&nested_profile, "(version 1)\n").unwrap();
        assert!(command(&nested_profile, &fixture.work, &fixture.executable).is_err());
    }

    #[test]
    fn command_rejects_non_directory_work_and_non_file_executable() {
        let fixture = Fixture::new("types");
        assert!(command(&fixture.profile, &fixture.executable, &fixture.executable).is_err());
        assert!(command(&fixture.profile, &fixture.work, &fixture.work).is_err());
        assert!(command(&fixture.work, &fixture.work, &fixture.executable).is_err());
    }

    #[test]
    fn relative_fixture_paths_are_never_accepted() {
        let fixture = Fixture::new("absolute");
        let relative = fixture.root.strip_prefix("/").unwrap();
        assert!(command(&fixture.profile, relative, &fixture.executable).is_err());
    }
}
