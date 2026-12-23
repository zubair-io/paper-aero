//! Fixed native recipe. No project manifest, shell or installer is evaluated.
use super::*;
use sha2::{Digest, Sha256};
use std::process::Stdio;
use tokio::io::AsyncReadExt;

pub const CHECK: &str =
    "test -s Sources/main.swift && test -s Sources/Preview.swift && test -s Tests/main.swift";
pub const SWIFTC: &str =
    "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc";
const SDK: &str = "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk";
const SAMPLE: &str = "iss030e122639.NEF";
pub const MAX_TURN: i64 = 16384;
const POLICY: resource_policy::Budget = resource_policy::Budget {
    max_output: 120000,
    max_elapsed_ms: 3600000,
    max_turn: MAX_TURN,
    min_free_bytes: 3 << 30,
};
static SLOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

pub fn enabled(a: &App, k: &str) -> Result<bool> {
    Ok(a.db
        .lock()
        .unwrap()
        .prepare("select 1 from supervisor_config where session_id=? and recipe='isolated-m0'")?
        .exists([k])?)
}

pub async fn budget(a: &App, k: &str, endpoint: Option<&str>) -> Result<Option<i64>> {
    if !enabled(a, k)? {
        return Ok(None);
    }
    let local = endpoint.map(recovery::local_host).unwrap_or(true);
    let mut waiting = false;
    while local {
        ensure!(
            a.rows(
                "select 1 from sessions where id=? and status in ('running','review')",
                &[k]
            )?
            .len()
                == 1,
            "Stopped during resource wait"
        );
        let remaining=a.rows("select (unixepoch()-created_at)*1000 as elapsed from supervisor_jobs where session_id=?",&[k])?;
        ensure!(
            remaining[0]["elapsed"].as_i64().unwrap_or(i64::MAX) < POLICY.max_elapsed_ms,
            "Resource wait reached job budget"
        );
        let output = timeout(
            Duration::from_secs(3),
            Command::new("/usr/sbin/sysctl")
                .args(["-n", "kern.memorystatus_vm_pressure_level"])
                .env_clear()
                .kill_on_drop(true)
                .output(),
        )
        .await??;
        ensure!(
            output.status.success(),
            "Missing Mac memory pressure metric"
        );
        let level = std::str::from_utf8(&output.stdout)?.trim().parse::<u32>()?;
        if !recovery::wait_for_memory(local, endpoint.is_none(), level) {
            if waiting {
                recovery::memory_event(a, k, "resumed", "Memory pressure normal. Resuming.")?;
            }
            break;
        }
        if !waiting {
            recovery::memory_event(
                a,
                k,
                "waiting",
                "Waiting for Mac memory pressure to return to normal. Automatic retry within job budget.",
            )?;
            waiting = true;
        }
        sleep(Duration::from_secs(5)).await;
    }
    let dir = a.dir.clone();
    let free = tokio::task::spawn_blocking(move || resource_policy::free_bytes(&dir)).await??;
    let db = a.db.lock().unwrap();
    let (output,elapsed):(i64,i64)=db.query_row("select tokens_out,(unixepoch()-j.created_at)*1000 from sessions s join supervisor_jobs j on s.id=j.session_id where s.id=?",[k],|r|Ok((r.get(0)?,r.get(1)?)))?;
    let cap = resource_policy::allowance(&POLICY, output, elapsed, free);
    db.execute(
        "insert into supervisor_events(session_id,event,detail) values(?,'budget',?)",
        params![
            k,
            json!({"output":output,"ms":elapsed,"free":free,"cap":cap.as_ref().ok()}).to_string()
        ],
    )?;
    Ok(Some(cap?))
}

fn read(root: &Path, name: &str, max: u64) -> Result<Vec<u8>> {
    use std::io::Read;
    let path = root.join(name);
    ensure!(
        path.canonicalize()? == path && path.is_file(),
        "Expected regular input {name}"
    );
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(max + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= max, "Oversize input {name}");
    Ok(bytes)
}

pub(crate) async fn limited(c: &mut Command, seconds: u64) -> Result<(bool, String)> {
    async fn drain(r: impl tokio::io::AsyncRead + Unpin) -> std::io::Result<Vec<u8>> {
        let mut data = vec![];
        r.take(65536).read_to_end(&mut data).await?;
        Ok(data)
    }
    let mut child = c
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let (status, mut stdout, stderr) = timeout(Duration::from_secs(seconds), async {
        tokio::try_join!(child.wait(), drain(out), drain(err))
    })
    .await
    .context("Native stage timed out")??;
    stdout.extend(stderr);
    Ok((
        status.success(),
        format!("{status}\n{}", String::from_utf8_lossy(&stdout)),
    ))
}

