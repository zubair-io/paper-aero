use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{io::Read, path::Component, process::Stdio};
use tokio::io::AsyncWriteExt;

pub fn bind(db: &Connection, k: &str, v: &V) -> Result<()> {
    if v.is_null() {
        return Ok(());
    }
    let path = field(v, "path")?;
    let expected = field(v, "expected")?;
    ensure!(expected.len()<=512 && path.len()<=512 && !path.contains('\0') && path.ends_with(".html")
        && Path::new(path).components().all(|p| matches!(p,Component::Normal(name) if !matches!(name.to_str(), Some(".git"|"target"|"DerivedData"|".DS_Store")))),
        "Choose a project-relative .html preview and a short expected phrase");
    db.execute(
        "insert into manager_visual(session_id,path,expected) values(?,?,?)",
        params![k, path, expected],
    )?;
    Ok(())
}

fn preview(root: &Path, path: &str) -> Result<String> {
    let mut file = root.to_owned();
    for part in Path::new(path).components() {
        file.push(part);
        ensure!(
            !file.symlink_metadata()?.is_symlink(),
            "Preview cannot follow a symbolic link"
        );
    }
    ensure!(
        file.is_file() && file.canonicalize()?.starts_with(root),
        "Invalid HTML preview"
    );
    let mut html = String::new();
    fs::File::open(file)?
        .take(4_194_305)
        .read_to_string(&mut html)?;
    ensure!(html.len() <= 4_194_304, "Preview exceeds 4 MiB");
    Ok(html)
}

async fn capture(html: String, expected: &str) -> Result<(bool, String, [String; 2])> {
    let exe = env::current_exe()?;
    let bundle = exe
        .parent()
        .context("Missing app")?
        .join("../Resources/Visual");
    let (script, pw) =
        if exe.parent().and_then(Path::file_name) == Some(std::ffi::OsStr::new("MacOS")) {
            (bundle.join("visual.cjs"), bundle.join("playwright-core"))
        } else {
            let base = Path::new(env!("CARGO_MANIFEST_DIR"));
            (
                base.join("runtime/visual.cjs"),
                base.join("web/node_modules/playwright-core"),
            )
        };
    let node = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
        .iter()
        .find(|p| Path::new(p).is_file())
        .context("Install Node.js for visual checks")?;
    let mut proc = Command::new(node)
        .arg(script)
        .arg(pw)
        .current_dir("/")
        .env_clear()
        .env("HOME", env::var("HOME")?)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    proc.stdin
        .take()
        .context("Missing preview input")?
        .write_all(
            json!({"html":html,"expected":expected})
                .to_string()
                .as_bytes(),
        )
        .await?;
    let output = proc.wait_with_output().await?;
    ensure!(
        output.status.success(),
        "Chrome capture failed. {}",
        String::from_utf8_lossy(&output.stderr)
            .chars()
            .take(320)
            .collect::<String>()
    );
    let rows: V = serde_json::from_slice(&output.stdout)?;
    let mut images = [String::new(), String::new()];
    let mut errors = vec![];
    for (i, (name, w, h)) in [("desktop", 1280, 800), ("phone", 393, 852)]
        .into_iter()
        .enumerate()
    {
        let row = &rows[i];
        ensure!(row["name"] == name, "Missing viewport");
        let encoded = field(row, "image")?;
        let png = STANDARD.decode(encoded)?;
        let mut decoder = png::Decoder::new(std::io::Cursor::new(png)).read_info()?;
        ensure!(
            decoder.info().size() == (w, h),
            "Wrong screenshot dimensions"
        );
        let mut data = vec![
            0;
            decoder
                .output_buffer_size()
                .context("Oversize screenshot")?
        ];
        let info = decoder.next_frame(&mut data)?;
        let channels = info.color_type.samples();
        ensure!(channels >= 3, "Invalid screenshot");
        if data
            .chunks_exact(channels)
            .filter(|p| p[..3] != data[..3])
            .take(32)
            .count()
            < 32
        {
            errors.push(format!("{name}: blank screenshot"));
        }
        for err in row["errors"]
            .as_array()
            .context("Missing inspection result")?
        {
            errors.push(format!(
                "{name}: {}",
                err.as_str()
                    .context("Invalid inspection")?
                    .chars()
                    .take(180)
                    .collect::<String>()
            ));
        }
        images[i] = encoded.to_owned();
    }
    let ok = errors.is_empty();
    Ok((
        ok,
        if ok {
            "Desktop and phone checks passed".into()
        } else {
            errors.join("\n")
        },
        images,
    ))
}

pub async fn verify(a: &App, k: &str, digest: &str) -> Result<Option<(bool, String)>> {
    let Some(spec) = a
        .rows(
            "select path,expected from manager_visual where session_id=?",
            &[k],
        )?
        .pop()
    else {
        return Ok(None);
    };
    let check = async {
        let html = preview(&milestones::root(a, k)?, field(&spec, "path")?)?;
        capture(html, field(&spec, "expected")?).await
    };
    let (ok, summary, [desktop, phone]) = timeout(Duration::from_secs(45), check)
        .await
        .context("Visual verification timed out")
        .and_then(|r| r)
        .unwrap_or_else(|e| {
            (
                false,
                format!("Visual check failed: {e}"),
                Default::default(),
            )
        });
    a.change("update manager_visual set digest=?,passed=?,summary=?,desktop=?,phone=? where session_id=?",params![digest,ok,summary,desktop,phone,k])?;
    agent::message(a, k, "system", &summary, &V::Null, &V::Null)?;
    Ok(Some((ok, summary)))
}

pub fn shot(a: &Server, k: &str, project: &str, size: &str) -> Result<V> {
    ensure!(matches!(size, "phone" | "desktop"), "Unknown viewport");
    let row=a.rows(&format!("select v.{size} as image from manager_visual v join manager_runs r on v.session_id=r.session_id where v.session_id=? and r.project_id=?"),&[k,project])?.pop().context("Preview unavailable")?;
    Ok(json!(format!(
        "data:image/png;base64,{}",
        field(&row, "image")?
    )))
}
