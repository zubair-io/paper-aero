// One fixed recipe for Cargo workspaces with a static library and Objective-C iOS entry.
use super::*;
use sha2::{Digest, Sha256};
pub fn valid(args: &[String]) -> bool {
    if let [op, package] = args
        && op == "ios-compile"
    {
        return valid(&["ios-static".into(), package.clone(), "main.m".into()]);
    }
    match args {
        [op, package, entry, rest @ ..]
            if op == "ios-static"
                && (rest.is_empty() || matches!(rest,[folder] if fixture::valid(folder))) =>
        {
            !package.is_empty()
                && !package.starts_with('-')
                && package.len() < 96
                && package
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                && entry.ends_with(".m")
                && !entry.starts_with('-')
                && entry.len() < 384
                && Path::new(entry)
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
        }
        _ => false,
    }
}

pub(crate) async fn step(
    dir: &Path,
    exe: &Path,
    args: &[&str],
    label: &str,
    log: &Path,
    target: &Path,
) -> Result<()> {
    let file = fs::OpenOptions::new().create(true).append(true).open(log)?;
    let status = Command::new(exe)
        .current_dir(dir)
        .args(args)
        .env_remove("RUSTC_WRAPPER")
        .env_remove("CC")
        .env_remove("CXX")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("CARGO_TARGET_DIR", target)
        .env("CARGO_PROFILE_DEV_DEBUG", "0")
        .env("IPHONEOS_DEPLOYMENT_TARGET", "17.0")
        .stdout(file.try_clone()?)
        .stderr(file)
        .kill_on_drop(true)
        .status()
        .await?;
    if !status.success() {
        use std::io::{Read, Seek, SeekFrom};
        let mut src = fs::File::open(log)?;
        src.seek(SeekFrom::Start(src.metadata()?.len().saturating_sub(24000)))?;
        let mut tail = Vec::new();
        src.read_to_end(&mut tail)?;
        bail!(
            "{label} exited {status}\n{}",
            String::from_utf8_lossy(&tail)
        )
    }
    Ok(())
}

pub async fn build(
    a: &Server,
    k: &str,
    log: &str,
    dir: &Path,
    args: &[String],
    input: &str,
) -> Result<String> {
    let physical = args[0] == "xcode-open";
    ensure!(
        valid(args) || (physical && device::valid(args)),
        "Invalid static library recipe"
    );
    let target = if physical {
        "aarch64-apple-ios"
    } else {
        "aarch64-apple-ios-sim"
    };
    let package = &args[1];
    let diagnostic = args[0] == "ios-compile";
    let tmp = tempfile::tempdir_in(&a.dir)?;
    let tree = tmp.path().join("project");
    fs::create_dir(&tree)?;
    ensure!(
        sources::snapshot(dir, Some(&tree))? == input,
        "Source changed. Review a fresh request."
    );
    if !diagnostic {
        ensure!(
            tree.join(&args[2]).is_file(),
            "Missing Objective-C entry file"
        );
    }
    let fixture = args
        .get(3)
        .map(|folder| fixture::Fixture::open(&tree.canonicalize()?, folder))
        .transpose()?;
    let tool = PathBuf::from(env::var("HOME")?).join(".cargo/bin/cargo");
    let logfile = a.dir.join(format!("{log}.log"));
    let cache = a.dir.join("builds").join(k).join(input);
    fs::create_dir_all(&cache)?;
    let lock = tree.join("Cargo.lock");
    let pinned = cache.join("Cargo.lock");
    if !lock.is_file() {
        if pinned.is_file() {
            fs::copy(&pinned, &lock)?;
        } else {
            step(
                &tree,
                &tool,
                &["generate-lockfile"],
                "Dependency resolution",
                &logfile,
                &cache,
            )
            .await?;
            fs::copy(&lock, &pinned)?;
        }
    }
    let lock_hash = format!("{:x}", Sha256::digest(fs::read(&lock)?));
    fs::copy(&lock, a.dir.join(format!("{log}.lock")))?;
    step(
        &tree,
        &tool,
        &[
            "build", "--locked", "--lib", "--target", target, "-j", "5", "-p", package,
        ],
        "Cargo build",
        &logfile,
        &cache,
    )
    .await?;
    let lib = cache
        .join(target)
        .join("debug")
        .join(format!("lib{}.a", package.replace('-', "_")));
    ensure!(
        lib.is_file(),
        "Missing staticlib for package {package}. Check the lib name and crate-type."
    );
    if diagnostic {
        return Ok(format!(
            "Compiled {package} for iOS Simulator. Library {} bytes, input {input}, lock {lock_hash}. No link, launch or rendering verified.",
            lib.metadata()?.len()
        ));
    }
    let entry = &args[2];
    if physical {
        return device::open(a, log, &tree.join(entry), &lib, fixture).await;
    }
    let app = tmp.path().join("Probe.app");
    fs::create_dir(&app)?;
    let bundle = format!("local.paperaero.probe{log}");
    fs::write(
        app.join("Info.plist"),
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{bundle}</string><key>CFBundleExecutable</key><string>Probe</string><key>CFBundleName</key><string>Probe</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>CFBundleShortVersionString</key><string>1.0</string><key>MinimumOSVersion</key><string>17.0</string><key>UILaunchScreen</key><dict/><key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array></dict></plist>"#
        ),
    )?;
    let binary = app.join("Probe");
    let mut flags = vec![
        "--sdk",
        "iphonesimulator",
        "clang",
        "-target",
        "arm64-apple-ios17.0-simulator",
        "-fobjc-arc",
        "-fmodules",
        entry,
        lib.to_str().context("Invalid library path")?,
        "-o",
        binary.to_str().context("Invalid output path")?,
        "-lc++",
        "-lz",
        "-lsqlite3",
        "-liconv",
        "-lresolv",
        "-lbz2",
    ];
    for name in [
        "UIKit",
        "Foundation",
        "Metal",
        "MetalKit",
        "CoreGraphics",
        "CoreText",
        "QuartzCore",
        "Security",
        "SystemConfiguration",
        "CoreFoundation",
        "CoreVideo",
        "CoreMedia",
        "AVFoundation",
        "AudioToolbox",
        "Accelerate",
        "IOSurface",
        "ImageIO",
        "CoreImage",
        "CoreServices",
        "GameController",
        "VideoToolbox",
        "UniformTypeIdentifiers",
        "CoreAudio",
    ] {
        flags.extend(["-framework", name]);
    }
    step(
        &tree,
        Path::new("/usr/bin/xcrun"),
        &flags,
        "Simulator link",
        &logfile,
        &cache,
    )
    .await?;
    let result = mac::launch(a, log, &app, &bundle, fixture).await?;
    Ok(format!(
        "{result}\nPackage {package}, input {input}, lock {lock_hash}, library {} bytes, executable {} bytes",
        lib.metadata()?.len(),
        binary.metadata()?.len()
    ))
}
