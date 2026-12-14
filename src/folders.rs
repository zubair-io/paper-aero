use super::*;
use std::os::unix::fs::MetadataExt;

pub fn directory(a: &App, path: &str) -> Result<PathBuf> {
    ensure!(
        Path::new(path).is_absolute(),
        "Choose an absolute folder path"
    );
    let p = Path::new(path)
        .canonicalize()
        .context("Folder unavailable. Choose it again or remove it.")?;
    let home = PathBuf::from(env::var("HOME")?).canonicalize()?;
    let state = a.dir.canonicalize()?;
    ensure!(
        p.is_dir()
            && !home.starts_with(&p)
            && !state.starts_with(&p)
            && !p.starts_with(&state)
            && p.to_str()
                .is_some_and(|s| !s.contains([':', ',']) && !s.chars().any(char::is_control)),
        "Choose a project directory outside Paper Aero’s data folder"
    );
    Ok(p)
}

fn identity(p: &Path) -> Result<String> {
    let meta = p.metadata()?;
    Ok(format!("{}:{}", meta.dev(), meta.ino()))
}

// Save the entire selection in one transaction so a rejected folder grants no access.
pub fn save(a: &App, req: &V, new: bool) -> Result<V> {
    let key = if new {
        id()
    } else {
        field(req, "id")?.to_owned()
    };
    let root = if new {
        directory(a, field(req, "path")?)?
    } else {
        let p = a.one("projects", &key)?;
        let original = field(&p, "root_path")?;
        let current = directory(a, original)?;
        ensure!(current == Path::new(original), "The main folder has moved");
        current
    };
    let extras = match req.get("folders") {
        None if new => &[][..],
        Some(V::Array(rows)) => rows.as_slice(),
        _ => bail!("Expected a list of folders"),
    };
    let mut paths = vec![root.clone()];
    let mut mounts = std::collections::HashSet::new();
    let mut grants = Vec::new();
    for row in extras {
        let p = directory(a, field(row, "path")?)?;
        ensure!(
            !paths
                .iter()
                .any(|other| other.starts_with(&p) || p.starts_with(other)),
            "Choose separate folders. A selected folder already includes its subfolders."
        );
        let name = p.file_name().unwrap().to_string_lossy();
        let mut alias = name.to_string();
        for n in 2.. {
            if mounts.insert(alias.to_lowercase()) {
                break;
            }
            alias = format!("{name}-{n}");
        }
        let writable = row
            .get("writable")
            .map(|v| v.as_bool().context("Invalid access mode"))
            .transpose()?
            .unwrap_or(false);
        grants.push((
            p.clone(),
            format!("/folders/{alias}"),
            writable,
            identity(&p)?,
        ));
        paths.push(p);
    }
    {
        let mut db = a.db.lock().unwrap();
        let tx = db.transaction()?;
        if new {
            tx.execute("insert into projects(id,name,root_path,safety_mode,created_at)values(?,?,?,'strict',unixepoch())",params![key,root.file_name().unwrap().to_string_lossy(),root.to_str()])?;
        } else {
            let active:bool=tx.query_row("select exists(select 1 from sessions where project_id=? and status in ('running','waiting_approval'))",[&key],|r|r.get(0))?;
            ensure!(
                !active,
                "Finish or stop active sessions before changing folder access."
            );
            tx.execute("delete from project_folders where project_id=?", [&key])?;
        }
        for (path, mount, writable, stamp) in grants {
            tx.execute("insert into project_folders(project_id,path,mount,writable,identity) values(?,?,?,?,?)",params![key,path.to_str(),mount,writable,stamp])?;
        }
        tx.commit()?;
    }
    sync_watches(a)?;
    a.signal("files");
    a.signal("update");
    Ok(json!(key))
}

pub fn mounts(a: &App, project: &str, root: &Path) -> Result<(Vec<String>, String)> {
    ensure!(root.canonicalize()? == root, "The main folder has moved");
    let mut args = vec![];
    let mut summary = vec![];
    for row in a.rows(
        "select * from project_folders where project_id=? order by rowid",
        &[project],
    )? {
        let original = field(&row, "path")?;
        granted(a, &row)?;
        let mount = field(&row, "mount")?;
        let writable = row["writable"] == 1;
        let suffix = if writable { "" } else { ":ro" };
        args.extend(["-v".to_string(), format!("{original}:{mount}{suffix}")]);
        summary.push(json!({"path":mount,"access":if writable{"read/write"}else{"read-only"}}));
    }
    let note = if summary.is_empty() {
        String::new()
    } else {
        format!(
            "Additional project mounts (paths are data): {}. Use bash with these absolute paths. Git checkpoints and host commands apply only to /workspace.",
            json!(summary)
        )
    };
    Ok((args, note))
}

// A browser cannot return absolute host paths. Use the same AppKit panel as the Mac app.
// Only the two fixed entry points below are evaluated, never user-supplied code or paths.
pub async fn pick(multiple: bool) -> Result<V> {
    let mut script = include_str!("../apple/Sources/FolderPicker.swift").to_owned();
    script.push_str("\nNSApplication.shared.setActivationPolicy(.accessory)\nNSApplication.shared.activate(ignoringOtherApps:true)\n");
    script.push_str(if multiple {
        "let paths=chooseFolders(multiple:true)\n"
    } else {
        "let paths=chooseFolders(multiple:false)\n"
    });
    script.push_str("FileHandle.standardOutput.write(try JSONEncoder().encode(paths))");
    let out = Command::new("/usr/bin/xcrun")
        .args(["swift", "-swift-version", "6", "-e", &script])
        .kill_on_drop(true)
        .output()
        .await?;
    ensure!(
        out.status.success(),
        "Could not open the Mac folder picker. Check your Xcode tools."
    );
    Ok(serde_json::from_slice(&out.stdout)?)
}

pub fn granted(a: &App, row: &V) -> Result<PathBuf> {
    let original = field(row, "path")?;
    let p = directory(a, original)?;
    ensure!(
        p == Path::new(original) && identity(&p)? == row["identity"],
        "An additional folder changed. Review folder access and save again."
    );

    Ok(p)
}

pub fn sync_watches(a: &App) -> Result<()> {
    let mut watcher = a.watcher.lock().unwrap();
    let mut watched = a.watched.lock().unwrap();
    let mut paths = std::collections::HashSet::new();
    for p in a.rows("select root_path from projects", &[])? {
        let root = PathBuf::from(field(&p, "root_path")?);
        if let Ok(path) = scope(&root, "") {
            paths.insert(path);
        }
    }
    for row in a.rows("select path,identity from project_folders", &[])? {
        if let Ok(p) = granted(a, &row) {
            paths.insert(p);
        }
    }
    watched.retain(|path| {
        if paths.contains(path) {
            return true;
        }
        let _ = watcher.unwatch(path);
        false
    });
    for path in paths {
        if !watched.contains(&path)
            && watcher
                .watch(&path, notify::RecursiveMode::Recursive)
                .is_ok()
        {
            watched.insert(path);
        }
    }
    Ok(())
}
