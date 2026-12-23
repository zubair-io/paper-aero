//! The home Paper Aero talks to: the core's HTTP API, the same one the web app uses.
use serde::Deserialize;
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
    pub question: String,
    pub state: WorkerState,
    pub doing: String,
    pub error: Option<String>,
    #[serde(default)]
    pub parts: Vec<Part>,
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

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Part {
    pub text: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Opened {
    pub rev: i64,
    pub messages: Vec<Message>,
    pub workers: Vec<Worker>,
}

/// News from the home as it happens. Kinds this app doesn't show yet (drafts, notes) are `Other`.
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
        worker: Worker,
    },
    Part {
        worker: String,
        position: usize,
        from: usize,
        text: String,
    },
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
        Update::Now { rev } => *rev,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_updates_the_core_sends() {
        let words: Update =
            serde_json::from_str(r#"{"type":"words","id":"a","from":3,"text":"lo"}"#).unwrap();
        assert!(matches!(words, Update::Words { from: 3, .. }));
        let draft: Update =
            serde_json::from_str(r#"{"type":"draft","draft":{},"device":""}"#).unwrap();
        assert!(matches!(draft, Update::Other));
        let worker: Update = serde_json::from_str(
            r#"{"type":"worker","worker":{"id":"w","number":1,"rev":4,"title":"Window","task":"","question":"q","state":"needs_you","doing":"","asks":null,"summary":null,"error":null,"difficulty":2,"model":null,"modelName":null,"why":"","at":0,"ended":null,"basis":"","parts":[{"title":"A","text":"x","state":"done"}]}}"#,
        )
        .unwrap();
        assert!(
            matches!(worker, Update::Worker { worker } if worker.state == WorkerState::NeedsYou && worker.parts.len() == 1)
        );
    }
}
