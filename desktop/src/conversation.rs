//! The main conversation as this app holds it, kept in step with the home's updates.
use crate::home::{
    Author, Client, Draft, Earlier, MAIN, Message, MessageState, Opened, Picture, Tells, Update,
    Worker, WorkerState,
};
use crate::turns::Turn;
use crate::when::describe_time;
use gpui::{Context, Task};
use std::collections::{HashMap, HashSet};

/// The conversation and its workers' own, whose place is the worker's id.
#[derive(Default)]
pub struct Conversation {
    messages: Vec<Message>,
    workers: Vec<Worker>,
    drafts: HashMap<String, Draft>,
    /// Places whose latest messages are here. Others may have a few that came as news.
    opened: HashSet<String>,
    /// Places with earlier messages than the ones here.
    more: HashSet<String>,
}

/// News for the pages on top of the conversation. Any other change is a plain `notify`.
pub enum News {
    NotesChanged,
    ConnectionsChanged,
    /// The home has another draft for `place`, written by the window named `from`.
    Draft {
        place: String,
        from: String,
    },
}

impl gpui::EventEmitter<News> for Conversation {}

/// What taking an update did.
#[derive(Debug, PartialEq, Eq)]
pub enum Taken {
    Changed,
    Unchanged,
    /// Words arrived for text this app doesn't have: follow again from before that message.
    Behind(i64),
}

/// Something you were asked or told, or a thing to read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Says,
    Asks,
    Informs,
}

/// Drawn above a line where another subject begins, where something came by itself, or when time
/// has passed.
#[derive(Clone, Debug, PartialEq)]
pub struct Rule {
    pub name: Option<String>,
    pub time: String,
}

/// What waits for you because of a line.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Waits {
    Answer,
    Yes,
    Review,
}

/// One row of the conversation as it is shown. Same rules as the web app's `toLines`.
#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub message: Message,
    pub rule: Option<Rule>,
    pub kind: Kind,
    /// Whether Paper Aero's name goes above it. Not on a second thing said in a row.
    pub named: bool,
    /// Work this answer started, or this message is about. Each piece shows once.
    pub work: Vec<Worker>,
    pub waits: Option<Waits>,
    /// Room above it.
    pub above: f32,
}

const QUIET_MS: i64 = 2 * 3_600_000;

/// Something live is there to look at, whatever the words with it are.
fn kind_of(message: &Message) -> Kind {
    match message.tells {
        _ if !message.cards.is_empty() => Kind::Says,
        None => Kind::Says,
        Some(Tells::Asks) => Kind::Asks,
        Some(_) => Kind::Informs,
    }
}

impl Conversation {
    pub fn open(&mut self, opened: Opened) {
        self.messages.clear();
        self.workers.clear();
        self.opened.clear();
        self.more.clear();
        self.fill(MAIN, opened);
    }

    fn fill(&mut self, place: &str, opened: Opened) {
        self.add(opened.messages);
        for worker in opened.workers {
            match self.workers.iter_mut().find(|w| w.id == worker.id) {
                // The same revision here can already hold words that came after this answer left.
                Some(known) if known.rev < worker.rev => *known = worker,
                Some(_) => {}
                None => self.workers.push(worker),
            }
        }
        self.set_more(place, opened.more);
        self.keep_draft(Draft {
            place: place.into(),
            ..opened.draft
        });
        self.opened.insert(place.into());
    }

    fn set_more(&mut self, place: &str, more: bool) {
        if more {
            self.more.insert(place.into());
        } else {
            self.more.remove(place);
        }
    }

    pub fn has_opened(&self, place: &str) -> bool {
        self.opened.contains(place)
    }

    pub fn has_more(&self, place: &str) -> bool {
        self.more.contains(place)
    }

    pub fn worker(&self, id: &str) -> Option<&Worker> {
        self.workers.iter().find(|w| w.id == id)
    }

    /// The photos under one message.
    pub fn pictures(&self, message: &str) -> Vec<Picture> {
        let found = self.messages.iter().find(|m| m.id == message);
        found.map(|m| m.pictures.clone()).unwrap_or_default()
    }

