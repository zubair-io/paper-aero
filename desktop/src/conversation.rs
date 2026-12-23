//! The main conversation as this app holds it, kept in step with the home's updates.
use crate::home::{Author, MAIN, Message, MessageState, Opened, Update, Worker, WorkerState};
use std::collections::HashMap;

#[derive(Default)]
pub struct Conversation {
    messages: Vec<Message>,
    workers: Vec<Worker>,
}

/// What taking an update did.
#[derive(Debug, PartialEq, Eq)]
pub enum Taken {
    Changed,
    Unchanged,
    /// Words arrived for text this app doesn't have: follow again from before that message.
    Behind(i64),
}

/// One row of the conversation as it is shown.
#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub message: Message,
    /// The newest answer, whose first short sentence is set large.
    pub newest: bool,
    /// Work this answer started, or this message is about. Each piece shows once, at the last
    /// thing it said.
    pub work: Vec<Worker>,
}

impl Conversation {
    pub fn open(&mut self, opened: Opened) {
        self.messages.clear();
        self.workers = opened.workers;
        self.put(opened.messages);
    }

    pub fn take(&mut self, update: Update) -> Taken {
        match update {
            Update::Message { message } => {
                if message.place != MAIN {
                    return Taken::Unchanged;
                }
                self.put(vec![message]);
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
                    Some(known) => *known = worker,
                    None => self.workers.push(worker),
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
            Update::Now { .. } | Update::Other => Taken::Unchanged,
        }
    }

    fn put(&mut self, messages: Vec<Message>) {
        for message in messages.into_iter().filter(|m| m.place == MAIN) {
            match self.messages.iter_mut().find(|m| m.id == message.id) {
                Some(known) if known.rev <= message.rev => *known = message,
                Some(_) => {}
                None => self.messages.push(message),
            }
        }
        self.messages.sort_by_key(|m| m.ord);
    }

    pub fn lines(&self) -> Vec<Line> {
        let shown: Vec<&Message> = self
            .messages
            .iter()
            .filter(|m| m.state != MessageState::Replaced)
            .collect();
        let spoke: HashMap<&str, &str> = shown
            .iter()
            .filter_map(|m| m.worker.as_deref().map(|w| (w, m.id.as_str())))
            .collect();
        let newest = shown
            .iter()
            .rev()
            .find(|m| m.author == Author::Chat)
            .map(|m| m.id.as_str());
        shown
            .iter()
            .map(|message| Line {
                message: (*message).clone(),
                newest: Some(message.id.as_str()) == newest,
                work: self.work_for(message, &spoke),
            })
            .collect()
    }

    fn work_for(&self, message: &Message, spoke: &HashMap<&str, &str>) -> Vec<Worker> {
        let pick = |keep: &dyn Fn(&Worker) -> bool| -> Vec<Worker> {
            self.workers.iter().filter(|w| keep(w)).cloned().collect()
        };
        match (&message.worker, &message.reply_to, message.author) {
            (Some(worker), _, _) => {
                pick(&|w| &w.id == worker && spoke.get(w.id.as_str()) == Some(&message.id.as_str()))
            }
            (None, Some(question), Author::Chat) => {
                pick(&|w| &w.question == question && !spoke.contains_key(w.id.as_str()))
            }
            _ => Vec::new(),
        }
    }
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

/// The first sentence of the newest answer is set large when it is short, so that is what you see
/// first. Same rule as the web app's `splitLead`.
pub fn split_lead(text: &str, finished: bool) -> (&str, &str) {
    let none = ("", text);
    let starts_block = ["#", "- ", "* ", "+ ", "```", "|", ">"]
        .iter()
        .any(|start| text.starts_with(start))
        || starts_numbered(text);
    if starts_block {
        return none;
    }
    let paragraph = text.split('\n').next().unwrap_or("");
    let ended = first_sentence(paragraph);
    if ended.is_none() && !finished && paragraph == text {
        return none;
    }
    let sentence = ended.unwrap_or(paragraph);
    if sentence.chars().count() > 70 || merely_polite(sentence) {
        return none;
    }
    let marks = sentence.matches("**").count() + sentence.matches('`').count();
    if marks % 2 == 1 {
        return none;
    }
    (sentence, text[sentence.len()..].trim_start())
}

fn starts_numbered(text: &str) -> bool {
    let digits = text.chars().take_while(char::is_ascii_digit).count();
    digits > 0
        && matches!(text[digits..].chars().next(), Some('.' | ')'))
        && text[digits + 1..].starts_with(' ')
}

/// `^.{12,}?[.!?](?=\s|$)`: the shortest start of at least 13 characters ending a sentence.
fn first_sentence(paragraph: &str) -> Option<&str> {
    let characters: Vec<(usize, char)> = paragraph.char_indices().collect();
    characters
        .iter()
        .enumerate()
        .skip(12)
        .find(|(position, (_, character))| {
            matches!(character, '.' | '!' | '?')
                && characters
                    .get(position + 1)
                    .is_none_or(|(_, next)| next.is_whitespace())
        })
        .map(|(_, (index, character))| &paragraph[..index + character.len_utf8()])
}

fn merely_polite(sentence: &str) -> bool {
    const POLITE: [&str; 13] = [
        "got it",
        "done",
        "ok",
        "okay",
        "sure",
        "noted",
        "understood",
        "will do",
        "thanks",
        "sounds good",
        "a worker",
        "i will",
        "i have",
    ];
    let lower = sentence.to_lowercase().replace('’', "'");
    let whole_word = |start: &str| {
        lower.starts_with(start)
            && lower[start.len()..]
                .chars()
                .next()
                .is_none_or(|next| !next.is_alphanumeric() && next != '_')
    };
    POLITE.iter().any(|start| whole_word(start))
        || ["i'll", "i've", "i passed"]
            .iter()
            .any(|start| whole_word(start))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::home::Part;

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
            files: Vec::new(),
        }
    }

