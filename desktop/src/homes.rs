//! The homes this computer knows: where each one is, and which one the app opens.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::{env, fs, io};

/// Where a Paper Aero is, and where things are at its address. See CONNECTING.md.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Home {
    /// Scheme, host and port, without a slash at the end.
    pub address: String,
    #[serde(flatten)]
    pub paths: Paths,
    /// The SHA-256 of its certificate, in hex, for a home that signed its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub print: Option<String>,
}

/// What a home says about itself. Each path belongs to its own address.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Paths {
    /// The web app.
    #[serde(default = "top")]
    pub page: String,
    pub api: String,
    pub pair: String,
    /// The page that lets an app in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leave: Option<String>,
}

impl Paths {
    /// Whether they all stay at the home's own address.
    pub fn stay_home(&self) -> bool {
        [
            Some(&self.page),
            Some(&self.api),
            Some(&self.pair),
            self.connect.as_ref(),
            self.leave.as_ref(),
        ]
        .into_iter()
        .flatten()
        .all(|path| {
            let plain = |c: char| c.is_ascii_alphanumeric() || "/-_.".contains(c);
            path.starts_with('/') && !path.starts_with("//") && path.chars().all(plain)
        })
    }
}

fn top() -> String {
    "/".into()
}

impl Default for Paths {
    /// Where the server in `standalone/` has them.
    fn default() -> Self {
        Self {
            page: top(),
            api: "/api".into(),
            pair: "/api/pair".into(),
            connect: None,
            leave: None,
        }
    }
}

impl Home {
    pub fn at(address: &str) -> Self {
        Self {
            address: address.trim_end_matches('/').into(),
            paths: Paths::default(),
            print: None,
        }
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}{path}", self.address)
    }

    pub fn is_here(&self) -> bool {
        is_here(self.host())
    }

    /// With its port, if it has one.
    pub fn host(&self) -> &str {
        self.address.split("://").last().unwrap_or(&self.address)
    }

    pub fn name(&self) -> String {
        let host = self.host();
        match is_here(host) {
            true => "This computer".into(),
            false => host.split(':').next().unwrap_or(host).into(),
        }
    }

    /// What its key is filed under in the system's keychain.
    pub fn key_name(&self) -> String {
        format!("{}/#paper-aero", self.address)
    }
}

/// What to call the computer this runs on, in a sentence.
pub fn this_computer() -> &'static str {
    match cfg!(target_os = "macos") {
        true => "this Mac",
        false => "this computer",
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
    /// Whether the one inside this app was ever started. It has no address to keep, because that
    /// can be another one each time.
    #[serde(default)]
    pub own: bool,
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

    /// Opens the one inside this app from now on.
    pub fn choose_own(&mut self) {
        self.current = Some(OWN.into());
        self.own = true;
    }

    pub fn is_own(&self) -> bool {
        self.own && self.current.as_deref() == Some(OWN)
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

/// What to call what this app runs on.
pub const DEVICE: &str = if cfg!(target_os = "ios") {
    "device"
} else {
    "computer"
};

/// Stands for the one inside this app where an address would be.
const OWN: &str = "own";
const FILE: &str = "homes.json";

/// Where this app keeps its settings, by each system's custom.
pub fn folder() -> Option<PathBuf> {
    let at = |name: &str| env::var_os(name).filter(|path| !path.is_empty());
    if cfg!(windows) {
        return Some(PathBuf::from(at("APPDATA")?).join("Paper Aero"));
    }
    let own = PathBuf::from(at("HOME")?);
    if cfg!(target_vendor = "apple") {
        return Some(own.join("Library/Application Support/Paper Aero"));
    }
    let settings = at("XDG_CONFIG_HOME").map_or_else(|| own.join(".config"), PathBuf::from);
    Some(settings.join("paper-aero"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn elsewhere() -> Home {
        Home {
            paths: Paths {
                api: "/api/chat".into(),
                connect: Some("/let-in".into()),
                ..Paths::default()
            },
            ..Home::at("https://home.example")
        }
    }

    #[test]
    fn remembers_which_home_to_open() {
        let folder = env::temp_dir().join(format!("paper-aero-{}", uuid::Uuid::new_v4()));
        assert_eq!(Homes::load(&folder).current(), None);
        let here = Home::at("http://localhost:8787/");
        let mut homes = Homes::default();
        homes.choose(here.clone());
        homes.choose(elsewhere());
        homes.save(&folder).unwrap();
        let mut homes = Homes::load(&folder);
        assert_eq!(homes.current(), Some(&elsewhere()));
        homes.choose(here.clone());
        assert_eq!((homes.current(), homes.all.len()), (Some(&here), 2));
        homes.forget(&here.address);
        assert_eq!((homes.current(), homes.all.len()), (None, 1));
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn the_one_inside_the_app_can_be_the_one_to_open() {
        let mut homes = Homes::default();
        homes.choose(elsewhere());
        homes.choose_own();
        assert!(homes.is_own() && homes.current().is_none());
        homes.choose(elsewhere());
        assert!(homes.own && !homes.is_own());
    }

    #[test]
    fn a_home_goes_by_its_address() {
        assert_eq!(elsewhere().name(), "home.example");
        assert_eq!(Home::at("http://localhost:8787/").name(), "This computer");
        assert_eq!(Home::at("https://studio.local:8788").name(), "studio.local");
        assert!(!is_here("localhost.example"));
    }

    #[test]
    fn a_path_can_not_lead_to_another_address() {
        assert!(elsewhere().paths.stay_home());
        for api in [
            "",
            "api",
            "//other.example",
            "@other.example/",
            ".other.example",
            "/a?b",
        ] {
            let paths = Paths {
                api: api.into(),
                ..Paths::default()
            };
            assert!(!paths.stay_home(), "{api}");
        }
    }
}
