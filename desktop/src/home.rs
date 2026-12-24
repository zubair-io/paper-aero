//! The home Paper Aero talks to: the core's HTTP API, the same one the web app uses.
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::sync::mpsc::{Receiver, TryRecvError};
use std::thread;
use std::time::Duration;

/// The main conversation. Any other place is a worker's id.
pub const MAIN: &str = "main";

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
    #[serde(default)]
    pub files: Vec<FileInfo>,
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
        message: Message,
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
    /// The home wants a passkey, which only the web app can give today.
    NeedsSignIn,
    Failed(String),
}

/// Tells the connection thread to start the stream again from an earlier point, when words arrive
/// for text this app doesn't have.
pub struct Resync(pub i64);

/// Requests that change something on the home. Each blocks, so run them off the window's thread.
#[derive(Clone)]
pub struct Client {
    api: String,
    origin: String,
    agent: ureq::Agent,
}

impl Client {
    pub fn new(address: &str) -> Self {
        let origin = address.trim_end_matches('/').to_string();
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(60)))
            .build()
            .new_agent();
        Self {
            api: format!("{origin}/api"),
            origin,
            agent,
        }
    }

    /// Reads something. `path` starts after `/api`; `what` starts the sentence if it fails.
    pub fn read<T: DeserializeOwned>(&self, path: &str, what: &str) -> Result<T, String> {
        self.agent
            .get(format!("{}{path}", self.api))
            .call()
            .map_err(|error| refusal(error, what))?
            .body_mut()
            .read_json::<T>()
            .map_err(|error| format!("{what}: {error}"))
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
        #[derive(Deserialize)]
        struct Refusal {
            error: String,
        }
        let failed = || otherwise.to_string();
        let request = ureq::http::Request::builder()
            .method(method)
            .uri(format!("{}{path}", self.api))
            .header("origin", &self.origin);
        let answer = match body {
            None => request.body(()).map(|request| {
                let request = self.agent.configure_request(request);
                self.agent.run(request.http_status_as_error(false).build())
            }),
            Some(body) => request
                .header("content-type", "application/json")
                .body(serde_json::to_string(body).map_err(|_| failed())?)
                .map(|request| {
                    let request = self.agent.configure_request(request);
                    self.agent.run(request.http_status_as_error(false).build())
                }),
        };
        let mut answer = answer.map_err(|_| failed())?.map_err(|_| failed())?;
        if !answer.status().is_success() {
            let refusal = answer.body_mut().read_json::<Refusal>();
            return Err(refusal.map_or_else(|_| failed(), |refusal| refusal.error));
        }
        answer.body_mut().read_json::<T>().map_err(|_| failed())
    }

    /// Says something in `place`: the main conversation or a worker's id.
    pub fn say(&self, said: &Said) -> Result<(), String> {
        self.agent
            .post(format!("{}/messages", self.api))
            .header("origin", &self.origin)
            .send_json(said)
            .map(drop)
            .map_err(|error| refusal(error, "The message wasn't sent"))
    }

    pub fn save_draft(&self, draft: &DraftSave) -> Result<(), String> {
        self.agent
            .put(format!("{}/draft", self.api))
            .header("origin", &self.origin)
            .send_json(draft)
            .map(drop)
            .map_err(|error| refusal(error, "The draft wasn't saved"))
    }

    pub fn upload(
        &self,
        id: &str,
        name: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<FileInfo, String> {
        self.agent
            .put(format!("{}/files/{id}", self.api))
            .query("name", name)
            .header("origin", &self.origin)
            .header("content-type", mime)
            .send(bytes)
            .map_err(|error| refusal(error, &format!("{name} wasn't added")))?
            .body_mut()
            .read_json::<FileInfo>()
            .map_err(|error| error.to_string())
    }
}

