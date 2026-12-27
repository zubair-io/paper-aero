//! How this computer gets let into a home.
//!
//! A home says at a fixed place what is where. It has a page that lets an app in and then comes back
//! to this computer with a code, or someone pastes a link that holds one. CONNECTING.md has the
//! whole of it.
use crate::access::{self, Given, Key, Trouble, Wait, ask, read};
use crate::home::encoded;
use crate::homes::{DEVICE, Home, Paths, is_here};
use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::time::{Duration, Instant};
use ureq::http::{Request, Uri};

/// How a link that lets something in begins, and a home's answer to an app that the system opens by its links.
pub const LINK: &str = "paperaero://pair?";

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
    /// It wants a link first.
    Locked(Home),
    /// It has a page that lets this computer in.
    Asks(Home),
}

pub fn place(typed: &str) -> Result<Place, String> {
    let typed = typed.trim();
    let Some(query) = typed.strip_prefix(LINK) else {
        return address(typed).map(Place::Address);
    };
    let part = |name: &str| part_of(query, name);
    let (Some(home), Some(code)) = (part("home"), part("code")) else {
        return Err("Part of that link is missing. Copy it once more.".into());
    };
    let mut home = Home::at(&address(&home)?);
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

fn part_of(query: &str, name: &str) -> Option<String> {
    query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == name)
        .and_then(|(_, value)| decoded(value))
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

fn get(agent: &ureq::Agent, url: String) -> Result<ureq::http::Response<ureq::Body>, Trouble> {
    let request = Request::get(url)
        .body(())
        .map_err(|error| Trouble::Unreachable(error.to_string()))?;
    ask(agent, request, Wait::AMinute)
}

/// What a home says about itself, or `None` when it says nothing.
fn about(agent: &ureq::Agent, home: &Home) -> Result<Option<Paths>, String> {
    #[derive(Deserialize)]
    struct About {
        version: u32,
        #[serde(flatten)]
        rest: serde_json::Value,
    }
    let about: About = match get(agent, home.url("/.well-known/paper-aero.json")) {
        Err(Trouble::Unreachable(error)) => {
            return Err(format!("{} can’t be reached. ({error})", home.name()));
        }
        Err(_) => return Ok(None),
        // A server that has no such file may answer with a page.
        Ok(mut answer) => match answer.body_mut().read_json() {
            Ok(about) => about,
            Err(_) => return Ok(None),
        },
    };
    if about.version != 1 {
        return Err(format!(
            "{} needs a newer Paper Aero than this one.",
            home.name()
        ));
    }
    serde_json::from_value::<Paths>(about.rest)
        .ok()
        .filter(Paths::stay_home)
        .map(Some)
        .ok_or_else(|| format!("{} doesn’t say where its Paper Aero is.", home.name()))
}

/// Finds out what is at an address.
pub fn look(address: &str) -> Result<Found, String> {
    let agent = access::agent(None);
    let mut home = Home::at(address);
    let Some(paths) = about(&agent, &home)? else {
        return look_without_word(&agent, home);
    };
    home.paths = paths;
    match get(&agent, home.url(&format!("{}/open", home.paths.api))) {
        Ok(_) => Ok(Found::Open(home)),
        Err(Trouble::SignedOut) if home.paths.connect.is_some() => Ok(Found::Asks(home)),
        Err(Trouble::SignedOut) => Ok(Found::Locked(home)),
        Err(Trouble::Unreachable(error)) => {
            Err(format!("{} can’t be reached. ({error})", home.name()))
        }
        Err(Trouble::Refused(..)) => Err(format!(
            "The Paper Aero at {} isn’t working right now.",
            home.name()
        )),
    }
}

/// Where the web app shows a piece of work, for what only its page can do. Asked anew, because it may have moved.
pub fn work_page(home: &Home, worker: &str) -> Result<String, String> {
    if home.print.is_some() {
        // A browser wouldn't open its pages, because it doesn't know the certificate.
        return Err(
            "Say yes to this on the computer Paper Aero runs on, with your passkey.".into(),
        );
    }
    let paths = about(&access::agent(None), home)?.unwrap_or_default();
    Ok(home.url(&format!(
        "{}/work/{worker}",
        paths.page.trim_end_matches('/')
    )))
}

/// A Paper Aero from before homes said what is where.
fn look_without_word(agent: &ureq::Agent, home: Home) -> Result<Found, String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Me {
        signed_in: bool,
    }
    let me = get(agent, home.url("/api/me")).and_then(|mut answer| read::<Me>(&mut answer));
    match me {
        Ok(Me { signed_in: true }) => Ok(Found::Open(home)),
        Ok(Me { signed_in: false }) => Ok(Found::Locked(home)),
        Err(_) => Err(format!("There’s no Paper Aero at {}.", home.name())),
    }
}

