//! Gives the Windows executable its icon and version details. Other systems take theirs from the package.
use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=assets/icon/paper-aero.ico");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let variable = |name: &str| env::var(name).unwrap_or_else(|_| panic!("cargo sets {name}"));
    let version = variable("CARGO_PKG_VERSION");
    let numbers = ["MAJOR", "MINOR", "PATCH"]
        .map(|part| variable(&format!("CARGO_PKG_VERSION_{part}")))
        .join(",");
    let icon = PathBuf::from(variable("CARGO_MANIFEST_DIR"))
        .join("assets/icon/paper-aero.ico")
        .display()
        .to_string()
        .replace('\\', "/");
    // GPUI draws the window's icon from icon resource 1.
    let resource = format!(
        r#"1 ICON "{icon}"
1 VERSIONINFO
FILEVERSION {numbers},0
PRODUCTVERSION {numbers},0
FILEOS 0x40004
FILETYPE 0x1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "ProductName", "Paper Aero"
      VALUE "FileDescription", "Paper Aero"
      VALUE "CompanyName", "Paper Aero"
      VALUE "InternalName", "paper-aero-desktop"
      VALUE "OriginalFilename", "paper-aero-desktop.exe"
      VALUE "FileVersion", "{version}"
      VALUE "ProductVersion", "{version}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
"#
    );
    let script = PathBuf::from(variable("OUT_DIR")).join("paper-aero.rc");
    fs::write(&script, resource).expect("write the resource script");
    embed_resource::compile(&script, embed_resource::NONE)
        .manifest_required()
        .expect("compile the Windows icon and version details");
}
