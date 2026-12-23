//! The models you've connected and which one does what, kept as the home last said.
use crate::home::Client;
use futures::channel::oneshot;
use gpui::{Context, Task};
use serde::{Deserialize, Serialize};
use serde_json::json;

const FAILED: &str = "That didn’t work. Check the address and try once more.";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Period {
    Day,
    Week,
    Month,
}

impl Period {
    pub const ALL: [Period; 3] = [Period::Day, Period::Week, Period::Month];

    pub fn name(self) -> &'static str {
        match self {
            Period::Day => "day",
            Period::Week => "week",
            Period::Month => "month",
        }
    }

    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|period| period.name() == name)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    pub name: String,
    pub url: String,
    /// It belongs to the app around Paper Aero, which looks after it.
    pub from_host: bool,
    /// How many answers it can give at once.
    pub slots: u32,
    pub token_limit: Option<u64>,
    pub period: Option<Period>,
    pub used: u64,
    /// The share of the plan that is left, from 0 to 1.
    pub left: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub connection: String,
    pub name: String,
    pub in_use: bool,
    pub rating: u8,
    /// How many tokens it was loaded for, when that is known.
    pub context: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Defaults {
    pub chat: Option<String>,
    pub worker: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Models {
    pub connections: Vec<Connection>,
    pub models: Vec<ModelInfo>,
    pub defaults: Defaults,
    /// Whether this app may add, change and remove connections.
    pub may_connect: bool,
}

impl Models {
    pub fn in_use(&self) -> impl Iterator<Item = &ModelInfo> {
        self.models.iter().filter(|model| model.in_use)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Chat,
    Worker,
}

/// A provider to connect. It holds a key, so it has no `Debug`.
#[derive(Serialize)]
pub struct NewConnection {
    pub name: String,
    pub url: String,
    pub key: String,
    pub model: String,
}

/// What to change about a connection's plan.
pub struct PlanChange {
    /// Name and answers at once, for someone who may change them.
    pub name: Option<String>,
    pub slots: Option<u32>,
    pub token_limit: Option<u64>,
    pub period: Period,
}

/// Which answers to show when several questions are on their way at once.
#[derive(Default)]
struct Asks {
    newest: u64,
    waiting: usize,
    /// An answer was passed over or a change failed, so what is shown may not be all.
    unsure: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Outcome {
    Answered,
    Refused,
    /// Reading failed. Asking for another reading would only fail again.
    Unread,
}

#[derive(Debug, PartialEq)]
struct Verdict {
    show: bool,
    read_again: bool,
}

impl Asks {
    fn start(&mut self) -> u64 {
        self.newest += 1;
        self.waiting += 1;
        self.newest
    }

    fn end(&mut self, number: u64, outcome: Outcome) -> Verdict {
        self.waiting -= 1;
        let show = outcome == Outcome::Answered && number == self.newest;
        self.unsure |= !show && outcome != Outcome::Unread;
        let read_again = self.waiting == 0 && self.unsure;
        if read_again {
            self.unsure = false;
        }
        Verdict { show, read_again }
    }
}

type Asked = Task<Result<(), String>>;

pub struct ModelChoices {
    client: Client,
    /// What to show: the home's last answer, with changes that are on their way already in it.
    pub all: Option<Models>,
    settled: Option<Models>,
    asks: Asks,
    /// Fires when the last small change is through. The next one waits for it, so two quick presses
    /// can't reach the home in the wrong order.
    last_change: Option<oneshot::Receiver<()>>,
}

impl ModelChoices {
    pub fn new(client: Client) -> Self {
        Self {
            client,
            all: None,
            settled: None,
            asks: Asks::default(),
            last_change: None,
        }
    }

    pub fn load(&mut self, cx: &mut Context<Self>) -> Asked {
        self.ask(None, Outcome::Unread, cx, |client| {
            client.ask("GET", "/models", None::<&()>, FAILED)
        })
    }

    pub fn set_default(&mut self, role: Role, model: &str, cx: &mut Context<Self>) -> Asked {
        let id = model.to_string();
        self.guess(cx, |all| match role {
            Role::Chat => all.defaults.chat = Some(id.clone()),
            Role::Worker => all.defaults.worker = Some(id.clone()),
        });
        let body = match role {
            Role::Chat => json!({ "chat": id }),
            Role::Worker => json!({ "worker": id }),
        };
        self.change("PUT", "/defaults".into(), body, cx)
    }

    pub fn rate(&mut self, model: &str, rating: u8, cx: &mut Context<Self>) -> Asked {
        self.guess_model(model, cx, |model| model.rating = rating);
        let body = json!({ "rating": rating });
        self.change("PATCH", format!("/models/{model}"), body, cx)
    }

    pub fn use_model(&mut self, model: &str, in_use: bool, cx: &mut Context<Self>) -> Asked {
        self.guess_model(model, cx, |model| model.in_use = in_use);
        let body = json!({ "inUse": in_use });
        self.change("PATCH", format!("/models/{model}"), body, cx)
    }

    pub fn change_plan(
        &mut self,
        connection: &str,
        plan: PlanChange,
        cx: &mut Context<Self>,
    ) -> Asked {
        let path = format!("/connections/{connection}");
        let turn = self.next_turn();
        self.ask(Some(turn), Outcome::Refused, cx, move |client| {
            if let Some(slots) = plan.slots {
                let body = match plan.name {
                    Some(name) => json!({ "slots": slots, "name": name }),
                    None => json!({ "slots": slots }),
                };
                client.ask::<Models>("PATCH", &path, Some(&body), FAILED)?;
            }
            let body = json!({ "tokenLimit": plan.token_limit, "period": plan.period });
            client.ask("PUT", &format!("{path}/limit"), Some(&body), FAILED)
        })
    }

    pub fn disconnect(&mut self, connection: &str, cx: &mut Context<Self>) -> Asked {
        let path = format!("/connections/{connection}");
        self.change("DELETE", path, json!({}), cx)
    }

    /// Asks a provider for its models again. It can take a while, so nothing waits for it.
    pub fn look(&mut self, connection: &str, cx: &mut Context<Self>) -> Asked {
        let path = format!("/connections/{connection}/look");
        self.ask(None, Outcome::Refused, cx, move |client| {
            client.ask("POST", &path, Some(&json!({})), FAILED)
        })
    }

    pub fn connect(&mut self, new: NewConnection, cx: &mut Context<Self>) -> Asked {
        self.ask(None, Outcome::Refused, cx, move |client| {
            client.ask("POST", "/connections", Some(&new), FAILED)
        })
    }

    fn change(
        &mut self,
        method: &'static str,
        path: String,
        body: serde_json::Value,
        cx: &mut Context<Self>,
    ) -> Asked {
        let turn = self.next_turn();
        self.ask(Some(turn), Outcome::Refused, cx, move |client| {
            client.ask(method, &path, Some(&body), FAILED)
        })
    }

    fn next_turn(&mut self) -> Turn {
        let (done, through) = oneshot::channel();
        Turn {
            before: self.last_change.replace(through),
            _done: done,
        }
    }

    fn guess(&mut self, cx: &mut Context<Self>, change: impl FnOnce(&mut Models)) {
        if let Some(all) = &mut self.all {
            change(all);
            cx.notify();
        }
    }

    fn guess_model(
        &mut self,
        id: &str,
        cx: &mut Context<Self>,
        change: impl FnOnce(&mut ModelInfo),
    ) {
        self.guess(cx, |all| {
            if let Some(model) = all.models.iter_mut().find(|model| model.id == id) {
                change(model)
            }
        });
    }

    /// Runs a request off the window's thread and takes its answer in. Detach what this gives back,
    /// or whatever awaits it: dropped, the answer never arrives.
    fn ask(
        &mut self,
        turn: Option<Turn>,
        when_failed: Outcome,
        cx: &mut Context<Self>,
        request: impl FnOnce(&Client) -> Result<Models, String> + Send + 'static,
    ) -> Asked {
        let number = self.asks.start();
        let client = self.client.clone();
        cx.spawn(async move |choices, cx| {
            let answer = cx
                .background_executor()
                .spawn(async move {
                    let mut turn = turn;
                    if let Some(before) = turn.as_mut().and_then(|turn| turn.before.take()) {
                        // An error means the change before this one is through.
                        let _ = before.await;
                    }
                    request(&client)
                })
                .await;
            let (answer, asked) = match answer {
                Ok(models) => (Ok(models), Ok(())),
                Err(problem) => (Err(when_failed), Err(problem)),
            };
            let _ = choices.update(cx, |choices, cx| choices.take(number, answer, cx));
            asked
        })
    }

    fn take(&mut self, number: u64, answer: Result<Models, Outcome>, cx: &mut Context<Self>) {
        let outcome = answer
            .as_ref()
            .map_or_else(|failed| *failed, |_| Outcome::Answered);
        let verdict = self.asks.end(number, outcome);
        match answer {
            Ok(models) if verdict.show => {
                self.settled = Some(models.clone());
                self.all = Some(models);
            }
            Err(Outcome::Refused) if number == self.asks.newest => {
                self.all = self.settled.clone();
            }
            _ => {}
        }
        if verdict.read_again {
            self.load(cx).detach();
        }
        cx.notify();
    }
}

/// A small change's place in the row. Dropping it lets the next one go.
struct Turn {
    before: Option<oneshot::Receiver<()>>,
    _done: oneshot::Sender<()>,
}

/// Ollama adds `:latest` to every name, which says nothing.
pub fn short_name(model: &str) -> &str {
    model.strip_suffix(":latest").unwrap_or(model)
}

/// How much of a plan is left, or was used, in words.
pub fn plan(connection: &Connection) -> String {
    if connection.left == 0.0 {
        return "Nothing left on this plan for now".into();
    }
    let Some(limit) = connection.token_limit.filter(|limit| *limit > 0) else {
        return match connection.used {
            0 => "No limit set".into(),
            used => format!("{} tokens used this month", short_count(used)),
        };
    };
    let now = match connection.period.unwrap_or(Period::Month) {
        Period::Day => "today".to_string(),
        period => format!("this {}", period.name()),
    };
    format!(
        "{:.0}% left {now}, of {} tokens",
        (connection.left * 100.0).round(),
        short_count(limit)
    )
}

fn short_count(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        let millions = format!("{:.1}", tokens as f64 / 1_000_000.0);
        return format!("{} million", millions.trim_end_matches(".0"));
    }
    if tokens >= 1_000 {
        return format!("{:.0} thousand", (tokens as f64 / 1_000.0).round());
    }
    tokens.to_string()
}

/// About how many words fit in `tokens`, to the nearest 500.
pub fn words_in(tokens: u64) -> String {
    let words = ((tokens as f64 * 0.75 / 500.0).round() * 500.0) as u64;
    match (words / 1_000, words % 1_000) {
        (0, rest) => rest.to_string(),
        (thousands, rest) => format!("{thousands},{rest:03}"),
    }
}

/// Two plans at the same provider need telling apart.
pub fn free_name(provider: &str, taken: &[Connection]) -> String {
    let is_taken = |name: &str| taken.iter().any(|connection| connection.name == name);
    if !is_taken(provider) {
        return provider.into();
    }
    (2..10)
        .map(|number| format!("{provider} {number}"))
        .find(|name| !is_taken(name))
        .unwrap_or_else(|| provider.into())
}

/// A limit typed in millions of tokens. Nothing, or zero, is no limit.
pub fn limit_from_millions(typed: &str) -> Result<Option<u64>, ()> {
    let typed = typed.trim();
    if typed.is_empty() {
        return Ok(None);
    }
    let millions: f64 = typed.parse().map_err(|_| ())?;
    let tokens = (millions * 1_000_000.0).round();
    /// The largest whole number the home, which is JavaScript, counts exactly.
    const MOST: f64 = 9_007_199_254_740_991.0;
    if !(0.0..=MOST).contains(&tokens) {
        return Err(());
    }
    Ok(Some(tokens as u64).filter(|tokens| *tokens > 0))
}

pub fn in_millions(tokens: Option<u64>) -> String {
    tokens.map_or_else(String::new, |tokens| {
        (tokens as f64 / 1_000_000.0).to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection(name: &str) -> Connection {
        Connection {
            id: name.to_lowercase(),
            name: name.into(),
            url: "http://localhost:11434/v1".into(),
            from_host: false,
            slots: 1,
            token_limit: None,
            period: None,
            used: 0,
            left: 1.0,
        }
    }

    #[test]
    fn reads_what_the_home_says() {
        let all: Models = serde_json::from_str(
            r#"{"connections":[{"id":"c","name":"Ollama","url":"","hasKey":false,"slots":6,"fromHost":true,"tokenLimit":2000000,"period":"week","emptyUntil":0,"used":5,"left":0.5}],
            "models":[{"id":"m","connection":"c","name":"muse:latest","inUse":true,"rating":3,"context":null}],
            "defaults":{"chat":"m","worker":null},"mayConnect":false}"#,
        )
        .unwrap();
        assert_eq!(all.connections[0].period, Some(Period::Week));
        assert_eq!(all.in_use().count(), 1);
        assert!(!all.may_connect && all.defaults.worker.is_none());
    }

    #[test]
    fn a_plan_in_words_as_on_the_web() {
        let plain = connection("Ollama");
        assert_eq!(plan(&plain), "No limit set");
        let used = Connection {
            used: 12_600,
            ..plain.clone()
        };
        assert_eq!(plan(&used), "13 thousand tokens used this month");
        let limited = Connection {
            token_limit: Some(2_500_000),
            period: Some(Period::Day),
            left: 0.426,
            ..plain.clone()
        };
        assert_eq!(plan(&limited), "43% left today, of 2.5 million tokens");
        let weekly = Connection {
            token_limit: Some(2_000_000),
            period: Some(Period::Week),
            ..plain.clone()
        };
        assert_eq!(plan(&weekly), "100% left this week, of 2 million tokens");
        let empty = Connection { left: 0.0, ..plain };
        assert_eq!(plan(&empty), "Nothing left on this plan for now");
    }

    #[test]
    fn names_and_numbers() {
        assert_eq!(short_name("muse:latest"), "muse");
        assert_eq!(short_name("muse:27b"), "muse:27b");
        assert_eq!(words_in(8_192), "6,000");
        assert_eq!(words_in(700), "500");
        let taken = [connection("OpenAI"), connection("OpenAI 2")];
        assert_eq!(free_name("OpenAI", &taken), "OpenAI 3");
        assert_eq!(free_name("Google", &taken), "Google");
    }

    #[test]
    fn limits_are_typed_in_millions() {
        assert_eq!(limit_from_millions(""), Ok(None));
        assert_eq!(limit_from_millions("0"), Ok(None));
        assert_eq!(limit_from_millions(" 1.5 "), Ok(Some(1_500_000)));
        assert_eq!(limit_from_millions("-1"), Err(()));
        assert_eq!(limit_from_millions("lots"), Err(()));
        assert_eq!(limit_from_millions("NaN"), Err(()));
        assert_eq!(limit_from_millions("inf"), Err(()));
        assert_eq!(in_millions(Some(1_500_000)), "1.5");
        assert_eq!(in_millions(None), "");
    }

    #[test]
    fn an_older_answer_never_replaces_a_newer_one() {
        let mut asks = Asks::default();
        let (look, rate) = (asks.start(), asks.start());
        let shown = asks.end(rate, Outcome::Answered);
        assert_eq!((shown.show, shown.read_again), (true, false));
        let late = asks.end(look, Outcome::Answered);
        assert_eq!((late.show, late.read_again), (false, true));
        let again = asks.start();
        let settled = asks.end(again, Outcome::Answered);
        assert_eq!((settled.show, settled.read_again), (true, false));
    }

    #[test]
    fn a_refused_change_is_read_again_once() {
        let mut asks = Asks::default();
        let rate = asks.start();
        assert!(asks.end(rate, Outcome::Refused).read_again);
        let load = asks.start();
        assert!(!asks.end(load, Outcome::Unread).read_again);
    }
}