/// A link that lets something else on this computer in, with the proof its code needs.
pub fn link(home: &Home, code: &str, proof: &str) -> String {
    let (at, code) = (encoded(&home.address), encoded(code));
    let print = (home.print.as_deref()).map_or_else(String::new, |print| format!("&print={print}"));
    format!("{LINK}home={at}&code={code}&proof={proof}{print}")
}

pub fn this_device() -> String {
    format!("Paper Aero on {}", access::computer())
}

/// Trades a link's code for a key, and learns where the home has things.
pub fn pair(mut home: Home, code: &str) -> Result<(Home, Key), String> {
    let agent = access::agent(home.print.as_deref());
    if let Some(paths) = about(&agent, &home)? {
        home.paths = paths;
    }
    if home.print.is_some() {
        // A browser wouldn't open its pages, because it doesn't know the certificate.
        home.paths.connect = None;
    }
    let key = trade(&agent, &home, code, None)?;
    Ok((home, key))
}

fn trade(agent: &ureq::Agent, home: &Home, code: &str, proof: Option<&str>) -> Result<Key, String> {
    let mut body = serde_json::json!({ "code": code, "name": this_device(), "token": true });
    if let Some(proof) = proof {
        body["proof"] = proof.into();
    }
    let request = Request::post(home.url(&home.paths.pair))
        .header("origin", &home.address)
        .header("content-type", "application/json")
        .body(body.to_string())
        .map_err(|error| error.to_string())?;
    ask(agent, request, Wait::AMinute)
        .and_then(|mut answer| read::<Given>(&mut answer))
        .map(Given::key)
        .map_err(|trouble| match trouble {
            Trouble::Refused(_, Some(words)) => words,
            Trouble::Unreachable(error) => {
                format!("{} can’t be reached. ({error})", home.name())
            }
            _ if proof.is_some() => "The sign-in didn’t work. Start again.".into(),
            _ => "That link doesn’t work any more. Make a new one.".into(),
        })
}

/// A sign-in that waits for a yes on the home's page, in the browser.
pub struct Approval<T> {
    home: Home,
    /// What the code that comes back is for: it is given that and the proof that goes with it.
    then: Then<T>,
    /// The page to say yes on.
    pub page: String,
    state: String,
    proof: String,
    back: Back,
    until: Instant,
}

/// How the browser gets back here.
enum Back {
    /// It visits this computer, where the app listens.
    Visit(TcpListener),
    /// It opens a link. iOS stops an app that is out of sight, so nothing would be listening.
    Link,
}

impl Back {
    fn new() -> io::Result<Self> {
        if cfg!(target_os = "ios") {
            return Ok(Self::Link);
        }
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        Ok(Self::Visit(listener))
    }

    fn address(&self) -> io::Result<String> {
        match self {
            Self::Visit(listener) => Ok(format!("http://{}/pair", listener.local_addr()?)),
            Self::Link => Ok(LINK.trim_end_matches('?').into()),
        }
    }
}

type Then<T> = Box<dyn Fn(&Home, &str, &str) -> Result<T, String> + Send + Sync>;

/// How an approval stands.
#[derive(Debug, PartialEq)]
pub enum Standing<T> {
    Waiting,
    Approved(T),
    Over(String),
}

const LONGEST: Duration = Duration::from_secs(15 * 60);

impl Approval<Key> {
    /// Lets this app in.
    pub fn start(home: &Home) -> io::Result<Self> {
        Self::start_for(
            home,
            &this_device(),
            "",
            Back::new()?,
            |home, code, proof| trade(&access::agent(None), home, code, Some(proof)),
        )
    }
}

impl<T> Approval<T> {
    /// Gets a key that only lends the computer called `name`. The yes to that computer comes with it.
    pub fn to_lend(
        home: &Home,
        name: &str,
        then: impl Fn(&Home, &str, &str) -> Result<T, String> + Send + Sync + 'static,
    ) -> io::Result<Self> {
        Self::start_for(home, name, "&for=projects", Back::new()?, then)
    }