async fn build(folder: &Path, work: &Path, main: &Path, output: &Path) -> Result<(bool, String)> {
    let mut c = isolation::command(&folder.join("build.sb"), work, Path::new(SWIFTC))?;
    c.args(["-sdk", SDK, "-j", "2", "-module-cache-path"])
        .arg(work.join("cache"))
        .arg("-O")
        .arg(work.join("Preview.swift"))
        .arg(main)
        .arg("-o")
        .arg(output);
    limited(&mut c, 90).await
}

fn profiles(folder: &Path) -> Result<()> {
    fs::write(
        folder.join("build.sb"),
        include_str!("../runtime/isolation/build.sb"),
    )?;
    fs::write(
        folder.join("run.sb"),
        include_str!("../runtime/isolation/run.sb"),
    )?;
    Ok(())
}

pub async fn verify(root: &Path, folder: &Path, probe: &Path) -> Result<V> {
    let _slot = SLOT.acquire().await?;
    ensure!(
        resource_policy::free_bytes(
            folder
                .ancestors()
                .find(|p| p.exists())
                .context("Missing volume")?
        )? >= POLICY.min_free_bytes,
        "Low disk before compilation"
    );
    fs::create_dir_all(folder)?;
    let folder = &folder.canonicalize()?;
    profiles(folder)?;
    let tmp = tempfile::tempdir_in(folder)?;
    let work = tmp.path();
    let run = folder.join("run");
    let contents = run.join("MaplePreview.app/Contents");
    let exe = contents.join("MacOS/MaplePreview");
    fs::create_dir_all(contents.join("MacOS"))?;
    fs::create_dir_all(contents.join("Resources"))?;
    let mut raw = read(root, SAMPLE, 32000000)?;
    ensure!(
        format!("{:x}", Sha256::digest(&raw))
            == "5922721d13f11795557d97fdeb0a60b900086c402bc82a848ff280d15b99ffd4",
        "Unexpected sample"
    );
    let reference = folder.join("reference.jpg");
    fs::write(&reference, &raw[156800..156800 + 855182])?;
    fs::write(run.join(SAMPLE), &raw)?;
    fs::write(contents.join("Resources").join(SAMPLE), &raw)?;
    raw[127] = 6;
    fs::write(run.join("portrait.NEF"), raw)?;
    fs::write(
        contents.join("Info.plist"),
        r#"<plist version="1.0"><dict><key>CFBundleName</key><string>MaplePreview</string><key>CFBundleExecutable</key><string>MaplePreview</string><key>CFBundleIdentifier</key><string>local.paper.MaplePreview</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>"#,
    )?;
    fs::write(
        work.join("Preview.swift"),
        read(root, "Sources/Preview.swift", 262144)?,
    )?;
    for (name, input) in [
        // Establish which side of the interface is broken before the
        // generated test is eligible for a repair.
        ("operator", ""),
        ("tests", "Tests/main.swift"),
        ("viewer", "Sources/main.swift"),
    ] {
        let main = work.join("main.swift");
        let src = if input.is_empty() {
            include_bytes!("../runtime/isolation/Checks.swift").to_vec()
        } else {
            read(root, input, 262144)?
        };
        fs::write(&main, src)?;
        let output = work.join(name);
        let (ok, log) = build(folder, work, &main, &output).await?;
        fs::write(folder.join(format!("{name}-build.log")), &log)?;
        if !ok {
            return Ok(
                json!({"owner": if name=="operator" || log.lines().any(|s|s.contains("Preview.swift:")&&s.contains("error:")) {"Sources/Preview.swift"}else{input},"compile":format!("{name} compile: {}",log.chars().take(2200).collect::<String>())}),
            );
        }
        if name == "viewer" {
            fs::copy(output, &exe)?;
            break;
        }
        let test = run.join(name);
        fs::copy(output, &test)?;
        let mut c = isolation::command(&folder.join("run.sb"), &run, &test)?;
        let (ok, log) = limited(&mut c, 20).await?;
        fs::write(folder.join(format!("{name}.log")), &log)?;
        if !ok || (name == "operator" && !log.lines().any(|s| s == "operator-ok")) {
            return Ok(
                json!({"owner":if name=="operator"{"Sources/Preview.swift"}else{input},"test":format!("{name} failed: {}",log.chars().take(1500).collect::<String>())}),
            );
        }
    }
    let portrait = folder.join("portrait.png");
    let oracle = folder.join("Orientation.swift");
    fs::write(&oracle, include_str!("../runtime/review/Orientation.swift"))?;
    let (ok, log) = limited(
        Command::new("/usr/bin/swift")
            .arg(oracle)
            .arg(&reference)
            .arg(&portrait)
            .current_dir(folder),
        90,
    )
    .await?;
    ensure!(ok, "Orientation reference failed {log}");
    for label in ["first", "second", "third", "bundled", "portrait"] {
        let rotated = label == "portrait";
        let mut c = Command::new(probe);
        c.current_dir(folder)
            .env("PAPER_VIEWER_PROFILE", folder.join("run.sb"))
            .env("PAPER_VIEWER_ROOT", &run)
            .arg(&exe)
            .arg(run.join(if rotated { "portrait.NEF" } else { SAMPLE }))
            .arg(if rotated { &portrait } else { &reference })
            .arg(folder.join(format!("frame-{label}.png")));
        if label == "bundled" {
            c.arg("--bundled");
        }
        let out = timeout(Duration::from_secs(35), c.kill_on_drop(true).output()).await??;
        fs::write(
            folder.join(format!("{label}.log")),
            format!("{}\n{}", out.status, String::from_utf8_lossy(&out.stdout)),
        )?;
        if out.status.code() == Some(7) {
            return Ok(
                json!({"pixels":format!("{label} pixels incorrect. Check aspect fit and outer TIFF orientation (portrait uses 6).")}),
            );
        }
        ensure!(
            out.status.success(),
            "Inconclusive verification, {label} capture {} at {}",
            out.status,
            folder.display()
        );
    }
    Ok(json!({}))
}

