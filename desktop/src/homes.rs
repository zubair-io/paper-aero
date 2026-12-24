//! The homes this computer knows: where each one is, and which one the app opens.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::{env, fs, io};

/// Where a home keeps Paper Aero, and so how it lets people in.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// Paper Aero on its own.
    Standalone,
    /// Paper Aero as a part of Just Maple, with Just Maple's sign-in.
    JustMaple,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Home {
    pub kind: Kind,
    /// Scheme, host and port, without a slash at the end.
    pub address: String,
    /// The SHA-256 of its certificate, in hex, for a home that signed its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub print: Option<String>,
}

impl Home {
    pub fn standalone(address: &str) -> Self {
        Self {
            kind: Kind::Standalone,
            address: address.trim_end_matches('/').into(),
            print: None,
        }
    }

    pub fn api(&self) -> String {
        match self.kind {
            Kind::Standalone => format!("{}/api", self.address),
            Kind::JustMaple => format!("{}/api/paper-aero", self.address),
        }
    }

    pub fn name(&self) -> String {
        let host = self.address.split("://").last().unwrap_or(&self.address);
        match self.kind {
            Kind::JustMaple => "Just Maple".into(),
            Kind::Standalone if is_here(host) => "This computer".into(),
            Kind::Standalone => host.split(':').next().unwrap_or(host).into(),
        }
    }

    /// What its key is filed under in the system's keychain.
    pub fn key_name(&self) -> String {
        format!("{}/#paper-aero", self.address)
    }
}

/// Whether a host, with or without a port, is this computer.
pub fn is_here(host: &str) -> bool {
    host.starts_with("[::1]") || matches!(host.split(':').next(), Some("localhost" | "127.0.0.1"))
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct Homes {
    /// The address of the one to open.
    #[serde(default)]
    current: Option<String>,
    #[serde(default)]
    pub all: Vec<Home>,
}

impl Homes {
    /// What was kept, or nothing if there is no file or it can't be read as one.
    pub fn load(folder: &Path) -> Self {
        fs::read(folder.join(FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, folder: &Path) -> io::Result<()> {
        fs::create_dir_all(folder)?;
        let unfinished = folder.join(format!("{FILE}.new"));
        fs::write(&unfinished, serde_json::to_vec_pretty(self)?)?;
        fs::rename(unfinished, folder.join(FILE))
    }

    pub fn current(&self) -> Option<&Home> {
        let current = self.current.as_ref()?;
        self.all.iter().find(|home| home.address == *current)
    }

    /// Opens this one from now on.
    pub fn choose(&mut self, home: Home) {
        self.current = Some(home.address.clone());
        match self.all.iter_mut().find(|h| h.address == home.address) {
            Some(known) => *known = home,
            None => self.all.push(home),
        }
    }

    pub fn forget(&mut self, address: &str) {
        self.all.retain(|home| home.address != address);
        if self.current.as_deref() == Some(address) {
            self.current = None;
        }
    }
}

const FILE: &str = "homes.json";

/// Where this app keeps its settings, by each system's custom.
pub fn folder() -> Option<PathBuf> {
    let at = |name: &str| env::var_os(name).filter(|path| !path.is_empty());
    if cfg!(windows) {
        return Some(PathBuf::from(at("APPDATA")?).join("Paper Aero"));
    }
    let own = PathBuf::from(at("HOME")?);
    if cfg!(target_os = "macos") {
        return Some(own.join("Library/Application Support/Paper Aero"));
    }
    let settings = at("XDG_CONFIG_HOME").map_or_else(|| own.join(".config"), PathBuf::from);
    Some(settings.join("paper-aero"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn just_maple() -> Home {
        Home {
            kind: Kind::JustMaple,
            address: "https://maple.example".into(),
            print: None,
        }
    }

    #[test]
    fn remembers_which_home_to_open() {
        let folder = env::temp_dir().join(format!("paper-aero-{}", uuid::Uuid::new_v4()));
        assert_eq!(Homes::load(&folder).current(), None);
        let here = Home::standalone("http://localhost:8787/");
        let mut homes = Homes::default();
        homes.choose(here.clone());
        homes.choose(just_maple());
        homes.save(&folder).unwrap();
        let mut homes = Homes::load(&folder);
        assert_eq!(homes.current(), Some(&just_maple()));
        homes.choose(here.clone());
        assert_eq!((homes.current(), homes.all.len()), (Some(&here), 2));
        homes.forget(&here.address);
        assert_eq!((homes.current(), homes.all.len()), (None, 1));
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn knows_where_each_kind_keeps_its_api_and_what_to_call_it() {
        assert_eq!(just_maple().api(), "https://maple.example/api/paper-aero");
        assert_eq!(just_maple().name(), "Just Maple");
        let here = Home::standalone("http://localhost:8787/");
        assert_eq!(here.api(), "http://localhost:8787/api");
        assert_eq!(here.name(), "This computer");
        let there = Home::standalone("https://studio.local:8788");
        assert_eq!(there.name(), "studio.local");
        assert!(!is_here("localhost.example"));
    }
}