    /// A worker's result, when it has photos under it.
    pub fn result_with_pictures(&self, worker: &str) -> Option<&Message> {
        self.messages
            .iter()
            .rfind(|m| m.worker.as_deref() == Some(worker))
            .filter(|m| !m.pictures.is_empty())
    }

    pub fn draft(&self, place: &str) -> Option<&Draft> {
        self.drafts.get(place)
    }

    pub fn keep_draft(&mut self, draft: Draft) {
        self.drafts.insert(draft.place.clone(), draft);
    }

    fn first_ord(&self, place: &str) -> Option<i64> {
        self.messages
            .iter()
            .find(|m| m.place == place)
            .map(|m| m.ord)
    }

    /// Brings in a worker's own conversation, all of it: it starts right under what the worker
    /// wrote, so there is no edge to load earlier messages at.
    pub fn visit(
        &mut self,
        place: String,
        client: Client,
        cx: &mut Context<Self>,
    ) -> Task<Result<(), String>> {
        if self.has_opened(&place) {
            return Task::ready(Ok(()));
        }
        cx.spawn(async move |conversation, cx| {
            let (from, asked) = (client.clone(), place.clone());
            let opened = cx
                .background_executor()
                .spawn(async move {
                    from.read::<Opened>(&format!("/open?place={asked}"), "That work didn't load")
                })
                .await?;
            let rest = conversation
                .update(cx, |conversation, cx| {
                    conversation.fill(&place, opened);
                    cx.emit(News::Draft {
                        place: place.clone(),
                        from: String::new(),
                    });
                    cx.notify();
                    conversation.load_back_to(&place, 0, client, cx)
                })
                .map_err(|error| error.to_string())?;
            rest.await
        })
    }

    pub fn load_earlier(
        &mut self,
        place: &str,
        client: Client,
        cx: &mut Context<Self>,
    ) -> Task<Result<(), String>> {
        self.load(place, None, client, cx)
    }

    /// Everything from `ord` on, and some from before it.
    pub fn load_back_to(
        &mut self,
        place: &str,
        ord: i64,
        client: Client,
        cx: &mut Context<Self>,
    ) -> Task<Result<(), String>> {
        if self.first_ord(place).is_none_or(|first| first <= ord) {
            return Task::ready(Ok(()));
        }
        self.load(place, Some(ord), client, cx)
    }

    fn load(
        &mut self,
        place: &str,
        from: Option<i64>,
        client: Client,
        cx: &mut Context<Self>,
    ) -> Task<Result<(), String>> {
        let Some(before) = self.first_ord(place).filter(|_| self.has_more(place)) else {
            return Task::ready(Ok(()));
        };
        let from = from.map_or(String::new(), |from| format!("&from={from}"));
        let path = format!("/messages?place={place}&before={before}{from}");
        let place = place.to_string();
        cx.spawn(async move |conversation, cx| {
            let earlier =
                cx.background_executor()
                    .spawn(async move {
                        client.read::<Earlier>(&path, "The earlier messages didn't load")
                    })
                    .await?;
            conversation
                .update(cx, |conversation, cx| {
                    conversation.add(earlier.messages);
                    conversation.set_more(&place, earlier.more);
                    cx.notify();
                })
                .map_err(|error| error.to_string())
        })
    }

    /// Messages read from the home, which can be older than what came as news in the meantime.
    fn add(&mut self, messages: Vec<Message>) {
        let news = messages
            .into_iter()
            .filter(|m| {
                self.messages
                    .iter()
                    .all(|known| known.id != m.id || known.rev < m.rev)
            })
            .collect();
        self.put(news);
    }