    fn worker(id: &str, question: &str) -> Worker {
        Worker {
            id: id.into(),
            rev: 1,
            title: "Window".into(),
            question: question.into(),
            state: WorkerState::Working,
            doing: "opening its first photo".into(),
            error: None,
            parts: vec![Part { text: "ab".into() }],
        }
    }

    fn opened(messages: Vec<Message>, workers: Vec<Worker>) -> Conversation {
        let mut conversation = Conversation::default();
        conversation.open(Opened {
            rev: 9,
            messages,
            workers,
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
    fn work_shows_under_the_answer_until_the_worker_speaks() {
        let question = message("q", 1, Author::Me, "Build this");
        let mut answer = message("a", 2, Author::Chat, "Two parts can start now.");
        answer.reply_to = Some("q".into());
        let mut conversation = opened(vec![question, answer], vec![worker("w", "q")]);
        assert_eq!(conversation.lines()[1].work.len(), 1);
        assert!(conversation.lines()[1].newest);

        let mut report = message("r", 3, Author::Chat, "Portraits are fixed.");
        report.worker = Some("w".into());
        conversation.take(Update::Message { message: report });
        let lines = conversation.lines();
        assert!(lines[1].work.is_empty());
        assert_eq!(lines[2].work.len(), 1);
        assert!(lines[2].newest && !lines[1].newest);
    }

    #[test]
    fn the_lead_is_a_short_first_sentence() {
        assert_eq!(
            split_lead("The window is nearly done. The rest follows.", true),
            ("The window is nearly done.", "The rest follows.")
        );
        assert_eq!(split_lead("# Heading\ntext", true).0, "");
        assert_eq!(split_lead("1. one\n2. two", true).0, "");
        assert_eq!(split_lead("Got it, a worker is on it.", true).0, "");
        assert_eq!(split_lead("I'll look into it now.", true).0, "");
        assert_eq!(split_lead("Still writing the first", false).0, "");
        assert_eq!(split_lead("Use `cargo build first.", true).0, "");
    }

    #[test]
    fn done_work_counts_its_words() {
        let mut done = worker("w", "q");
        done.state = WorkerState::Done;
        done.parts = vec![
            Part {
                text: "one two".into(),
            },
            Part {
                text: "three ".repeat(1200),
            },
        ];
        assert_eq!(describe(&done), "Done · 1,202 words in 2 parts");
    }
}