    fn start_for(
        home: &Home,
        name: &str,
        purpose: &str,
        back: Back,
        then: impl Fn(&Home, &str, &str) -> Result<T, String> + Send + Sync + 'static,
    ) -> io::Result<Self> {
        let connect = home
            .paths
            .connect
            .as_deref()
            .ok_or(io::ErrorKind::NotFound)?;
        let secret = || {
            format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            )
        };
        let (state, proof) = (secret(), secret());
        let challenge = BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(&proof));
        let page = format!(
            "{}?name={}&state={state}&challenge={challenge}&back={}{purpose}",
            home.url(connect),
            encoded(name),
            encoded(&back.address()?)
        );
        Ok(Self {
            home: home.clone(),
            then: Box::new(then),
            page,
            state,
            proof,
            back,
            until: Instant::now() + LONGEST,
        })
    }

    pub fn place(&self) -> &str {
        self.home.host()
    }

    pub fn home(&self) -> &Home {
        &self.home
    }

    /// Whether a link is the answer to this one.
    pub fn expects(&self, link: &str) -> bool {
        (link.strip_prefix(LINK)).is_some_and(|query| self.is_mine(query))
    }

    /// What the answer in a link comes to.
    pub fn read(&self, link: &str) -> Result<T, String> {
        self.trade(link.strip_prefix(LINK).unwrap_or_default())
    }

    fn is_mine(&self, query: &str) -> bool {
        part_of(query, "state").as_ref() == Some(&self.state)
    }

    fn trade(&self, query: &str) -> Result<T, String> {
        match part_of(query, "code") {
            Some(code) => (self.then)(&self.home, &code, &self.proof),
            None => Err(format!("This {DEVICE} wasn’t let in.")),
        }
    }

    /// Hears whether the browser came back. It may open connections it then says nothing on.
    pub fn check(&self) -> Standing<T> {
        if let Back::Visit(listener) = &self.back {
            while let Ok((stream, _)) = listener.accept() {
                match self.hear(stream) {
                    Ok(Standing::Waiting) | Err(_) => {}
                    Ok(over) => return over,
                }
            }
        }
        match Instant::now() < self.until {
            true => Standing::Waiting,
            false => Standing::Over("That took too long. Start again when you’re ready.".into()),
        }
    }

    fn hear(&self, mut stream: TcpStream) -> io::Result<Standing<T>> {
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(Duration::from_secs(1)))?;
        stream.set_write_timeout(Some(Duration::from_secs(1)))?;
        let mut head = BufReader::new(stream.try_clone()?.take(16 * 1024)).lines();
        let first = head.next().ok_or(io::ErrorKind::UnexpectedEof)??;
        // Closing with words left unread would cut the answer off.
        for line in head {
            if line?.is_empty() {
                break;
            }
        }
        let query = first
            .strip_prefix("GET /pair?")
            .and_then(|rest| rest.split(' ').next())
            .filter(|query| self.is_mine(query));
        let Some(query) = query else {
            say(&mut stream, "404 Not Found", "There’s nothing here.")?;
            return Ok(Standing::Waiting);
        };
        let got = self.trade(query);
        // The sign-in stands even if the browser has gone.
        let _ = match &got {
            Ok(_) => say(&mut stream, "200 OK", "That worked. Go back to Paper Aero."),
            Err(_) => say(
                &mut stream,
                "200 OK",
                "That didn’t work. Go back to Paper Aero.",
            ),
        };
        Ok(got.map_or_else(Standing::Over, Standing::Approved))
    }
}