    pub fn take(&mut self, update: Update) -> Taken {
        match update {
            Update::Message { message } => {
                self.put(vec![*message]);
                Taken::Changed
            }
            Update::Words { id, from, text } => {
                let Some(message) = self.messages.iter_mut().find(|m| m.id == id) else {
                    return Taken::Unchanged;
                };
                if utf16_len(&message.text) != from {
                    return Taken::Behind(message.rev - 1);
                }
                message.text.push_str(&text);
                Taken::Changed
            }
            Update::Worker { worker } => {
                match self.workers.iter_mut().find(|w| w.id == worker.id) {
                    Some(known) => *known = *worker,
                    None => self.workers.push(*worker),
                }
                Taken::Changed
            }
            Update::Part {
                worker,
                position,
                from,
                text,
            } => {
                let part = self
                    .workers
                    .iter_mut()
                    .find(|w| w.id == worker)
                    .and_then(|w| w.parts.get_mut(position));
                match part {
                    Some(part) if utf16_len(&part.text) >= from => {
                        let kept = utf16_prefix(&part.text, from).len();
                        part.text.truncate(kept);
                        part.text.push_str(&text);
                        Taken::Changed
                    }
                    _ => Taken::Unchanged,
                }
            }
            Update::Draft { draft, .. } => {
                self.keep_draft(draft);
                Taken::Unchanged
            }
            Update::Notes | Update::Connected | Update::Now { .. } | Update::Other => {
                Taken::Unchanged
            }
        }
    }

    fn put(&mut self, messages: Vec<Message>) {
        for message in messages {
            match self.messages.iter_mut().find(|m| m.id == message.id) {
                Some(known) if known.rev <= message.rev => *known = message,
                Some(_) => {}
                None => self.messages.push(message),
            }
        }
        self.messages.sort_by_key(|m| m.ord);
    }

    pub fn lines(&self) -> Vec<Line> {
        let shown = self.shown(MAIN);
        let by_id: HashMap<&str, &Message> = shown.iter().map(|m| (m.id.as_str(), *m)).collect();
        let spoke: HashMap<&str, &str> = shown
            .iter()
            .filter_map(|m| m.worker.as_deref().map(|w| (w, m.id.as_str())))
            .collect();
        // Work whose result is in the conversation. Until then it's under the answer that started it.
        let ended: HashSet<&str> = shown
            .iter()
            .filter(|m| kind_of(m) == Kind::Says)
            .filter_map(|m| m.worker.as_deref())
            .collect();
        // The last answer to "where are we?" lists every piece of work still going.
        let told = shown
            .iter()
            .rfind(|m| {
                m.author == Author::Chat
                    && m.worker.is_none()
                    && m.state != MessageState::Writing
                    && m.reply_to
                        .as_deref()
                        .and_then(|question| by_id.get(question))
                        .is_some_and(|question| asks_how_its_going(&question.text))
            })
            .copied();
        let listed: HashSet<&str> = self
            .workers
            .iter()
            .filter(|w| {
                told.is_some_and(|told| {
                    is_live(w)
                        && spoke
                            .get(w.id.as_str())
                            .and_then(|id| by_id.get(id))
                            .map_or(0, |m| m.ord)
                            < told.ord
                })
            })
            .map(|w| w.id.as_str())
            .collect();
        let subjects: HashMap<&str, &str> = shown
            .iter()
            .filter_map(|m| Some((m.reply_to.as_deref()?, m.subject.as_deref()?)))
            .collect();
        let mut subject: Option<&str> = None;
        let mut asked: Option<&str> = None;
        let mut alone = false;
        let mut previous: Option<&Message> = None;
        let mut lines = Vec::with_capacity(shown.len());
        for message in shown.iter().copied() {
            let mine = message.author == Author::Me;
            let about = if mine {
                Some(message.id.as_str())
            } else {
                message.reply_to.as_deref()
            };
            let own = about.and_then(|question| subjects.get(question).copied());
            if mine {
                asked = Some(&message.id);
            }
            // What came of the thing you asked last goes on with it.
            let started = message.worker.as_deref().and_then(|id| self.worker(id));
            let is_alone = !mine
                && message.reply_to.is_none()
                && started.is_none_or(|w| Some(w.question.as_str()) != asked);
            let is_new = previous.is_none_or(|before| message.at - before.at > QUIET_MS)
                || is_alone != alone
                || (mine && own.is_some() && own != subject);
            subject = own.or(subject);
            alone = is_alone;
            let kind = kind_of(message);
            let name = if is_alone { Some("Meanwhile") } else { subject };
            let after_line = previous.is_some_and(|before| kind_of(before) != Kind::Says);
            lines.push(Line {
                message: message.clone(),
                rule: is_new.then(|| Rule {
                    name: name.map(str::to_string),
                    time: describe_time(message.at),
                }),
                kind,
                named: !mine
                    && kind == Kind::Says
                    && (is_new || after_line || previous.is_none_or(|m| m.author == Author::Me)),
                work: match kind {
                    // What waits for you has a place of its own.
                    Kind::Says => self
                        .work_for(message, told, &listed, &spoke, &ended)
                        .into_iter()
                        .filter(|worker| Turn::of(worker).is_none())
                        .collect(),
                    _ => Vec::new(),
                },
                waits: self.waits(message, &spoke),
                above: match (previous, kind) {
                    (None, _) => 0.0,
                    _ if is_new => 52.0,
                    _ if mine => 40.0,
                    (_, Kind::Says) => 26.0,
                    _ if after_line => 0.0,
                    _ => 12.0,
                },
            });
            previous = Some(message);
        }
        lines
    }

