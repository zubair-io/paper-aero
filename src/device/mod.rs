// Device commands use host-owned Xcode templates. No shell or signing arguments
// are accepted from the guest. Selection is bound to the discovered device ID.
use super::*;
use sha2::{Digest, Sha256};

pub fn valid(args: &[String]) -> bool {
    match args {
        [op] => op == "ios-devices",
        [op, token] if op == "ios-device" => {
            token.len() == 16 && token.bytes().all(|x| x.is_ascii_hexdigit())
        }
        [op, ..] if op == "xcode-open" && args.len() >= 3 => {
            let mut static_args = args.to_vec();
            static_args[0] = "ios-static".into();
            recipe::valid(&static_args)
        }
        _ => false,
    }
}

async fn ctl(args: &[&str]) -> Result<V> {
    let temp = tempfile::tempdir()?;
    let file = temp.path().join("result.json");
    let out = Command::new("/usr/bin/xcrun")
        .arg("devicectl")
        .args(args)
        .args(["--timeout", "75", "--json-output"])
        .arg(&file)
        .kill_on_drop(true)
        .output()
        .await?;
    ensure!(
        out.status.success(),
        "Device operation failed. Check pairing, Developer Mode and unlock state. {}",
        String::from_utf8_lossy(&out.stderr)
            .chars()
            .take(1200)
            .collect::<String>()
    );
    let result: V = serde_json::from_slice(&fs::read(file)?)?;
    Ok(result["result"].clone())
}

struct Phone {
    name: String,
    id: String,
    token: String,
    available: bool,
}
fn phone(d: &V, k: &str) -> Option<Phone> {
    let hw = &d["hardwareProperties"];
    let c = &d["connectionProperties"];
    if hw["reality"] != "physical" || hw["deviceType"] != "iPhone" || c["pairingState"] != "paired"
    {
        return None;
    }
    let id = hw["udid"].as_str()?.to_owned();
    let token = format!("{:x}", Sha256::digest(format!("{k}/{id}")))[..16].to_owned();
    let name = d["deviceProperties"]["name"]
        .as_str()?
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    Some(Phone {
        name,
        id,
        token,
        available: c["tunnelState"] != "unavailable",
    })
}
async fn phones(k: &str) -> Result<Vec<Phone>> {
    Ok(ctl(&["list", "devices"]).await?["devices"]
        .as_array()
        .context("Device list unavailable")?
        .iter()
        .filter_map(|d| phone(d, k))
        .collect())
}
pub async fn list(k: &str) -> Result<String> {
    let options: Vec<_> = phones(k)
        .await?
        .into_iter()
        .map(|p| json!({"name":p.name,"token":p.token,"available":p.available}))
        .collect();
    ensure!(
        !options.is_empty(),
        "No paired iPhone. Connect and pair in Xcode."
    );
    Ok(json!(options).to_string())
}

pub struct Deployment {
    phone: Phone,
    team: String,
    opened: String,
    bundle: String,
}
impl Deployment {
    pub fn reason(&self) -> String {
        format!(
            "Sign {} with development team {}, allow Xcode to register the device and update provisioning, install or replace this app on iPhone {:?} ({}), and verify launch. Includes any reviewed sample files. No distribution.",
            self.bundle, self.team, self.phone.name, self.phone.token
        )
    }
}
pub async fn prepare(
    a: &Server,
    k: &str,
    token: &str,
    input: &str,
    cwd: &str,
) -> Result<Deployment> {
    let phone = phones(k)
        .await?
        .into_iter()
        .find(|p| p.token == token && p.available)
        .context("Requested phone unavailable. Use ios-devices and check pairing.")?;
    let opened=a.rows("select o.id from operations o join bridge_audit_logs b on o.id=b.id where o.session_id=? and o.input=? and b.relative_cwd=? and o.status='succeeded' and json_extract(b.args_json,'$[0]')='xcode-open' order by o.rowid desc limit 1",&[k,input,cwd])?.pop().context("Run xcode-open first from this exact workspace.")?;
    let team = fs::read_to_string(a.dir.join("apple-team"))
        .context("Set your Apple development team ID in ~/.paperaero/apple-team on the Mac.")?
        .trim()
        .to_owned();
    ensure!(
        team.len() == 10
            && team
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()),
        "Invalid development team"
    );
    Ok(Deployment {
        phone,
        team,
        opened: field(&opened, "id")?.to_owned(),
        bundle: bundle(k),
    })
}
fn bundle(k: &str) -> String {
    format!("local.paperaero.spike{}", &k[..12])
}
fn template(dir: &Path, bundle: &str) -> Result<PathBuf> {
    let project = dir.join("Spike.xcodeproj");
    fs::create_dir(&project)?;
    fs::write(
        project.join("project.pbxproj"),
        include_str!("project.pbxproj").replace("BUNDLE_TOKEN", bundle),
    )?;
    fs::write(dir.join("main.m"), include_bytes!("main.m"))?;
    Ok(project)
}

