// Fixed operations only. Every invocation passes through the normal approval and audit path.
use super::*;
pub const HELP: &str = "paper-mac list: approved Mac operations from a project directory are paper-mac cargo-fetch (locked dependencies, cd to the Cargo.toml directory first), paper-mac cargo-ios (locked simulator check), paper-mac ios-test SCHEME and paper-mac ios-run SCHEME (build, launch and screenshot a single app in a disposable iPhone Simulator). Use timeout_sec 600 for builds. No arbitrary host shell.";
pub fn allowed(bin: &str, args: &[String]) -> bool {
    bin == "paper-mac"
        && match args {
            [op] => matches!(op.as_str(), "cargo-fetch" | "cargo-ios"),
            [op, scheme] => {
                matches!(op.as_str(), "ios-run" | "ios-test")
                    && !scheme.starts_with('-')
                    && !scheme.trim().is_empty()
                    && scheme.len() < 128
                    && scheme
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b" _-.".contains(&b))
            }
            _ => false,
        }
}
pub fn preflight(dir: &Path, args: &[String]) -> Result<()> {
    if args[0].starts_with("cargo-") {
        let manifest = dir.join("Cargo.toml");
        ensure!(
            manifest.is_file() && !manifest.is_symlink(),
            "Missing Cargo.toml here. Use cd to the crate directory in the same command before paper-mac."
        );
    } else {
        ensure!(
            fs::read_dir(dir)?.flatten().any(|e| matches!(
                e.path().extension().and_then(|x| x.to_str()),
                Some("xcodeproj" | "xcworkspace")
            ) || e.file_name() == "Package.swift"),
            "No Xcode project, workspace or Swift package here. Change to its directory before paper-mac."
        );
    }
    Ok(())
}
async fn run(dir: &Path, prog: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new(prog)
        .current_dir(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true)
        .output()
        .await?;
    let bytes = [out.stdout, out.stderr].concat();
    let text = String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(60000)..]);
    ensure!(out.status.success(), "{prog:?} failed: {text}");
    Ok(text.trim().to_string())
}
async fn sim(args: &[&str]) -> Result<String> {
    run(
        Path::new("/"),
        Path::new("/usr/bin/xcrun"),
        &[&["simctl"][..], args].concat(),
    )
    .await
}
struct Device(String);
impl Drop for Device {
    fn drop(&mut self) {
        // Cancellation can drop the future while the Tokio runtime is shutting down.
        if !self.0.is_empty()
            && let Ok(mut cleanup) = std::process::Command::new("/usr/bin/xcrun")
                .args(["simctl", "delete", &self.0])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
        {
            std::thread::spawn(move || {
                let _ = cleanup.wait();
            });
        }
    }
}
async fn build(a: &Server, log: &str, dir: &Path, args: &[String]) -> Result<String> {
    let op = args[0].as_str();
    if op.starts_with("cargo-") {
        let cargo = PathBuf::from(env::var("HOME")?).join(".cargo/bin/cargo");
        let flags = if op == "cargo-fetch" {
            vec!["fetch", "--locked"]
        } else {
            vec!["check", "--locked", "--target", "aarch64-apple-ios-sim"]
        };
        return run(dir, &cargo, &flags).await;
    }
    let available: V = serde_json::from_str(&sim(&["list", "runtimes", "-j"]).await?)?;
    let runtime = available["runtimes"]
        .as_array()
        .context("No runtimes")?
        .iter()
        .rev()
        .find(|r| {
            r["isAvailable"] == true
                && r["identifier"]
                    .as_str()
                    .is_some_and(|n| n.contains(".iOS-"))
        })
        .context("Install an iOS Simulator runtime.")?;
    let device = runtime["supportedDeviceTypes"]
        .as_array()
        .context("No supported device types")?
        .iter()
        .find(|d| d["name"].as_str().is_some_and(|n| n.starts_with("iPhone")))
        .context("No iPhone runtime")?;
    let uuid = sim(&[
        "create",
        &format!("Paper-{log}"),
        field(device, "identifier")?,
        field(runtime, "identifier")?,
    ])
    .await?;
    uuid::Uuid::parse_str(&uuid)?;
    let mut dev = Device(uuid);
    let result = build_on_device(a, log, dir, args, &dev).await;
    sim(&["delete", &dev.0])
        .await
        .context("Could not remove the temporary Simulator")?;
    dev.0.clear();
    result
}
async fn build_on_device(
    a: &Server,
    log: &str,
    dir: &Path,
    args: &[String],
    dev: &Device,
) -> Result<String> {
    let op = args[0].as_str();
    let tmp = tempfile::tempdir()?;
    let destination = format!("platform=iOS Simulator,id={}", dev.0);
    let output = run(
        dir,
        Path::new("/usr/bin/xcodebuild"),
        &[
            "-scheme",
            &args[1],
            "-configuration",
            "Debug",
            "-destination",
            &destination,
            "-derivedDataPath",
            tmp.path().to_str().context("Invalid directory")?,
            "-disableAutomaticPackageResolution",
            "CODE_SIGNING_ALLOWED=NO",
            if op == "ios-test" { "test" } else { "build" },
        ],
    )
    .await?;
    if op == "ios-test" {
        return Ok(output);
    }
    let products = tmp.path().join("Build/Products/Debug-iphonesimulator");
    let apps: Vec<_> = fs::read_dir(&products)?
        .flatten()
        .map(|p| p.path())
        .filter(|p| p.extension().is_some_and(|s| s == "app"))
        .collect();
    ensure!(apps.len() == 1, "Expected one built app");
    let app = apps[0].canonicalize()?;
    ensure!(
        app.starts_with(tmp.path().canonicalize()?),
        "Invalid app path"
    );
    let bundle = run(
        &app,
        Path::new("/usr/bin/plutil"),
        &["-extract", "CFBundleIdentifier", "raw", "Info.plist"],
    )
    .await?;
    ensure!(
        !bundle.starts_with('-')
            && bundle
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b)),
        "Invalid bundle"
    );
    sim(&["bootstatus", &dev.0, "-b"]).await?;
    sim(&["install", &dev.0, app.to_str().context("Invalid app path")?]).await?;
    let launched = sim(&["launch", &dev.0, &bundle]).await?;
    sleep(Duration::from_secs(3)).await;
    let shot = a.dir.join(format!("{log}.png"));
    sim(&[
        "io",
        &dev.0,
        "screenshot",
        shot.to_str().context("Invalid screenshot path")?,
    ])
    .await?;
    ensure!(shot.metadata()?.len() > 0, "Screenshot missing");
    Ok(format!(
        "{launched}\nSimulator screenshot saved. Review it before accepting the result."
    ))
}
pub async fn execute(a: &Server, log: &str, dir: &Path, args: &[String]) -> Result<(String, i32)> {
    ensure!(allowed("paper-mac", args), "Unknown Mac operation");
    preflight(dir, args)?;
    Ok((
        timeout(Duration::from_secs(480), build(a, log, dir, args))
            .await
            .context("Mac operation timed out")??,
        0,
    ))
}

#[test]
fn only_fixed_operations() {
    for args in [
        vec!["ios-run", "-help"],
        vec!["ios-test", "A=B"],
        vec!["cargo-ios", "--config"],
        vec!["shell"],
        vec!["ios-run", "../project"],
    ] {
        assert!(!allowed(
            "paper-mac",
            &args.into_iter().map(String::from).collect::<Vec<_>>()
        ));
    }
    assert!(allowed(
        "paper-mac",
        &["ios-run".into(), "Example App".into()]
    ));
}