impl Client {
    /// Exactly what would happen on a yes: a git diff, or plain words.
    pub fn approval_detail(&self, worker: &str, approval: &str) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Detail {
            detail: String,
        }
        self.agent
            .get(format!(
                "{}/workers/{worker}/approvals/{approval}",
                self.api
            ))
            .call()
            .map_err(|error| refusal(error, "The details didn't load"))?
            .body_mut()
            .read_json::<Detail>()
            .map(|detail| detail.detail)
            .map_err(|error| error.to_string())
    }

    pub fn decide(&self, worker: &str, approval: &str, yes: bool) -> Result<(), String> {
        self.agent
            .post(format!(
                "{}/workers/{worker}/approvals/{approval}",
                self.api
            ))
            .header("origin", &self.origin)
            .send_json(serde_json::json!({ "yes": yes }))
            .map(drop)
            .map_err(|error| refusal(error, "That didn't get through"))
    }
}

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

    /// `not_now` is what to say when the home answers that it's too late or too early for this.
    fn act(&self, path: &str, not_now: &str) -> Result<(), String> {
        self.agent
            .post(format!("{}{path}", self.api))
            .header("origin", &self.origin)
            .send_json(serde_json::json!({ "tz": time_zone() }))
            .map(drop)
            .map_err(|error| match error {
                ureq::Error::StatusCode(409) => not_now.to_string(),
                error => refusal(error, "That didn't get through"),
            })
    }
}

pub fn time_zone() -> String {
    iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into())
}

fn refusal(error: ureq::Error, what: &str) -> String {
    match error {
        ureq::Error::StatusCode(409) => {
            "That question has changed or was answered already.".to_string()
        }
        ureq::Error::StatusCode(413) => format!("{what}: it is over 25 MB."),
        ureq::Error::StatusCode(415) => format!("{what}: the home can't read that kind of file."),
        ureq::Error::StatusCode(code) => format!("{what} (the home answered {code})."),
        _ => format!("{what}: the home can't be reached."),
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Me {
    signed_in: bool,
}

/// Opens the conversation and follows it until `events` is dropped.
pub fn follow(
    address: String,
    events: futures::channel::mpsc::UnboundedSender<Event>,
    resync: Receiver<Resync>,
) {
    thread::Builder::new()
        .name("home".into())
        .spawn(move || Connection::new(address, events, resync).run())
        .expect("the home connection thread starts");
}

struct Connection {
    api: String,
    agent: ureq::Agent,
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
        address: String,
        events: futures::channel::mpsc::UnboundedSender<Event>,
        resync: Receiver<Resync>,
    ) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(10)))
            .build()
            .new_agent();
        Self {
            api: format!("{}/api", address.trim_end_matches('/')),
            agent,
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
        match self.signed_in() {
            Ok(true) => {}
            Ok(false) => {
                self.send(Event::NeedsSignIn);
                return Ended::Stop;
            }
            Err(error) => return self.send(Event::Failed(error)),
        }
        let opened = self
            .agent
            .get(format!("{}/open", self.api))
            .call()
            .map_err(|error| error.to_string())
            .and_then(|mut response| {
                response
                    .body_mut()
                    .read_json::<Opened>()
                    .map_err(|error| error.to_string())
            });
        match opened {
            Ok(opened) => {
                self.rev = Some(opened.rev);
                self.failures = 0;
                self.send(Event::Opened(opened))
            }
            Err(error) => self.send(Event::Failed(error)),
        }
    }

    fn signed_in(&self) -> Result<bool, String> {
        let mut response = self
            .agent
            .get(format!("{}/me", self.api))
            .call()
            .map_err(|error| error.to_string())?;
        let me: Me = response
            .body_mut()
            .read_json()
            .map_err(|error| error.to_string())?;
        Ok(me.signed_in)
    }

    fn listen(&mut self, after: i64) -> Ended {
        let response = self
            .agent
            .get(format!("{}/updates?after={after}", self.api))
            .config()
            .timeout_global(None)
            .build()
            .call();
        let response = match response {
            Ok(response) => response,
            Err(ureq::Error::StatusCode(401)) => {
                self.send(Event::NeedsSignIn);
                return Ended::Stop;
            }
            Err(_) => return self.send(Event::Lost),
        };
        let lines = BufReader::new(response.into_body().into_reader()).lines();
        for line in lines {
            let Ok(line) = line else { break };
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
        (Client::new(&address), heard)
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