pub async fn open(
    a: &Server,
    log: &str,
    entry: &Path,
    lib: &Path,
    fixture: Option<fixture::Fixture>,
) -> Result<String> {
    let session = a.one("bridge_audit_logs", log)?;
    let k = field(&session, "session_id")?;
    let dir = a.dir.join("xcode").join(log);
    fs::create_dir_all(&dir)?;
    let inputs = dir.join("Inputs");
    fs::create_dir(&inputs)?;
    fs::create_dir(inputs.join("Documents"))?;
    if let Some(files) = fixture {
        files.install(&inputs)?;
    }
    fs::copy(entry, inputs.join("entry.m"))?;
    fs::copy(lib, inputs.join("libSpike.a"))?;
    let digest = sources::snapshot(&inputs, None)?;
    fs::write(dir.join("inputs.sha256"), digest)?;
    let project = template(&inputs, &bundle(k))?;
    let result = Command::new("/usr/bin/open")
        .args(["-a", "Xcode"])
        .arg(&project)
        .kill_on_drop(true)
        .status()
        .await?;
    ensure!(result.success(), "Could not open Xcode");
    let script = r#"on run argv
set targetPath to item 1 of argv
tell application "Xcode"
repeat 30 times
repeat with doc in workspace documents
try
set loc to path of doc as text
if (loc is targetPath or loc starts with (targetPath & "/")) and (loaded of doc) then return "loaded"
end try
end repeat
delay 1
end repeat
end tell
return "unverified"
end run"#;
    let out = Command::new("/usr/bin/osascript")
        .args(["-e", script])
        .arg(&project)
        .kill_on_drop(true)
        .output()
        .await?;
    ensure!(
        out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "loaded",
        "Xcode open requested but workspace load not verified. Check Mac Automation permission. {}",
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(format!(
        "Xcode loaded {}. Device Rust library compiled. Use ios-devices and ios-device from the same Cargo workspace for deployment.",
        project.display()
    ))
}

pub async fn install(a: &Server, log: &str, plan: Deployment) -> Result<String> {
    let folder = a.dir.join("xcode").join(&plan.opened);
    let tmp = tempfile::tempdir_in(&a.dir)?;
    let t = tmp.path();
    let inputs = t.join("Inputs");
    fs::create_dir(&inputs)?;
    let original = folder.join("Inputs");
    for name in ["entry.m", "libSpike.a"] {
        fs::copy(original.join(name), inputs.join(name))?;
    }
    fs::create_dir(inputs.join("Documents"))?;
    sources::snapshot(&original.join("Documents"), Some(&inputs.join("Documents")))?;
    ensure!(
        sources::snapshot(&inputs, None)? == fs::read_to_string(folder.join("inputs.sha256"))?,
        "Inputs changed. Request xcode-open again."
    );
    // Never execute a modified project or workspace script during signing.
    template(&inputs, &plan.bundle)?;
    let id = &plan.phone.id;
    let dest = format!("platform=iOS,id={id}");
    let team = format!("DEVELOPMENT_TEAM={}", plan.team);
    let logfile = a.dir.join(format!("{log}.log"));
    recipe::step(
        &inputs,
        Path::new("/usr/bin/xcodebuild"),
        &[
            "-project",
            "Spike.xcodeproj",
            "-scheme",
            "Spike",
            "-configuration",
            "Debug",
            "-destination",
            &dest,
            "-derivedDataPath",
            "../Products",
            "-allowProvisioningUpdates",
            "-allowProvisioningDeviceRegistration",
            &team,
            "build",
        ],
        "Development build",
        &logfile,
        t,
    )
    .await?;
    let app = t.join("Products/Build/Products/Debug-iphoneos/Spike.app");
    let app = app.to_str().context("Invalid app path")?;
    ctl(&["device", "install", "app", "--device", id, app]).await?;
    // A wireless transfer can outlast the phone's auto-lock timer. Retry just
    // the approved launch, never signing or installing again while waiting.
    let until = Instant::now() + Duration::from_secs(120);
    let mut notified = false;
    let result = loop {
        let launch = ctl(&["device", "process", "launch", "--device", id, &plan.bundle]).await;
        match launch {
            Ok(value) => break value,
            Err(err)
                if err.to_string().contains("BSErrorCodeDescription = Locked")
                    && Instant::now() < until =>
            {
                if !notified {
                    a.change("update bridge_audit_logs set reason=reason||' Installed. Unlock the phone now. Waiting up to two minutes for launch.' where id=?",[log])?;
                    notified = true;
                }
                sleep(Duration::from_secs(4)).await;
            }
            Err(err) => bail!("Installed but launch failed. {err}"),
        }
    };
    let pid = result["process"]["processIdentifier"]
        .as_u64()
        .or_else(|| result["processIdentifier"].as_u64())
        .context("Installed, but no process ID from launch")?;
    sleep(Duration::from_secs(5)).await;
    let check = ctl(&[
        "device",
        "info",
        "processes",
        "--device",
        id,
        "--filter",
        &format!("processIdentifier == {pid}"),
    ])
    .await?;
    ensure!(
        check["runningProcesses"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|r| r["processIdentifier"] == pid
                && r["executable"]
                    .as_str()
                    .is_some_and(|s| s.ends_with("/Spike.app/Spike")))),
        "Installed but app process did not survive the launch check"
    );
    Ok(format!(
        "Signed and installed {} on {:?}. Verified Spike process {pid} running after five seconds. Screen contents require device review.",
        plan.bundle, plan.phone.name
    ))
}

#[test]
fn physical_devices_only() {
    let mut sample = json!({"identifier":"abc","hardwareProperties":{"udid":"123","reality":"physical","deviceType":"iPhone"},"deviceProperties":{"name":"Example"},"connectionProperties":{"pairingState":"paired","tunnelState":"connected"}});
    let p = phone(&sample, "session").unwrap();
    assert!(valid(&["ios-device".into(), p.token.clone()]));
    assert_ne!(p.token, phone(&sample, "other").unwrap().token);
    sample["hardwareProperties"]["reality"] = json!("simulated");
    assert!(phone(&sample, "session").is_none());
    assert!(!valid(&["ios-device".into(), "--help".into()]));
    assert!(!valid(&[
        "xcode-open".into(),
        "app".into(),
        "../main.m".into()
    ]));
}