/// Answers the browser with a page of one sentence.
fn say(stream: &mut TcpStream, status: &str, words: &str) -> io::Result<()> {
    let page = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"color-scheme\" \
         content=\"dark light\"><title>Paper Aero</title><body style=\"font:17px/1.5 system-ui;\
         margin:4rem auto;max-width:32rem;padding:0 1.5rem\"><p>{words}</p></body></html>"
    );
    write!(
        stream,
        "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\n\
         cache-control: no-store\r\nreferrer-policy: no-referrer\r\nconnection: close\r\n\r\n{page}",
        page.len()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::tests::{answer, hear};
    use std::sync::{Arc, Mutex};
    use std::thread;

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

    /// A home in small, with its pages in unusual places. Its code only works with the proof that
    /// goes with `challenge`.
    fn home(about: &'static str, challenge: Arc<Mutex<String>>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let heard = hear(&mut stream);
                let says = if heard.starts_with("GET /.well-known/paper-aero.json ") {
                    answer("200 OK", about)
                } else if heard.starts_with("POST /let-in/pair ") {
                    let body: serde_json::Value =
                        serde_json::from_str(heard.split("\r\n\r\n").last().unwrap()).unwrap();
                    let proof = Sha256::digest(body["proof"].as_str().unwrap_or_default());
                    let fits = BASE64_URL_SAFE_NO_PAD.encode(proof) == *challenge.lock().unwrap();
                    match fits && body["code"] == "a b" && body["token"] == true {
                        true => answer("200 OK", r#"{"token":"pass","refresh":"next"}"#),
                        false => answer("400 Bad Request", r#"{"error":"No."}"#),
                    }
                } else {
                    answer("401 Unauthorized", "{}")
                };
                stream.write_all(says.as_bytes()).unwrap();
            }
        });
        address
    }

    const ABOUT: &str = r#"{"version":1,"page":"/talk","api":"/talk/api","pair":"/let-in/pair",
        "connect":"/let-in","leave":"/let-in/leave"}"#;

    #[test]
    fn the_browser_comes_back_with_a_code_that_only_this_app_can_use() {
        let challenge = Arc::new(Mutex::new(String::new()));
        let address = home(ABOUT, challenge.clone());
        let Ok(Found::Asks(home)) = look(&address) else {
            panic!("it has a page that lets apps in");
        };
        assert_eq!(home.paths.api, "/talk/api");
        let approval = Approval::start(&home).unwrap();
        let (page, query) = approval.page.split_once('?').unwrap();
        assert_eq!(page, format!("{address}/let-in"));
        let part = |name: &str| part_of(query, name).unwrap();
        *challenge.lock().unwrap() = part("challenge");
        let visit = |query: String| {
            let back = part("back");
            let there = back
                .strip_prefix("http://")
                .unwrap()
                .strip_suffix("/pair")
                .unwrap();
            let mut stream = TcpStream::connect(there).unwrap();
            write!(stream, "GET /pair?{query} HTTP/1.1\r\nhost: x\r\n\r\n").unwrap();
            let page = thread::spawn(move || {
                let mut page = String::new();
                stream.read_to_string(&mut page).unwrap();
                page
            });
            // The visit may not have arrived yet at the first look.
            let standing = loop {
                let standing = approval.check();
                if standing != Standing::Waiting || page.is_finished() {
                    break standing;
                }
                thread::sleep(Duration::from_millis(5));
            };
            (standing, page.join().unwrap())
        };
        assert_eq!(approval.check(), Standing::Waiting);
        let (standing, _) = visit("code=a%20b&state=other".into());
        assert_eq!(standing, Standing::Waiting);
        let (standing, page) = visit(format!("code=a%20b&state={}", part("state")));
        assert_eq!(standing, Standing::Approved(Key::Renewing("next".into())));
        assert!(page.contains("That worked."));
        let (standing, _) = visit(format!("error=denied&state={}", part("state")));
        assert_eq!(
            standing,
            Standing::Over("This computer wasn’t let in.".into())
        );
    }

    #[test]
    fn a_link_brings_the_answer_where_nothing_can_listen() {
        let mut home = Home::at("https://home.example");
        home.paths.connect = Some("/let-in".into());
        let approval = Approval::start_for(&home, "iPhone", "", Back::Link, |home, code, proof| {
            Ok((home.clone(), code.to_string(), proof.to_string()))
        })
        .unwrap();
        let query = approval.page.split_once('?').unwrap().1;
        assert_eq!(part_of(query, "back").as_deref(), Some("paperaero://pair"));
        assert_eq!(approval.check(), Standing::Waiting);
        let state = part_of(query, "state").unwrap();
        // Whatever address the link names, the code only goes to the home that was asked.
        let link = format!("{LINK}home=https://other.example&code=a%20b&state={state}");
        assert!(approval.expects(&link));
        assert!(!approval.expects(&format!(
            "{LINK}home=https://home.example&code=a&state=other"
        )));
        let (at, code, proof) = approval.read(&link).unwrap();
        assert_eq!((at, code), (home, "a b".into()));
        let challenge = BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(proof));
        assert_eq!(part_of(query, "challenge"), Some(challenge));
        assert!(
            approval
                .read(&format!("{LINK}error=denied&state={state}"))
                .is_err()
        );
    }

    #[test]
    fn a_page_hears_when_a_key_is_only_for_lending() {
        let mut home = Home::at("https://home.example");
        home.paths.connect = Some("/let-in".into());
        let lends = Approval::to_lend(&home, "Study", |_, _, _| Ok(())).unwrap();
        let query = lends.page.split_once('?').unwrap().1;
        assert_eq!(part_of(query, "for").as_deref(), Some("projects"));
        assert_eq!(part_of(query, "name").as_deref(), Some("Study"));
        let app = Approval::start(&home).unwrap();
        assert_eq!(part_of(app.page.split_once('?').unwrap().1, "for"), None);
    }

    #[test]
    fn a_link_with_a_proof_reads_back() {
        let home = Home::at("https://home.example:8788");
        let link = link(&home, "a b", "c1");
        assert_eq!(
            link,
            "paperaero://pair?home=https%3A%2F%2Fhome%2Eexample%3A8788&code=a%20b&proof=c1"
        );
        assert!(matches!(place(&link), Ok(Place::Link { code, .. }) if code == "a b"));
    }

    #[test]
    fn what_a_home_says_can_not_send_the_app_elsewhere() {
        let elsewhere = r#"{"version":1,"api":"/api","pair":"//other.example/pair"}"#;
        assert!(look(&home(elsewhere, Arc::default())).is_err());
        let newer = look(&home(r#"{"version":2}"#, Arc::default()));
        assert!(newer.unwrap_err().contains("newer"));
        assert!(look(&home("<html>", Arc::default())).is_err());
    }
}