    /// Only the last thing a worker said points at what it waits for.
    fn waits(&self, message: &Message, spoke: &HashMap<&str, &str>) -> Option<Waits> {
        let worker = self.worker(message.worker.as_deref()?)?;
        if spoke.get(worker.id.as_str()) != Some(&message.id.as_str()) {
            return None;
        }
        match worker.state {
            WorkerState::NeedsYou if worker.approval.is_some() => Some(Waits::Yes),
            WorkerState::NeedsYou => Some(Waits::Answer),
            WorkerState::Done if worker.review.is_some() => Some(Waits::Review),
            _ => None,
        }
    }

    pub fn workers(&self) -> &[Worker] {
        &self.workers
    }

    fn shown(&self, place: &str) -> Vec<&Message> {
        self.messages
            .iter()
            .filter(|m| m.place == place && m.state != MessageState::Replaced)
            .collect()
    }

    /// What was said about a worker's work. The first message is the task, which has a place of
    /// its own on the worker's page.
    pub fn talk(&self, worker: &str) -> Vec<Line> {
        if !self.has_opened(worker) || self.has_more(worker) {
            return Vec::new();
        }
        let shown = self.shown(worker);
        shown
            .windows(2)
            .map(|pair| (pair[0], pair[1]))
            .filter(|(_, message)| kind_of(message) == Kind::Says)
            .map(|(previous, message)| Line {
                message: message.clone(),
                rule: None,
                kind: Kind::Says,
                named: message.author == Author::Chat && previous.author != Author::Chat,
                work: Vec::new(),
                waits: None,
                above: 0.0,
            })
            .collect()
    }

    /// Work going on that doesn't need you.
    pub fn working(&self) -> Vec<&Worker> {
        self.workers
            .iter()
            .filter(|w| is_live(w) && w.state != WorkerState::NeedsYou)
            .collect()
    }

    fn work_for(
        &self,
        message: &Message,
        told: Option<&Message>,
        listed: &HashSet<&str>,
        spoke: &HashMap<&str, &str>,
        ended: &HashSet<&str>,
    ) -> Vec<Worker> {
        let pick = |keep: &dyn Fn(&Worker) -> bool| -> Vec<Worker> {
            self.workers.iter().filter(|w| keep(w)).cloned().collect()
        };
        if told.is_some_and(|told| told.id == message.id) {
            return pick(&|w| listed.contains(w.id.as_str()));
        }
        let rest = |w: &Worker| !listed.contains(w.id.as_str());
        match (&message.worker, &message.reply_to, message.author) {
            (Some(worker), _, _) => pick(&|w| {
                rest(w) && &w.id == worker && spoke.get(w.id.as_str()) == Some(&message.id.as_str())
            }),
            (None, Some(question), Author::Chat) => {
                pick(&|w| rest(w) && &w.question == question && !ended.contains(w.id.as_str()))
            }
            _ => Vec::new(),
        }
    }
}

fn is_live(worker: &Worker) -> bool {
    matches!(
        worker.state,
        WorkerState::Queued | WorkerState::Working | WorkerState::NeedsYou
    )
}

