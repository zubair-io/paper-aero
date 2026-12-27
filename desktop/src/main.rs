#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("paper-aero-desktop {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    paper_aero_desktop::run();
}
