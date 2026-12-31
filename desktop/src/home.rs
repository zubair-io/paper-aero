//! The home Paper Aero talks to: the core's HTTP API, the same one the web app uses.
use crate::access::{self, Access, Trouble, Wait};
use crate::homes::{DEVICE, Home};
use crate::sign_in;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, TryRecvError};
use std::thread;
use std::time::Duration;
use ureq::http::Request;

/// The main conversation. Any other place is a worker's id.
pub const MAIN: &str = "main";

/// A photo larger than this isn't shown.
const MOST_PICTURE: u64 = 60 * 1024 * 1024;

const RETRY: [Duration; 5] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(30),
];

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub ord: i64,
    pub rev: i64,
    pub at: i64,
    pub place: String,
    pub author: Author,
    pub text: String,
    pub state: MessageState,
    pub reply_to: Option<String>,
    pub subject: Option<String>,
    pub error: Option<String>,
    pub worker: Option<String>,
    /// Said only when it isn't something to read.
    #[serde(default)]
    pub tells: Option<Tells>,
    /// What you said to the question in it.
    #[serde(default)]
    pub settled: Option<String>,
    /// Where the news in it came from, such as "Mail".
    #[serde(default)]
    pub because: Option<String>,
    #[serde(default)]
    pub files: Vec<FileInfo>,
    /// Photos under an answer.
    #[serde(default)]
    pub pictures: Vec<Picture>,
    #[serde(default)]
    pub cards: Vec<Card>,
}

/// Something live that goes with an answer. This app draws none, so it shows the words.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Card {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub words: String,
}

/// A worker's message that isn't something to read: a question to you, or only how its work is
/// going.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Tells {
    Asks,
    Done,
    Failed,
    #[serde(other)]
    Going,
}

/// Something that waits for you to look at it, somewhere else.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Review {
    pub name: String,
    pub link: String,
}

/// A photo that Chat shows. The home gets it from whoever has it, by its `id`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Picture {
    pub id: String,
    /// By the clock there: 2026-10-08T15:02, or 2026-10-08 when only the day is known.
    pub taken: Option<String>,
    pub place: Option<String>,
    /// What's in it, for someone who can't see it.
    pub about: Option<String>,
    pub width: Option<f32>,
    pub height: Option<f32>,
    pub opens: Option<Opens>,
}

