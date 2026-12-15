// Data for a reviewed launch comes only from regular files in the approved snapshot.
use super::*;
use sha2::{Digest, Sha256};

pub struct Fixture {
    files: Vec<(std::ffi::OsString, fs::File)>,
    bytes: u64,
    digest: String,
}

pub fn valid(path: &str) -> bool {
    !path.is_empty()
        && path.len() < 384
        && !path.starts_with('-')
        && !path.chars().any(char::is_control)
        && Path::new(path)
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
}
impl Fixture {
    pub fn open(root: &Path, path: &str) -> Result<Self> {
        ensure!(
            valid(path),
            "Use a relative RAW fixture directory inside the Cargo workspace"
        );
        let folder = root.join(path);
        ensure!(
            folder.canonicalize()? == folder && folder.is_dir(),
            "Expected an ordinary fixture directory"
        );
        let mut entries = fs::read_dir(&folder)?.collect::<std::io::Result<Vec<_>>>()?;
        entries.sort_by_key(|item| item.file_name());
        let mut files = Vec::new();
        let mut bytes = 0u64;
        let mut digest = Sha256::new();
        for item in entries {
            let name = item.file_name();
            let ext = Path::new(&name)
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(
                ext.as_str(),
                "dng"
                    | "cr2"
                    | "cr3"
                    | "nef"
                    | "arw"
                    | "raf"
                    | "rw2"
                    | "orf"
                    | "pef"
                    | "srw"
                    | "nrw"
                    | "raw"
            ) {
                continue;
            }
            ensure!(
                item.file_type()?.is_file(),
                "RAW inputs must be regular files"
            );
            ensure!(files.len() < 200, "Use at most 200 RAW files per launch");
            let mut file = fs::File::open(item.path())?;
            let len = file.metadata()?.len();
            ensure!(
                len > 0 && len <= 12 * 1024 * 1024 * 1024u64 - bytes,
                "Empty file or fixture exceeds 12 GiB"
            );
            bytes += len;
            digest.update(name.as_encoded_bytes());
            digest.update([0]);
            digest.update(len.to_le_bytes());
            std::io::copy(&mut file, &mut digest)?;
            std::io::Seek::rewind(&mut file)?;
            files.push((name, file));
        }
        ensure!(
            !files.is_empty(),
            "No RAW files found at the top level of the fixture directory"
        );
        Ok(Self {
            files,
            bytes,
            digest: format!("{:x}", digest.finalize()),
        })
    }
    pub fn metadata(&self) -> (usize, u64, &str) {
        (self.files.len(), self.bytes, &self.digest)
    }
    pub fn install(mut self, data: &Path) -> Result<String> {
        let docs = data.join("Documents");
        ensure!(
            docs.is_dir() && !docs.is_symlink(),
            "Simulator Documents unavailable"
        );
        let mut digest = Sha256::new();
        for (name, file) in &mut self.files {
            let dest = docs.join(&*name);
            let mut out = fs::File::create_new(&dest)?;
            let len = std::io::copy(file, &mut out)?;
            digest.update(name.as_encoded_bytes());
            digest.update([0]);
            digest.update(len.to_le_bytes());
            std::io::copy(&mut fs::File::open(dest)?, &mut digest)?;
        }
        ensure!(
            format!("{:x}", digest.finalize()) == self.digest,
            "Fixture changed during build"
        );
        Ok(format!(
            "Installed {} RAW files ({} bytes, SHA-256 {}) into Documents. Rendering requires separate verification.",
            self.files.len(),
            self.bytes,
            self.digest
        ))
    }
}

#[test]
fn verified_fixture_delivery() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let dir = root.join("input");
    fs::create_dir(&dir)?;
    fs::create_dir(root.join("Documents"))?;
    for path in ["", "../input", "/input", "x/../input", "."] {
        assert!(!valid(path));
    }
    fs::write(dir.join("notes.txt"), "exclude")?;
    assert!(Fixture::open(&root, "input").is_err());
    fs::write(dir.join("photo.DNG"), "sample")?;
    std::os::unix::fs::symlink("photo.DNG", dir.join("link.raw"))?;
    assert!(Fixture::open(&root, "input").is_err());
    fs::remove_file(dir.join("link.raw"))?;
    let f = Fixture::open(&root, "input")?;
    fs::write(dir.join("photo.DNG"), "edited")?;
    assert!(f.install(&root).is_err());
    fs::remove_file(root.join("Documents/photo.DNG"))?;
    for i in 1..200 {
        fs::write(dir.join(format!("{i}.cr3")), "sample")?;
    }
    assert!(
        Fixture::open(&root, "input")?
            .install(&root)?
            .contains("200 RAW")
    );
    assert!(!root.join("Documents/notes.txt").exists());
    fs::write(dir.join("extra.raw"), "extra")?;
    assert!(Fixture::open(&root, "input").is_err());
    Ok(())
}
