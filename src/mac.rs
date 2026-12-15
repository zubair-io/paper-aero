// Fixed operations only. Every invocation passes through the normal approval and audit path.
use super::*;
pub const HELP: &str = "paper-mac source OWNER/REPO HEAD (or 40-char SHA) fetches public GitHub sources into /sources/SHA. Copy to a new directory under /workspace with cp -R, then cd into that copy. paper-mac ios-static PACKAGE path/to/main.m builds a Rust staticlib and an Objective-C entry from the current Cargo workspace, generating a missing lock, linking and launching on iOS Simulator with screenshot. Paths relative to workspace root of the crate. Optional fourth argument after main.m: a relative folder in that workspace with 1 to 200 RAW files. Only these files are copied into the app Documents directory before launch. paper-mac ios-compile PACKAGE compiles only the Rust static library for diagnostic feedback and cannot satisfy a launch goal. No xcodegen required. paper-mac list: approved Mac operations from a project directory are paper-mac cargo-fetch (locked dependencies, cd to the Cargo.toml directory first), paper-mac cargo-ios (locked simulator check), paper-mac ios-test SCHEME and paper-mac ios-run SCHEME (build, launch and screenshot a single app in a disposable iPhone Simulator). Use timeout_sec 600 for builds. For physical iPhone deployment from the Rust workspace: paper-mac xcode-open PACKAGE path/to/main.m [fixture-folder] builds a device staticlib and opens a generated Xcode project. Reuse the last working ios-static arguments. Then paper-mac ios-devices lists paired iPhone names and tokens. Run paper-mac ios-device TOKEN from that same workspace to request approval to sign, install and launch the opened project. Each requires human approval. A new user request supersedes historical scope. For any missing operation use paper-mac request CAPABILITY to report the blocker. No arbitrary host shell.";
pub fn allowed(bin: &str, args: &[String]) -> bool {
    bin == "paper-mac"
        && match args {
            [op, repo, rev] if op == "source" => sources::valid(repo, rev),
            _ if device::valid(args) => true,
            _ if recipe::valid(args) => true,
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
    if matches!(args[0].as_str(), "source" | "ios-devices" | "ios-device") {
        return Ok(());
    }
    if matches!(args[0].as_str(), "ios-static" | "xcode-open") {
        ensure!(
            dir.join(&args[2]).is_file(),
            "Specify a relative Objective-C main.m path inside this Cargo workspace."
        );
    }
    if args[0].starts_with("cargo-")
        || matches!(
            args[0].as_str(),
            "ios-static" | "ios-compile" | "xcode-open"
        )
    {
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
    let mut dev = device(log, false).await?;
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
    capture(a, log, &app, &bundle, dev, None).await
}
async fn device(log: &str, legacy: bool) -> Result<Device> {
    let available: V = serde_json::from_str(&sim(&["list", "runtimes", "-j"]).await?)?;
    let runtimes = available["runtimes"]
        .as_array()
        .context("No runtimes")?
        .iter()
        .rev()
        .filter(|r| {
            r["isAvailable"] == true
                && r["identifier"]
                    .as_str()
                    .is_some_and(|n| n.contains(".iOS-"))
        })
        .collect::<Vec<_>>();
    // Static app-delegate launchers may predate UIScene. Prefer a non-Duo runtime.
    let regular_phone = |d: &V| {
        d["name"]
            .as_str()
            .is_some_and(|n| n.starts_with("iPhone") && !n.contains("Duo"))
    };
    let runtime = runtimes
        .iter()
        .find(|r| legacy && r["version"].as_str().is_some_and(|s| s.starts_with("26.")))
        .or_else(|| {
            runtimes.iter().find(|r| {
                r["supportedDeviceTypes"]
                    .as_array()
                    .is_some_and(|ds| ds.iter().any(regular_phone))
            })
        })
        .or_else(|| runtimes.first())
        .context("Install an iOS Simulator runtime.")?;
    let devices = runtime["supportedDeviceTypes"]
        .as_array()
        .context("No supported device types")?;
    let device = devices
        .iter()
        .find(|d| regular_phone(d))
        .or_else(|| {
            devices
                .iter()
                .find(|d| d["name"].as_str().is_some_and(|n| n.starts_with("iPhone")))
        })
        .context("No iPhone runtime")?;
    let uuid = sim(&[
        "create",
        &format!("Paper-{log}"),
        field(device, "identifier")?,
        field(runtime, "identifier")?,
    ])
    .await?;
    uuid::Uuid::parse_str(&uuid)?;
    Ok(Device(uuid))
}

pub async fn launch(
    a: &Server,
    log: &str,
    app: &Path,
    bundle: &str,
    fixture: Option<fixture::Fixture>,
) -> Result<String> {
    let mut dev = device(log, true).await?;
    let result = capture(a, log, app, bundle, &dev, fixture).await;
    sim(&["delete", &dev.0]).await?;
    dev.0.clear();
    result
}
async fn capture(
    a: &Server,
    log: &str,
    app: &Path,
    bundle: &str,
    dev: &Device,
    fixture: Option<fixture::Fixture>,
) -> Result<String> {
    sim(&["bootstatus", &dev.0, "-b"]).await?;
    sim(&["install", &dev.0, app.to_str().context("Invalid app path")?]).await?;
    let receipt = if let Some(f) = fixture {
        let dir = sim(&["get_app_container", &dev.0, bundle, "data"]).await?;
        let (count, bytes, digest) = f.metadata();
        let digest = digest.to_owned();
        let proof = tokio::task::spawn_blocking(move || f.install(Path::new(&dir))).await??;
        a.change("insert into fixture_receipts(operation_id,file_count,byte_count,digest) values(?,?,?,?)",params![log,count,bytes,digest])?;
        proof
    } else {
        String::new()
    };
    let launched = sim(&["launch", &dev.0, bundle]).await?;
    let shot = a.dir.join(format!("{log}.png"));
    let mut rendered = false;
    for delay in [4, 4, 6] {
        sleep(Duration::from_secs(delay)).await;
        sim(&[
            "io",
            &dev.0,
            "screenshot",
            shot.to_str().context("Invalid screenshot path")?,
        ])
        .await?;
        if nonblank(&shot)? {
            rendered = true;
            break;
        }
    }
    ensure!(
        rendered,
        "The Simulator launch produced a blank screen. Check the app entry point and lifecycle."
    );
    let processes = sim(&["spawn", &dev.0, "launchctl", "list"]).await?;
    ensure!(
        processes.lines().any(|line| line.contains(bundle)
            && line
                .split_whitespace()
                .next()
                .is_some_and(|pid| pid.parse::<u32>().is_ok())),
        "App did not remain running after launch."
    );
    Ok(format!(
        "{launched}\n{receipt}\nSimulator screenshot saved. Review it before accepting the result."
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

fn screenshot(path: &Path) -> Result<(usize, usize, usize, Vec<u8>)> {
    let mut reader =
        png::Decoder::new(std::io::BufReader::new(fs::File::open(path)?)).read_info()?;
    let mut bytes = vec![0; reader.output_buffer_size().context("Oversize PNG")?];
    let info = reader.next_frame(&mut bytes)?;
    let channels = info.color_type.samples();
    ensure!(
        channels >= 3 && info.bit_depth == png::BitDepth::Eight,
        "Unexpected screenshot format"
    );
    let (w, h) = (info.width as usize, info.height as usize);
    Ok((w, h, channels, bytes))
}

fn nonblank(path: &Path) -> Result<bool> {
    let (w, h, channels, bytes) = screenshot(path)?;
    let middle = &bytes[(h / 8) * w * channels..(h * 7 / 8) * w * channels];
    let mut bins = [0usize; 4096];
    for p in middle.chunks_exact(channels) {
        bins[((p[0] as usize >> 4) << 8) | ((p[1] as usize >> 4) << 4) | (p[2] as usize >> 4)] += 1;
    }
    Ok(middle.len() / channels - bins.into_iter().max().unwrap() > 100)
}

// Ignore system banners and the home indicator. An unchanged demo rules out
// new visible content, but a difference alone cannot establish correctness.
fn content_id(path: &Path) -> Result<Vec<u8>> {
    use sha2::{Digest, Sha256};
    let (w, h, c, bytes) = screenshot(path)?;
    let mut hash = Sha256::new();
    hash.update(w.to_le_bytes());
    hash.update(h.to_le_bytes());
    for row in bytes.chunks_exact(w * c).skip(h / 5).take(h * 7 / 10) {
        hash.update(row);
    }
    Ok(hash.finalize().to_vec())
}

pub const DEMO_REPEAT: &str = "Simulator content matches the previous demo despite installed RAW files. Check the host entry point, linked symbols and default dispatch. Ensure the data view runs on launch, then rebuild.";

pub fn repeated_demo(dir: &Path, rows: &[V], row: &V) -> Result<bool> {
    let stage = row["stage"].as_i64().unwrap_or(0);
    if stage == 0 || row["file_count"].as_u64().unwrap_or(0) == 0 {
        return Ok(false);
    }
    let args: V = serde_json::from_str(field(row, "args_json")?)?;
    let image = |r: &V| -> Result<_> { content_id(&dir.join(format!("{}.png", field(r, "id")?))) };
    for prior in rows {
        if prior["stage"] != stage - 1
            || prior["status"] != "succeeded"
            || !prior["file_count"].is_null()
        {
            continue;
        }
        let previous: V = serde_json::from_str(field(prior, "args_json")?)?;
        if previous[0] == "ios-static" && previous[1] != args[1] {
            return Ok(image(row)? == image(prior)?);
        }
    }
    Ok(false)
}

#[test]
fn distinguish_demo_from_data() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let save = |name: &str, banner: u8, center: u8| -> Result<()> {
        let file = fs::File::create(tmp.path().join(format!("{name}.png")))?;
        let mut encoder = png::Encoder::new(file, 10, 10);
        encoder.set_color(png::ColorType::Rgb);
        let mut data = vec![0; 300];
        data[0] = banner;
        data[150] = center;
        encoder.write_header()?.write_image_data(&data)?;
        Ok(())
    };
    let demo = json!({"id":"demo","stage":0,"status":"succeeded","args_json":json!(["ios-static","demo","main.m"]).to_string()});
    let app = json!({"id":"app","stage":1,"file_count":3,"args_json":json!(["ios-static","app","main.m","photos"]).to_string()});
    save("demo", 1, 25)?;
    save("app", 2, 25)?;
    assert!(repeated_demo(
        tmp.path(),
        std::slice::from_ref(&demo),
        &app
    )?);
    save("app", 2, 180)?;
    assert!(!repeated_demo(tmp.path(), &[demo], &app)?);
    Ok(())
}