#[tokio::test]
#[ignore = "requires Xcode, a known test project and a signed screen probe"]
async fn known_viewer() -> Result<()> {
    let base = PathBuf::from(env::var("PAPER_TEST_BASE")?);
    let issues = verify(
        &base.join("known"),
        &base.join("check-output").join(id()),
        &PathBuf::from(env::var("PAPER_TEST_PROBE")?),
    )
    .await?;
    ensure!(issues == json!({}), "{issues}");
    Ok(())
}

#[tokio::test]
#[cfg(target_os = "macos")]
async fn confinement() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let folder = &tmp.path().canonicalize()?;
    profiles(folder)?;
    let work = folder.join("private work");
    fs::create_dir(&work)?;
    fs::write(folder.join("outside"), "secret")?;
    fs::write(work.join("Preview.swift"), "")?;
    let main = work.join("main.swift");
    fs::write(
        &main,
        r#"
 import Foundation
 import Darwin
 guard getenv("USER")==nil, !FileManager.default.createFile(atPath:"blocked",contents:nil),
       (try? Data(contentsOf: URL(fileURLWithPath:"../outside"))) == nil else { exit(10) }
 let p=Process()
 p.executableURL=URL(fileURLWithPath:"/usr/bin/true")
 do { try p.run(); exit(11) } catch {}
 let fd=socket(AF_INET,SOCK_STREAM,0)
 var addr=sockaddr_in()
 addr.sin_family=sa_family_t(AF_INET)
 addr.sin_port=UInt16(CommandLine.arguments[1])!.bigEndian
 addr.sin_addr.s_addr=inet_addr("127.0.0.1")
 let rc=withUnsafePointer(to:&addr){ ptr in ptr.withMemoryRebound(to:sockaddr.self,capacity:1){connect(fd,$0,socklen_t(MemoryLayout<sockaddr_in>.size))}}
 guard rc == -1 else { exit(12) }
 print("denied")
 "#,
    )?;
    let exe = work.join("check");
    let (ok, log) = build(folder, &work, &main, &exe).await?;
    ensure!(ok, "{log}");
    let socket = std::net::TcpListener::bind("127.0.0.1:0")?;
    let mut c = isolation::command(&folder.join("run.sb"), &work, &exe)?;
    let (ok, log) = limited(c.arg(socket.local_addr()?.port().to_string()), 10).await?;
    ensure!(ok && log.contains("denied"), "{log}");
    Ok(())
}

#[test]
fn rejects_redirected_and_oversize_inputs() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    fs::write(root.join("file"), "large")?;
    std::os::unix::fs::symlink(root.join("file"), root.join("link"))?;
    ensure!(read(&root, "file", 4).is_err() && read(&root, "link", 5).is_err());
    ensure!(read(&root, "file", 5)? == b"large");
    Ok(())
}