/// "Where are we?" and its like, when that's all there is to the message. Same as the web app's
/// `asksHowItsGoing`.
pub fn asks_how_its_going(text: &str) -> bool {
    if text.chars().count() >= 120 {
        return false;
    }
    let lower = text.to_lowercase().replace('’', "'");
    let words: Vec<&str> = lower
        .split(|c: char| !(c.is_alphanumeric() || c == '\''))
        .filter(|w| !w.is_empty())
        .collect();
    let has_phrase = |phrase: &str| {
        let wanted: Vec<&str> = phrase.split(' ').collect();
        words
            .windows(wanted.len())
            .any(|window| window == wanted.as_slice())
    };
    const PHRASES: [&str; 12] = [
        "where are we",
        "where do we stand",
        "how far",
        "status",
        "progress",
        "any news",
        "any update",
        "any updates",
        "what's going on",
        "what is going on",
        "what's happening",
        "what is happening",
    ];
    if PHRASES.iter().any(|phrase| has_phrase(phrase))
        || has_phrase("what's left")
        || has_phrase("what is left")
    {
        return true;
    }
    // "how's the window going", "is it done", "are the tests ready": a few words between.
    const OPENERS: [&str; 5] = ["how's", "how is", "how are", "is", "are"];
    const ENDINGS: [&str; 7] = [
        "going", "coming", "doing", "done", "ready", "finished", "along",
    ];
    OPENERS.iter().any(|opener| {
        let opener: Vec<&str> = opener.split(' ').collect();
        words.windows(opener.len()).enumerate().any(|(at, window)| {
            window == opener.as_slice()
                && words[at + opener.len()..]
                    .iter()
                    .take(12)
                    .any(|word| ENDINGS.contains(word))
        })
    })
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The longest start of `text` that is at most `units` UTF-16 code units long.
fn utf16_prefix(text: &str, units: usize) -> &str {
    let mut counted = 0;
    for (index, character) in text.char_indices() {
        if counted + character.len_utf16() > units {
            return &text[..index];
        }
        counted += character.len_utf16();
    }
    text
}

/// What a worker is doing, in a few words. Same wording as the web app's `describeState`.
pub fn describe(worker: &Worker) -> String {
    match worker.state {
        WorkerState::Done => {
            let words: usize = worker
                .parts
                .iter()
                .map(|part| part.text.split_whitespace().count())
                .sum();
            let parts = worker.parts.len();
            let split = if parts > 1 {
                format!(" in {parts} parts")
            } else {
                String::new()
            };
            format!("Done · {} words{split}", thousands(words))
        }
        WorkerState::NeedsYou if worker.approval.is_some() => "Waiting for your yes".into(),
        WorkerState::NeedsYou => "Waiting for your answer".into(),
        WorkerState::Failed => worker.error.clone().unwrap_or_else(|| "Failed".into()),
        WorkerState::Stopped => "Stopped".into(),
        WorkerState::Queued | WorkerState::Working => worker.doing.clone(),
    }
}

fn thousands(number: usize) -> String {
    let digits = number.to_string();
    let mut out = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DetailKind {
    Plain,
    Added,
    Gone,
    File,
    Place,
}

/// Lines of an approval's detail, marked the way the web app marks them: a git diff gets each
/// file's name, its places and what is added or gone; anything else stays plain.
pub fn detail_lines(detail: &str) -> Vec<(DetailKind, String)> {
    let (mut in_file, mut in_place) = (false, false);
    detail
        .split('\n')
        .filter_map(|text| {
            if let Some(names) = text.strip_prefix("diff --git a/") {
                (in_file, in_place) = (true, false);
                let name = names.split(" b/").next().unwrap_or(names);
                return Some((DetailKind::File, name.to_string()));
            }
            if !in_file {
                return Some((DetailKind::Plain, text.to_string()));
            }
            if text.starts_with("@@") {
                in_place = true;
                return Some((DetailKind::Place, text.to_string()));
            }
            if !in_place {
                // The name is above already, and git's own numbers say nothing here.
                let gits = ["index ", "--- ", "+++ "]
                    .iter()
                    .any(|start| text.starts_with(start));
                return (!gits).then(|| (DetailKind::Place, text.to_string()));
            }
            let kind = match text.chars().next() {
                Some('+') => DetailKind::Added,
                Some('-') => DetailKind::Gone,
                _ => DetailKind::Plain,
            };
            Some((kind, text.to_string()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::home::{Part, Review};

    fn message(id: &str, ord: i64, author: Author, text: &str) -> Message {
        Message {
            id: id.into(),
            ord,
            rev: ord,
            at: 0,
            place: MAIN.into(),
            author,
            text: text.into(),
            state: MessageState::Answered,
            reply_to: None,
            subject: None,
            error: None,
            worker: None,
            tells: None,
            settled: None,
            because: None,
            files: Vec::new(),
            cards: Vec::new(),
            pictures: Vec::new(),
        }
    }

    fn worker(id: &str, question: &str) -> Worker {
        Worker {
            id: id.into(),
            rev: 1,
            title: "Window".into(),
            task: "Open a window".into(),
            question: question.into(),
            state: WorkerState::Working,
            doing: "opening its first photo".into(),
            asks: None,
            replies: Vec::new(),
            approval: None,
            review: None,
            summary: None,
            error: None,
            model_name: None,
            why: String::new(),
            at: 0,
            ended: None,
            basis: String::new(),
            parts: vec![part("ab")],
        }
    }

    fn part(text: &str) -> Part {
        Part {
            text: text.into(),
            ..Default::default()
        }
    }

    fn opened(messages: Vec<Message>, workers: Vec<Worker>) -> Conversation {
        let mut conversation = Conversation::default();
        conversation.open(Opened {
            rev: 9,
            messages,
            more: false,
            workers,
            draft: Default::default(),
        });
        conversation
    }

    #[test]
    fn words_follow_javascript_offsets() {
        let mut conversation = opened(vec![message("a", 1, Author::Chat, "café 🙂")], vec![]);
        let taken = conversation.take(Update::Words {
            id: "a".into(),
            from: 7,
            text: " ok".into(),
        });
        assert_eq!(taken, Taken::Changed);
        assert_eq!(conversation.lines()[0].message.text, "café 🙂 ok");
        let behind = conversation.take(Update::Words {
            id: "a".into(),
            from: 3,
            text: "x".into(),
        });
        assert_eq!(behind, Taken::Behind(0));
    }

    #[test]
    fn parts_are_rewritten_from_their_offset() {
        let mut conversation = opened(vec![], vec![worker("w", "q")]);
        conversation.take(Update::Part {
            worker: "w".into(),
            position: 0,
            from: 1,
            text: "xyz".into(),
        });
        assert_eq!(conversation.workers[0].parts[0].text, "axyz");
    }

    #[test]
    fn keeps_order_and_skips_replaced_and_other_places() {
        let mut replaced = message("r", 2, Author::Chat, "old");
        replaced.state = MessageState::Replaced;
        let mut elsewhere = message("x", 3, Author::Chat, "worker talk");
        elsewhere.place = "w".into();
        let conversation = opened(
            vec![
                message("b", 4, Author::Chat, "second"),
                replaced,
                elsewhere,
                message("a", 1, Author::Me, "first"),
            ],
            vec![],
        );
        let ids: Vec<String> = conversation
            .lines()
            .into_iter()
            .map(|l| l.message.id)
            .collect();
        assert_eq!(ids, ["a", "b"]);
    }

    #[test]
    fn a_workers_talk_is_kept_apart_and_leaves_out_its_task() {
        let mut conversation = opened(
            vec![message("a", 1, Author::Me, "Build this")],
            vec![worker("w", "a")],
        );
        let elsewhere = |id, ord, author, text| Message {
            place: "w".into(),
            ..message(id, ord, author, text)
        };
        conversation.take(Update::Message {
            message: Box::new(elsewhere("said", 5, Author::Me, "Is it quick?")),
        });
        assert!(conversation.talk("w").is_empty(), "it isn't all here yet");
        let whole = Opened {
            rev: 9,
            messages: vec![
                elsewhere("task", 2, Author::Main, "Open a window"),
                elsewhere("said", 5, Author::Me, "Is it quick?"),
                elsewhere("answer", 6, Author::Chat, "It is"),
            ],
            more: false,
            workers: vec![],
            draft: Default::default(),
        };
        conversation.fill("w", whole);
        conversation.take(Update::Words {
            id: "answer".into(),
            from: 5,
            text: ", very.".into(),
        });
        let talk = conversation.talk("w");
        let texts: Vec<&str> = talk.iter().map(|l| l.message.text.as_str()).collect();
        assert_eq!(texts, ["Is it quick?", "It is, very."]);
        assert!(talk[1].named && !talk[0].named);
        assert_eq!(conversation.lines().len(), 1);
    }

    #[test]
    fn a_page_read_late_doesnt_undo_live_words() {
        let mut conversation = opened(
            vec![message("a", 5, Author::Chat, "One")],
            vec![worker("w", "q")],
        );
        conversation.take(Update::Words {
            id: "a".into(),
            from: 3,
            text: " two".into(),
        });
        conversation.take(Update::Part {
            worker: "w".into(),
            position: 0,
            from: 2,
            text: "cd".into(),
        });
        let late = Opened {
            rev: 9,
            messages: vec![
                message("z", 4, Author::Me, "Before"),
                message("a", 5, Author::Chat, "One"),
            ],
            more: true,
            workers: vec![worker("w", "q")],
            draft: Default::default(),
        };
        conversation.fill(MAIN, late);
        let texts: Vec<String> = conversation
            .lines()
            .into_iter()
            .map(|line| line.message.text)
            .collect();
        assert_eq!(texts, ["Before", "One two"]);
        assert_eq!(conversation.workers[0].parts[0].text, "abcd");
        assert!(conversation.has_more(MAIN));
    }

    #[test]
    fn work_shows_under_the_answer_until_the_worker_speaks() {
        let question = message("q", 1, Author::Me, "Build this");
        let mut answer = message("a", 2, Author::Chat, "Two parts can start now.");
        answer.reply_to = Some("q".into());
        let mut conversation = opened(vec![question, answer], vec![worker("w", "q")]);
        assert_eq!(conversation.lines()[1].work.len(), 1);

        let mut report = message("r", 3, Author::Chat, "Portraits are fixed.");
        report.worker = Some("w".into());
        conversation.take(Update::Message {
            message: Box::new(report),
        });
        let lines = conversation.lines();
        assert!(lines[1].work.is_empty());
        assert_eq!(lines[2].work.len(), 1);
    }

    /// Something Paper Aero said by itself or a worker did, `minute` after the start.
    fn told(
        id: &str,
        ord: i64,
        minute: i64,
        worker: Option<&str>,
        tells: Option<Tells>,
    ) -> Message {
        Message {
            at: minute * 60_000,
            worker: worker.map(str::to_string),
            tells,
            ..message(id, ord, Author::Chat, id)
        }
    }

    #[test]
    fn a_rule_stands_where_something_new_begins() {
        let asked = |id, ord, minute: i64| Message {
            at: minute * 60_000,
            ..message(id, ord, Author::Me, id)
        };
        let answer = |id, ord, minute: i64, question: &str, subject: &str| Message {
            reply_to: Some(question.into()),
            subject: Some(subject.into()),
            ..told(id, ord, minute, None, None)
        };
        let conversation = opened(
            vec![
                asked("oil?", 1, 0),
                answer("5W-30", 2, 1, "oil?", "The car"),
                asked("tyres?", 3, 2),
                answer("32 psi", 4, 3, "tyres?", "The car"),
                told("Ann is late", 5, 10, None, None),
                asked("dinner?", 6, 11),
                answer("pasta", 7, 12, "dinner?", "Dinner"),
                asked("wine?", 8, 200),
                answer("white", 9, 201, "wine?", "Dinner"),
            ],
            vec![],
        );
        let lines = conversation.lines();
        let names: Vec<Option<&str>> = lines
            .iter()
            .map(|line| line.rule.as_ref().and_then(|rule| rule.name.as_deref()))
            .collect();
        assert_eq!(
            names,
            [
                Some("The car"),
                None,
                None,
                None,
                Some("Meanwhile"),
                Some("Dinner"),
                None,
                Some("Dinner"),
                None
            ]
        );
    }

    #[test]
    fn what_waits_for_you_is_no_door_too() {
        let doors = |state| {
            let answer = Message {
                reply_to: Some("time it".into()),
                ..told("On it.", 2, 1, None, None)
            };
            let timing = Worker {
                state,
                question: "time it".into(),
                ..worker("w", "")
            };
            let asked = message("time it", 1, Author::Me, "time it");
            opened(vec![asked, answer], vec![timing]).lines()[1]
                .work
                .len()
        };
        assert_eq!(doors(WorkerState::Working), 1);
        assert_eq!(doors(WorkerState::NeedsYou), 0);
    }

    #[test]
    fn only_the_last_thing_a_worker_said_points_at_what_waits() {
        let with = |id: &str, state| Worker {
            state,
            ..worker(id, "")
        };
        let mut reviewed = with("r", WorkerState::Done);
        reviewed.review = Some(Review {
            name: "Pull request 1 in x".into(),
            link: "https://example.com/1".into(),
        });
        let conversation = opened(
            vec![
                told("First?", 1, 0, Some("q"), Some(Tells::Asks)),
                told("Second?", 2, 1, Some("q"), Some(Tells::Asks)),
                told("Here it is.", 3, 2, Some("r"), None),
                told("Done.", 4, 3, Some("d"), Some(Tells::Done)),
                told("And more.", 5, 4, None, None),
                told("And this.", 6, 5, None, None),
            ],
            vec![
                with("q", WorkerState::NeedsYou),
                reviewed,
                with("d", WorkerState::Done),
            ],
        );
        let lines = conversation.lines();
        let waits: Vec<Option<Waits>> = lines.iter().map(|line| line.waits).collect();
        let review = Some(Waits::Review);
        assert_eq!(waits, [None, Some(Waits::Answer), review, None, None, None]);
        let kinds: Vec<Kind> = lines.iter().map(|line| line.kind).collect();
        use Kind::{Asks, Informs, Says};
        assert_eq!(kinds, [Asks, Asks, Says, Informs, Says, Says]);
        let named: Vec<bool> = lines.iter().map(|line| line.named).collect();
        assert_eq!(named, [false, false, true, false, true, false]);
    }

    #[test]
    fn where_are_we_lists_the_live_work() {
        let question = message("q", 1, Author::Me, "Build this");
        let mut answer = message("a", 2, Author::Chat, "Two parts can start now.");
        answer.reply_to = Some("q".into());
        let status = message("s", 3, Author::Me, "Where are we?");
        let mut told = message("t", 4, Author::Chat, "The window is nearly done.");
        told.reply_to = Some("s".into());
        let conversation = opened(
            vec![question, answer, status, told],
            vec![worker("w", "q"), worker("v", "q")],
        );
        let lines = conversation.lines();
        assert!(lines[1].work.is_empty());
        assert_eq!(lines[3].work.len(), 2);
    }

    #[test]
    fn knows_how_its_going_questions() {
        for asked in [
            "Where are we?",
            "how's the window going",
            "Is the speed test done?",
            "any updates",
        ] {
            assert!(asks_how_its_going(asked), "{asked}");
        }
        for said in ["Build the window first", "Do the first two first."] {
            assert!(!asks_how_its_going(said), "{said}");
        }
    }

    #[test]
    fn done_work_counts_its_words() {
        let mut done = worker("w", "q");
        done.state = WorkerState::Done;
        done.parts = vec![part("one two"), part(&"three ".repeat(1200))];
        assert_eq!(describe(&done), "Done · 1,202 words in 2 parts");
    }

    #[test]
    fn marks_a_diff_like_the_web_app() {
        let detail = "Fix adding, one commit.\ndiff --git a/src/add.sh b/src/add.sh\nindex 1..2 100644\n--- a/src/add.sh\n+++ b/src/add.sh\n@@ -1 +1 @@\n-echo $(($1 - $2))\n+echo $(($1 + $2))";
        assert_eq!(
            detail_lines(detail),
            vec![
                (DetailKind::Plain, "Fix adding, one commit.".into()),
                (DetailKind::File, "src/add.sh".into()),
                (DetailKind::Place, "@@ -1 +1 @@".into()),
                (DetailKind::Gone, "-echo $(($1 - $2))".into()),
                (DetailKind::Added, "+echo $(($1 + $2))".into()),
            ]
        );
    }
}
