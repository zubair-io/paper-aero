//! How this computer gets let into a home.
//!
//! A standalone home gives a link on a device that is signed in; the link holds a code that works
//! once. A server that hosts Paper Aero shows a page in the browser, where you pick the number
//! this app shows.
use crate::access::{self, Key, Trouble, Wait, ask, read};
use crate::homes::{Home, Kind, is_here};
use serde::Deserialize;
use ureq::http::{Request, Uri};

const LINK: &str = "paperaero://pair?";

/// What someone typed or pasted to say where their Paper Aero is.
#[derive(Debug, PartialEq)]
pub enum Place {
    Address(String),
    Link { home: Home, code: String },
}

/// What answers at an address.
#[derive(Debug, PartialEq)]
pub enum Found {
    Open(Home),
    /// A standalone home that wants a link first.
    Locked(Home),
    /// A server that hosts Paper Aero and wants a yes in the browser.
    Asks(Home),
}

pub fn place(typed: &str) -> Result<Place, String> {
    let typed = typed.trim();
    let Some(query) = typed.strip_prefix(LINK) else {
        return address(typed).map(Place::Address);
    };
    let part = |name: &str| {
        query
            .split('&')
            .filter_map(|pair| pair.split_once('='))
            .find(|(key, _)| *key == name)
            .and_then(|(_, value)| decoded(value))
    };
    let (Some(home), Some(code)) = (part("home"), part("code")) else {
        return Err("Part of that link is missing. Copy it once more.".into());
    };
    let mut home = Home::standalone(&address(&home)?);
    home.print = part("print");
    Ok(Place::Link { home, code })
}

/// Scheme, host and port. Without a scheme it is https, except on this computer.
fn address(typed: &str) -> Result<String, String> {
    let odd = || "That isn’t an address I can open.".to_string();
    let whole = match typed.contains("://") {
        true => typed.to_string(),
        false if is_here(typed) => format!("http://{typed}"),
        false => format!("https://{typed}"),
    };
    let uri: Uri = whole.parse().map_err(|_| odd())?;
    let host = uri.authority().ok_or_else(odd)?.as_str().to_lowercase();
    if host.contains('@') {
        return Err(odd());
    }
    match uri.scheme_str() {
        Some("https") => Ok(format!("https://{host}")),
        Some("http") if is_here(&host) => Ok(format!("http://{host}")),
        Some("http") => {
            Err("That address isn’t encrypted. It needs to start with https://.".into())
        }
        _ => Err(odd()),
    }
}

fn decoded(value: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(value.len());
    let mut rest = value.as_bytes();
    while let [first, after @ ..] = rest {
        rest = after;
        if *first != b'%' {
            bytes.push(*first);
            continue;
        }
        let hex = std::str::from_utf8(rest.get(..2)?).ok()?;
        bytes.push(u8::from_str_radix(hex, 16).ok()?);
        rest = &rest[2..];
    }
    String::from_utf8(bytes).ok()
}

/// Finds out what is at an address.
pub fn look(address: &str) -> Result<Found, String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Me {
        signed_in: bool,
    }
    let agent = access::agent(None);
    let get = |path: &str| {
        let request = Request::get(format!("{address}{path}"))
            .body(())
            .map_err(|error| Trouble::Unreachable(error.to_string()))?;
        ask(&agent, request, Wait::AMinute)
    };
    let host = address.split("://").last().unwrap_or(address);
    match get("/api/me") {
        Err(Trouble::Unreachable(error)) => {
            return Err(format!("{host} can’t be reached. ({error})"));
        }
        Ok(mut answer) => {
            if let Ok(Me { signed_in }) = read(&mut answer) {
                let home = Home::standalone(address);
                return Ok(match signed_in {
                    true => Found::Open(home),
                    false => Found::Locked(home),
                });
            }
        }
        Err(_) => {}
    }
    match get("/api/paper-aero/open") {
        Err(Trouble::SignedOut) => Ok(Found::Asks(Home {
            kind: Kind::Hosted,
            address: address.into(),
            print: None,
        })),
        _ => Err(format!("There’s no Paper Aero at {host}.")),
    }
}

fn this_device() -> String {
    format!("Paper Aero on {}", access::computer())
}

/// Trades a link's code for a key.
pub fn pair(home: &Home, code: &str) -> Result<Key, String> {
    #[derive(Deserialize)]
    struct Given {
        token: String,
    }
    let body = serde_json::json!({ "code": code, "name": this_device(), "token": true });
    post(&access::agent(home.print.as_deref()), home, "/pair", &body)
        .and_then(|mut answer| read::<Given>(&mut answer))
        .map(|given| Key::Lasting(given.token))
        .map_err(|trouble| match trouble {
            Trouble::Refused(_, Some(words)) => words,
            Trouble::Unreachable(error) => {
                format!("{} can’t be reached. ({error})", home.name())
            }
            _ => "That link doesn’t work any more. Make a new one.".into(),
        })
}

fn post(
    agent: &ureq::Agent,
    home: &Home,
    path: &str,
    body: &serde_json::Value,
) -> Result<ureq::http::Response<ureq::Body>, Trouble> {
    let request = Request::post(format!("{}/api{path}", home.address))
        .header("origin", &home.address)
        .header("content-type", "application/json")
        .body(body.to_string())
        .map_err(|error| Trouble::Unreachable(error.to_string()))?;
    ask(agent, request, Wait::AMinute)
}