/// Where the app around Paper Aero shows a photo: a path at the home's address, and its name.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Opens {
    pub to: String,
    pub name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PictureSize {
    Small,
    Large,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Author {
    Me,
    Chat,
    Main,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MessageState {
    Sending,
    Answering,
    Answered,
    Writing,
    Done,
    Stopped,
    Failed,
    Replaced,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct FileInfo {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Worker {
    pub id: String,
    pub rev: i64,
    pub title: String,
    /// Everything it was asked, in the words it was handed over with.
    #[serde(default)]
    pub task: String,
    /// The message of yours it started from.
    pub question: String,
    pub state: WorkerState,
    pub doing: String,
    pub asks: Option<String>,
    /// Short answers to what it asks, to pick from. Often none.
    #[serde(default)]
    pub replies: Vec<String>,
    /// Something it may only do when you say so.
    #[serde(default)]
    pub approval: Option<Approval>,
    /// What it made, until you say that you reviewed it.
    #[serde(default)]
    pub review: Option<Review>,
    #[serde(default)]
    pub summary: Option<String>,
    pub error: Option<String>,
    #[serde(default)]
    pub model_name: Option<String>,
    /// Why that model, as a sentence.
    #[serde(default)]
    pub why: String,
    /// When it started, in milliseconds since 1970.
    #[serde(default)]
    pub at: i64,
    #[serde(default)]
    pub ended: Option<i64>,
    /// What the work rests on, said when it ends.
    #[serde(default)]
    pub basis: String,
    #[serde(default)]
    pub parts: Vec<Part>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Approval {
    pub id: String,
    pub question: String,
    /// What is worth knowing before a yes.
    #[serde(default)]
    pub mind: Vec<String>,
    pub yes: String,
    pub no: String,
    /// The home wants its owner to show their passkey for a yes, which only works in a browser.
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkerState {
    Queued,
    Working,
    NeedsYou,
    Done,
    Failed,
    Stopped,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Part {
    #[serde(default)]
    pub title: String,
    pub text: String,
    #[serde(default)]
    pub state: PartState,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PartState {
    Waiting,
    Writing,
    #[default]
    Done,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Opened {
    pub rev: i64,
    pub messages: Vec<Message>,
    /// There are earlier messages than these.
    #[serde(default)]
    pub more: bool,
    pub workers: Vec<Worker>,
    pub draft: Draft,
}

/// What is in the box, kept on the home so another device can carry on with it.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Draft {
    pub place: String,
    pub text: String,
    #[serde(default)]
    pub files: Vec<FileInfo>,
    pub rev: i64,
}

/// News from the home as it happens. Kinds this app doesn't know are `Other`.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Update {
    Message {
        message: Box<Message>,
    },
    Words {
        id: String,
        /// Where the words go, in UTF-16 code units, as JavaScript counts them.
        from: usize,
        text: String,
    },
    Worker {
        worker: Box<Worker>,
    },
    Part {
        worker: String,
        position: usize,
        from: usize,
        text: String,
    },
    Draft {
        draft: Draft,
        /// The window that wrote it, so a window doesn't take back its own words.
        device: String,
    },
    /// The notes changed: read them again.
    Notes,
    /// A computer, a project or data came, went or changed: read them again.
    Connected,
    Now {
        rev: i64,
    },
    #[serde(other)]
    Other,
}

/// What the connection thread hands the window.
#[derive(Debug)]
pub enum Event {
    Opened(Opened),
    Update(Update),
    /// The stream dropped; the thread is trying again.
    Lost,
    /// The home doesn't let this computer in, or no longer.
    NeedsSignIn,
    Failed(String),
}

/// Tells the connection thread to start the stream again from an earlier point, when words arrive
/// for text this app doesn't have.
pub struct Resync(pub i64);

/// Requests to the home. Each blocks, so run them off the window's thread.
#[derive(Clone)]
pub struct Client {
    access: Arc<Access>,
}

impl Client {
    pub fn new(access: Arc<Access>) -> Self {
        Self { access }
    }

    pub fn home(&self) -> &Home {
        &self.access.home
    }

    /// Reads something. `path` starts after `/api`; `what` starts the sentence if it fails.
    pub fn read<T: DeserializeOwned>(&self, path: &str, what: &str) -> Result<T, String> {
        self.get(path).map_err(|trouble| refusal(trouble, what))
    }

    fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, Trouble> {
        let mut answer = self
            .access
            .send(Request::builder(), path, (), Wait::AMinute)?;
        access::read(&mut answer)
    }

    fn send(&self, method: &str, path: &str, body: &impl Serialize) -> Result<Answer, Trouble> {
        let body =
            serde_json::to_string(body).map_err(|error| Trouble::Unreachable(error.to_string()))?;
        let request = Request::builder()
            .method(method)
            .header("content-type", "application/json");
        self.access.send(request, path, &body, Wait::AMinute)
    }

    /// Asks the home for something. A refusal comes back in the home's own words.
    /// `otherwise` is what to say when it gave none.
    pub fn ask<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: Option<&impl Serialize>,
        otherwise: &str,
    ) -> Result<T, String> {
        let answer = match body {
            Some(body) => self.send(method, path, body),
            None => {
                let request = Request::builder().method(method);
                self.access.send(request, path, (), Wait::AMinute)
            }
        };
        answer
            .and_then(|mut answer| access::read(&mut answer))
            .map_err(|trouble| match trouble {
                Trouble::Refused(_, Some(words)) => words,
                Trouble::SignedOut => SIGNED_OUT.into(),
                _ => otherwise.into(),
            })
    }

    /// Says something in `place`: the main conversation or a worker's id.
    pub fn say(&self, said: &Said) -> Result<(), String> {
        self.send("POST", "/messages", said)
            .map(drop)
            .map_err(|trouble| refusal(trouble, "The message wasn't sent"))
    }

    pub fn save_draft(&self, draft: &DraftSave) -> Result<(), String> {
        self.send("PUT", "/draft", draft)
            .map(drop)
            .map_err(|trouble| refusal(trouble, "The draft wasn't saved"))
    }

    pub fn upload(
        &self,
        id: &str,
        name: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<FileInfo, String> {
        let path = format!("/files/{id}?name={}", encoded(name));
        let request = Request::builder()
            .method("PUT")
            .header("content-type", mime);
        self.access
            .send(request, &path, bytes, Wait::AMinute)
            .and_then(|mut answer| access::read(&mut answer))
            .map_err(|trouble| refusal(trouble, &format!("{name} wasn't added")))
    }

    /// A photo that Chat shows, and what kind of file it is.
    pub fn picture(&self, id: &str, size: PictureSize) -> Result<(String, Vec<u8>), String> {
        let size = match size {
            PictureSize::Small => "small",
            PictureSize::Large => "large",
        };
        let path = format!("/pictures/{id}?size={size}");
        self.access
            .send(Request::builder(), &path, (), Wait::AMinute)
            .and_then(|mut answer| {
                let kind = answer.headers().get("content-type");
                let kind = kind.and_then(|kind| kind.to_str().ok()).unwrap_or_default();
                let kind = kind.to_string();
                let bytes = answer
                    .body_mut()
                    .with_config()
                    .limit(MOST_PICTURE)
                    .read_to_vec();
                Ok((
                    kind,
                    bytes.map_err(|error| Trouble::Unreachable(error.to_string()))?,
                ))
            })
            .map_err(|trouble| match trouble {
                Trouble::Refused(404, _) => "That photo is gone.".into(),
                _ => "That photo didn’t load.".into(),
            })
    }

    /// Exactly what would happen on a yes: a git diff, or plain words.
    pub fn approval_detail(&self, worker: &str, approval: &str) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Detail {
            detail: String,
        }
        self.read::<Detail>(
            &format!("/workers/{worker}/approvals/{approval}"),
            "The details didn't load",
        )
        .map(|detail| detail.detail)
    }

    /// The page in the browser where the person says yes with their passkey.
    pub fn work_page(&self, worker: &str) -> Result<String, String> {
        sign_in::work_page(&self.access.home, worker)
    }

    pub fn decide(&self, worker: &str, approval: &str, yes: bool) -> Result<(), String> {
        let path = format!("/workers/{worker}/approvals/{approval}");
        self.send("POST", &path, &serde_json::json!({ "yes": yes }))
            .map(drop)
            .map_err(|trouble| refusal(trouble, "That didn't get through"))
    }
}

type Answer = ureq::http::Response<ureq::Body>;

const SIGNED_OUT: &str = if cfg!(target_os = "ios") {
    "This device is signed out."
} else {
    "This computer is signed out."
};

/// Messages from before the ones this app has.
#[derive(Debug, Deserialize)]
pub struct Earlier {
    pub messages: Vec<Message>,
    pub more: bool,
}

/// Something you can do to a message of yours or to a worker.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Act {
    Stop,
    Again,
}

impl Act {
    fn path(self) -> &'static str {
        match self {
            Act::Stop => "stop",
            Act::Again => "again",
        }
    }
}

impl Client {
    pub fn change_message(&self, message: &str, act: Act) -> Result<(), String> {
        let path = format!("/messages/{message}/{}", act.path());
        self.act(&path, "That one can't be tried again.")
    }

    pub fn change_worker(&self, worker: &str, act: Act) -> Result<(), String> {
        let path = format!("/workers/{worker}/{}", act.path());
        self.act(&path, "That worker can't do that right now.")
    }

    /// You looked at what it made, so it no longer waits for you.
    pub fn reviewed(&self, worker: &str) -> Result<(), String> {
        let path = format!("/workers/{worker}/reviewed");
        self.act(&path, "That one no longer waits for you.")
    }

    /// `not_now` is what to say when the home answers that it's too late or too early for this.
    fn act(&self, path: &str, not_now: &str) -> Result<(), String> {
        self.send("POST", path, &serde_json::json!({ "tz": time_zone() }))
            .map(drop)
            .map_err(|trouble| match trouble {
                Trouble::Refused(409, _) => not_now.to_string(),
                trouble => refusal(trouble, "That didn't get through"),
            })
    }
}

/// Words as they go in an address.
pub fn encoded(words: &str) -> String {
    words
        .bytes()
        .map(|byte| match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' => char::from(byte).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

pub fn time_zone() -> String {
    iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into())
}

fn refusal(trouble: Trouble, what: &str) -> String {
    match trouble {
        Trouble::SignedOut => format!("{what}: this {DEVICE} is signed out."),
        Trouble::Refused(409, _) => {
            "That question has changed or was answered already.".to_string()
        }
        Trouble::Refused(413, _) => format!("{what}: it is over 25 MB."),
        Trouble::Refused(415, _) => format!("{what}: the home can't read that kind of file."),
        Trouble::Refused(code, _) => format!("{what} (the home answered {code})."),
        Trouble::Unreachable(_) => format!("{what}: the home can't be reached."),
    }
}

#[derive(Debug, Serialize)]
pub struct Said {
    pub id: String,
    pub place: String,
    pub text: String,
    pub files: Vec<String>,
    pub tz: String,
}

#[derive(Debug, Serialize)]
pub struct DraftSave {
    pub text: String,
    pub files: Vec<String>,
    pub place: String,
    pub from: String,
}

/// Opens the conversation and follows it until `events` is dropped.
pub fn follow(
    access: Arc<Access>,
    events: futures::channel::mpsc::UnboundedSender<Event>,
    resync: Receiver<Resync>,
) {
    thread::Builder::new()
        .name("home".into())
        .spawn(move || Connection::new(access, events, resync).run())
        .expect("the home connection thread starts");
}

struct Connection {
    client: Client,
    events: futures::channel::mpsc::UnboundedSender<Event>,
    resync: Receiver<Resync>,
    rev: Option<i64>,
    failures: usize,
}

enum Ended {
    Again,
    Stop,
}

impl Connection {
    fn new(
        access: Arc<Access>,
        events: futures::channel::mpsc::UnboundedSender<Event>,
        resync: Receiver<Resync>,
    ) -> Self {
        Self {
            client: Client::new(access),
            events,
            resync,
            rev: None,
            failures: 0,
        }
    }

    fn run(mut self) {
        loop {
            let ended = match self.rev {
                None => self.open(),
                Some(rev) => self.listen(rev),
            };
            if matches!(ended, Ended::Stop) || self.events.is_closed() {
                return;
            }
            thread::sleep(RETRY[self.failures.min(RETRY.len() - 1)]);
            self.failures += 1;
        }
    }

    fn send(&self, event: Event) -> Ended {
        if self.events.unbounded_send(event).is_ok() {
            Ended::Again
        } else {
            Ended::Stop
        }
    }

    fn open(&mut self) -> Ended {
        let opened = self.client.get::<Opened>("/open");
        match opened {
            Ok(opened) => {
                self.rev = Some(opened.rev);
                self.failures = 0;
                self.send(Event::Opened(opened))
            }
            Err(Trouble::SignedOut) => {
                self.send(Event::NeedsSignIn);
                Ended::Stop
            }
            Err(Trouble::Refused(status, words)) => {
                let words = words.unwrap_or_else(|| format!("it answered {status}"));
                self.send(Event::Failed(words))
            }
            Err(Trouble::Unreachable(error)) => self.send(Event::Failed(error)),
        }
    }

    fn listen(&mut self, after: i64) -> Ended {
        let path = format!("/updates?after={after}");
        let updates = Request::builder();
        let response = match (self.client.access).send(updates, &path, (), Wait::WhileItTalks) {
            Ok(response) => response,
            Err(Trouble::SignedOut) => {
                self.send(Event::NeedsSignIn);
                return Ended::Stop;
            }
            Err(_) => return self.send(Event::Lost),
        };
        let lines = BufReader::new(response.into_body().into_reader()).lines();
        for line in lines {
            let Ok(line) = line else { break };
            if self.client.access.is_turned_away() {
                self.send(Event::NeedsSignIn);
                return Ended::Stop;
            }
            match self.resync.try_recv() {
                Ok(Resync(rev)) => {
                    self.rev = Some(rev.min(self.rev.unwrap_or(rev)));
                    return Ended::Again;
                }
                Err(TryRecvError::Disconnected) => return Ended::Stop,
                Err(TryRecvError::Empty) => {}
            }
            let Some(data) = line.strip_prefix("data: ") else {
                continue;
            };
            let Ok(update) = serde_json::from_str::<Update>(data) else {
                continue;
            };
            self.rev = Some(self.rev.unwrap_or(0).max(rev_of(&update)));
            if let Update::Now { .. } = update {
                self.failures = 0;
            }
            if let Ended::Stop = self.send(Event::Update(update)) {
                return Ended::Stop;
            }
        }
        self.send(Event::Lost)
    }
}

fn rev_of(update: &Update) -> i64 {
    match update {
        Update::Message { message } => message.rev,
        Update::Worker { worker } => worker.rev,
        Update::Draft { draft, .. } => draft.rev,
        Update::Now { rev } => *rev,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::Key;
    use crate::homes::Home;

    /// A home that gives one answer, and the request it got.
    fn home_answering(status: &str, body: &str) -> (Client, thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let answer = format!(
            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        let heard = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_millis(300)))
                .unwrap();
            let mut heard = Vec::new();
            let _ = stream.read_to_end(&mut heard);
            stream.write_all(answer.as_bytes()).unwrap();
            String::from_utf8(heard).unwrap()
        });
        let home = Home::at(&address);
        let access = Access::new(home, Key::None, |_| {});
        (Client::new(Arc::new(access)), heard)
    }

    #[test]
    fn a_refusal_is_in_the_homes_own_words() {
        let (client, _) = home_answering("409 Conflict", r#"{"error":"That model is gone."}"#);
        let refused = client.ask::<i64>("PUT", "/defaults", Some(&1), "That didn’t work.");
        assert_eq!(refused, Err("That model is gone.".into()));
        let (client, _) = home_answering("502 Bad Gateway", "<html>");
        let refused = client.ask::<i64>("GET", "/models", None::<&()>, "That didn’t work.");
        assert_eq!(refused, Err("That didn’t work.".into()));
    }

    #[test]
    fn a_file_keeps_its_name() {
        let (client, heard) = home_answering("200 OK", r#"{"id":"f","name":"a b&c.txt"}"#);
        let added = client
            .upload("f", "a b&c.txt", "text/plain", b"words")
            .unwrap();
        assert_eq!(added.name, "a b&c.txt");
        let heard = heard.join().unwrap();
        assert!(heard.starts_with("PUT /api/files/f?name=a%20b%26c%2Etxt HTTP/1.1"));
        assert!(heard.contains("content-type: text/plain") && heard.ends_with("words"));
    }

    #[test]
    fn asking_sends_the_body_and_reads_the_answer() {
        let (client, heard) = home_answering("200 OK", "7");
        let answer = client.ask::<i64>("PATCH", "/models/a", Some(&[1, 2]), "No.");
        assert_eq!(answer, Ok(7));
        let heard = heard.join().unwrap();
        assert!(heard.starts_with("PATCH /api/models/a HTTP/1.1"));
        assert!(heard.contains("origin: http://127.0.0.1") && heard.ends_with("[1,2]"));
    }

    #[test]
    fn reads_the_updates_the_core_sends() {
        let words: Update =
            serde_json::from_str(r#"{"type":"words","id":"a","from":3,"text":"lo"}"#).unwrap();
        assert!(matches!(words, Update::Words { from: 3, .. }));
        let draft: Update = serde_json::from_str(
            r#"{"type":"draft","draft":{"place":"main","text":"hi","files":[],"rev":3},"device":"w1"}"#,
        )
        .unwrap();
        assert!(
            matches!(draft, Update::Draft { draft, device } if draft.text == "hi" && device == "w1")
        );
        let card: Update = serde_json::from_str(
            r#"{"type":"message","message":{"id":"a","ord":1,"rev":2,"at":0,"place":"main","author":"chat","text":"Here.","state":"done","replyTo":null,"subject":null,"error":null,"worker":"w","files":[],"cards":[{"kind":"chart","id":"c1","title":"Rain","words":"Twelve bars."}],"inFront":null}}"#,
        )
        .unwrap();
        assert!(
            matches!(card, Update::Message { message } if message.cards[0].title == "Rain" && message.cards[0].words == "Twelve bars.")
        );
        let notes: Update = serde_json::from_str(r#"{"type":"notes"}"#).unwrap();
        assert!(matches!(notes, Update::Notes));
        let worker: Update = serde_json::from_str(
            r#"{"type":"worker","worker":{"id":"w","number":1,"rev":4,"title":"Window","task":"","question":"q","state":"needs_you","doing":"","asks":"Tonight?","replies":["Yes","Not tonight"],"summary":null,"error":null,"difficulty":2,"model":null,"modelName":null,"why":"","at":0,"ended":null,"basis":"","parts":[{"title":"A","text":"x","state":"done"}]}}"#,
        )
        .unwrap();
        assert!(
            matches!(worker, Update::Worker { worker } if worker.state == WorkerState::NeedsYou && worker.parts.len() == 1 && worker.replies == ["Yes", "Not tonight"] && worker.parts[0].title == "A")
        );
    }
}