/// A sign-in that waits for a yes in the browser.
#[derive(Clone)]
pub struct Approval {
    home: Home,
    agent: ureq::Agent,
    request: String,
    secret: String,
    /// The number to pick there, so a yes can't be for someone else's sign-in.
    pub number: String,
    /// The page to say yes on.
    pub page: String,
}

/// How an approval stands.
#[derive(Debug, PartialEq)]
pub enum Standing {
    Waiting,
    Approved(Key),
    Over(&'static str),
}

const TOO_LATE: &str = "That took too long. Start again when you’re ready.";

impl Approval {
    pub fn start(home: &Home) -> Result<Self, String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Started {
            request_id: String,
            poll_secret: String,
            match_code: serde_json::Value,
        }
        let agent = access::agent(None);
        let failed = |trouble| match trouble {
            Trouble::Unreachable(error) => {
                format!("{} can’t be reached. ({error})", home.name())
            }
            Trouble::Refused(429, _) => {
                "That was a few tries in a row. Wait a minute, then start again.".into()
            }
            _ => format!("{} can’t sign you in right now.", home.name()),
        };
        let started: Started = post(&agent, home, "/auth/qr/start", &serde_json::json!({}))
            .and_then(|mut answer| read(&mut answer))
            .map_err(failed)?;
        let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
        if !started.request_id.chars().all(plain) {
            return Err(failed(Trouble::SignedOut));
        }
        Ok(Self {
            page: format!("{}/approve-login#r={}", home.address, started.request_id),
            number: match started.match_code {
                serde_json::Value::String(number) => number,
                number => number.to_string(),
            },
            request: started.request_id,
            secret: started.poll_secret,
            home: home.clone(),
            agent,
        })
    }

    /// Asks once how it stands. A home that can't be reached for a moment is still waiting.
    pub fn check(&self) -> Standing {
        #[derive(Deserialize)]
        struct Answer {
            status: String,
        }
        let body = serde_json::json!({ "requestId": self.request, "pollSecret": self.secret });
        let mut answer = match post(&self.agent, &self.home, "/auth/qr/poll", &body) {
            Ok(answer) => answer,
            Err(Trouble::Refused(404 | 410, _)) => return Standing::Over(TOO_LATE),
            Err(_) => return Standing::Waiting,
        };
        let key = answer
            .headers()
            .get_all("set-cookie")
            .iter()
            .filter_map(|cookie| cookie.to_str().ok())
            .find_map(key_in);
        let status = read::<Answer>(&mut answer).map(|answer| answer.status);
        match status.as_deref() {
            Ok("approved") => key.map_or(
                Standing::Over("The sign-in came back without a key. Start again."),
                |key| Standing::Approved(Key::Renewing(key)),
            ),
            Ok("denied") => Standing::Over("The sign-in was turned down in the browser."),
            Ok("expired") => Standing::Over(TOO_LATE),
            _ => Standing::Waiting,
        }
    }
}

/// The key is in the cookie for refreshing. Each server puts its own name in front of `_refresh`.
fn key_in(cookie: &str) -> Option<String> {
    let (name, key) = cookie.split(';').next()?.trim().split_once('=')?;
    (name.ends_with("_refresh") && !key.is_empty()).then(|| key.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_needs_no_scheme_but_must_be_encrypted() {
        let at = |typed: &str| match place(typed) {
            Ok(Place::Address(address)) => address,
            other => format!("{other:?}"),
        };
        assert_eq!(at(" Home.example/chat "), "https://home.example");
        assert_eq!(at("localhost:8787"), "http://localhost:8787");
        assert_eq!(
            at("https://studio.local:8788/"),
            "https://studio.local:8788"
        );
        for odd in [
            "http://home.example",
            "ftp://home.example",
            "https://me@home.example",
            "two words",
        ] {
            assert!(place(odd).is_err(), "{odd}");
        }
    }

    #[test]
    fn a_link_says_where_and_which_certificate() {
        let link = "paperaero://pair?home=https%3A%2F%2Fstudio.local%3A8788&code=a-b_c&print=0A1b";
        let Ok(Place::Link { home, code }) = place(link) else {
            panic!("that is a link");
        };
        assert_eq!(home.address, "https://studio.local:8788");
        assert_eq!(
            (home.print.as_deref(), code.as_str()),
            (Some("0A1b"), "a-b_c")
        );
        assert!(place("paperaero://pair?code=a").is_err());
        assert!(place("paperaero://pair?home=http://studio.local&code=a").is_err());
        assert!(place("paperaero://pair?home=%E9&code=a%2").is_err());
    }

    #[test]
    fn the_key_is_in_its_cookie() {
        let cookie = "home_refresh=abc.def; Path=/api/auth; HttpOnly; Secure";
        assert_eq!(key_in(cookie).as_deref(), Some("abc.def"));
        assert_eq!(key_in("home_refresh=; Max-Age=0"), None);
        assert_eq!(key_in("other=1"), None);
    }
}
