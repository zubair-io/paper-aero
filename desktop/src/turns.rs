//! What is yours to do next, drawn as a question beside a red line, and the lines and doors in the conversation that lead
//! there and to the work.
use crate::conversation::{Kind, Line, Waits, describe};
use crate::exchange::{Draw, Press};
use crate::home::{Review, Tells, Worker, WorkerState};
use crate::pages::{Go, Page};
use crate::select::{drawn, tick};
use crate::theme::{LIGHT, MONO};
use gpui::{AnyElement, FontWeight, Hsla, IntoElement, Role, SharedString, div, prelude::*, px};

/// From here on a question is a paragraph, and no longer set large.
const LARGE: usize = 110;
const LONGEST_NOTE: usize = 220;
const SHORT: usize = 90;
/// Above the message box a question is no taller than this. The rest of it scrolls.
const TIGHT_HEIGHT: f32 = 380.0;

/// Something that waits for you. Same rules as the web app's `toTurns`.
#[derive(Clone, Debug, PartialEq)]
pub struct Turn {
    pub worker: Worker,
    pub question: String,
    /// One thing worth knowing before you decide.
    pub note: String,
}

/// Where a card stands, which sets how much room it takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Where {
    /// Next to the conversation.
    Beside,
    /// Above the message box.
    Tight,
    /// On the page of the work itself.
    Inside,
}

impl Turn {
    pub fn of(worker: &Worker) -> Option<Self> {
        let (question, note) = match (worker.state, &worker.approval, &worker.review) {
            (WorkerState::NeedsYou, Some(approval), _) => {
                (approval.question.clone(), String::new())
            }
            (WorkerState::NeedsYou, None, _) => {
                let asks = worker.asks.clone();
                (
                    asks.unwrap_or_else(|| "It has a question for you.".into()),
                    String::new(),
                )
            }
            (WorkerState::Done, _, Some(_)) => (
                "Ready for your review".into(),
                first_words(worker.summary.as_deref().unwrap_or("")),
            ),
            _ => return None,
        };
        let worker = Worker {
            parts: Vec::new(),
            ..worker.clone()
        };
        Some(Self {
            worker,
            question,
            note,
        })
    }

    /// All that waits for you. What work waits for comes first, and what is finished last.
    pub fn all(workers: &[Worker]) -> Vec<Self> {
        let mut turns: Vec<Self> = workers.iter().filter_map(Self::of).collect();
        turns.sort_by_key(|turn| turn.worker.state == WorkerState::Done);
        turns
    }

    pub fn id(&self) -> &str {
        &self.worker.id
    }

    /// What you're to do about it.
    pub fn verb(&self) -> &'static str {
        match (self.review(), &self.worker.approval) {
            (Some(_), _) => "Review",
            (None, Some(_)) => "Approve",
            (None, None) => "Answer",
        }
    }

    fn review(&self) -> Option<&Review> {
        self.worker
            .review
            .as_ref()
            .filter(|_| self.worker.state == WorkerState::Done)
    }
}

/// "Pull request 12 in calculator" is opened with "Open pull request 12".
fn opening_of(name: &str) -> String {
    let short = name.rsplit_once(" in ").map_or(name, |(short, _)| short);
    let mut letters = short.chars();
    let first = letters.next().map(|first| first.to_lowercase().to_string());
    format!("Open {}{}", first.unwrap_or_default(), letters.as_str())
}

/// The first paragraph, and what it says isn't done, which must not be missed.
fn first_words(summary: &str) -> String {
    let lines = || summary.lines().map(str::trim);
    let first = lines().find(|line| !line.is_empty() && !line.starts_with("**"));
    let missing = lines().find(|line| line.starts_with("**Not done:**"));
    [first, missing]
        .into_iter()
        .flatten()
        .map(|line| shorten(&line.replace("**", "").replace('`', "")))
        .collect::<Vec<_>>()
        .join(" ")
}

fn shorten(line: &str) -> String {
    if line.chars().count() <= LONGEST_NOTE {
        return line.to_string();
    }
    let cut: String = line.chars().take(LONGEST_NOTE).collect();
    let whole = cut.rsplit_once(char::is_whitespace);
    format!("{}…", whole.map_or(cut.as_str(), |(words, _)| words))
}

/// What came of finished work, when a few words say it. Links and longer reports are on its page.
fn outcome_of(text: &str) -> String {
    let text = text.trim();
    let is_short = text.chars().count() <= SHORT && !text.contains('\n') && !text.contains("](");
    if is_short && !text.is_empty() {
        format!(": {}", text.replace(['*', '`'], ""))
    } else {
        " is finished".into()
    }
}

pub fn dot(colour: Hsla) -> gpui::Div {
    div().flex_none().size(px(8.0)).rounded_full().bg(colour)
}

pub fn ring_dot(colour: Hsla) -> gpui::Div {
    div()
        .flex_none()
        .size(px(8.0))
        .rounded_full()
        .border(px(2.0))
        .border_color(colour)
}

impl Draw<'_> {
    /// One thing that is yours to do: what it's about, the question, and what you can say to it.
    pub fn turn(&self, turn: &Turn, at: Where) -> AnyElement {
        self.turn_with(turn, at, None)
    }

    /// A card with something at the end of its first line.
    pub fn turn_with(&self, turn: &Turn, at: Where, end: Option<AnyElement>) -> AnyElement {
        let theme = self.theme;
        let id = turn.id();
        let tight = at == Where::Tight;
        let long = turn.question.chars().count() > LARGE;
        let ink = theme.ink;
        let (size, line) = match (long, tight) {
            (true, true) => (15.0, 21.0),
            (true, false) => (17.0, 26.0),
            (false, true) => (22.0, 28.0),
            (false, false) => (24.0, 30.0),
        };
        let gap = px(if tight { 12.0 } else { 16.0 });
        div()
            .id(SharedString::from(format!("turn-{id}")))
            .role(Role::Group)
            .aria_label(SharedString::from(format!(
                "{} needs you",
                turn.worker.title
            )))
            .flex()
            .flex_col()
            .map(|card| match tight {
                true => card.max_h(px(TIGHT_HEIGHT)).overflow_y_scroll(),
                false => card
                    .border_l(px(3.0))
                    .border_color(theme.marker)
                    .pl(px(18.0))
                    .pb(px(6.0)),
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(9.0))
                    .text_size(px(15.0))
                    .line_height(px(21.0))
                    .text_color(ink)
                    .child(match at {
                        Where::Inside => div()
                            .flex_1()
                            .font_weight(FontWeight::BOLD)
                            .child("Your turn"),
                        _ => heading(turn).flex_1(),
                    })
                    .children(end),
            )
            .child(
                div()
                    .mt(px(if tight { 0.0 } else { 4.0 }))
                    .when(!long, |question| question.font_family(LIGHT))
                    .text_size(px(size))
                    .line_height(px(line))
                    .child(SharedString::from(turn.question.clone())),
            )
            .when(!turn.note.is_empty() && at != Where::Inside, |card| {
                card.child(
                    div()
                        .mt(px(6.0))
                        .text_size(px(15.0))
                        .line_height(px(21.0))
                        .text_color(theme.ink_2)
                        .child(SharedString::from(turn.note.clone())),
                )
            })
            .children(
                self.answers(turn)
                    .map(|answers| div().mt(gap).child(answers)),
            )
            .child(self.quiet_links(turn, at))
            .children(self.problem(id))
            .into_any_element()
    }

    /// The buttons of a card.
    fn answers(&self, turn: &Turn) -> Option<AnyElement> {
        let worker = &turn.worker;
        let id = worker.id.clone();
        if let Some(review) = turn.review() {
            let link = review.link.clone();
            let row = div()
                .flex()
                .flex_wrap()
                .gap(px(8.0))
                .child(
                    self.choice(format!("open-{id}"), &opening_of(&review.name), true)
                        .role(Role::Link)
                        .on_click(move |_, _, cx| cx.open_url(&link)),
                )
                .child(
                    self.choice(format!("reviewed-{id}"), "I’ve reviewed it", false)
                        .on_click(self.on(move |exchange, cx| exchange.reviewed(id.clone(), cx))),
                );
            return Some(row.into_any_element());
        }
        if worker.approval.is_none() && worker.replies.is_empty() {
            let own = self
                .choice(format!("answer-{id}"), "Answer", true)
                .on_click(self.on(move |_, cx| cx.emit(Press::Answer(id.clone()))));
            return Some(div().flex().child(own).into_any_element());
        }
        self.approval(worker).or_else(|| self.replies(worker))
    }

    fn quiet_links(&self, turn: &Turn, at: Where) -> AnyElement {
        let id = turn.worker.id.clone();
        let (reviews, page) = (turn.review().is_some(), id.clone());
        let words = turn.worker.approval.is_some() || !turn.worker.replies.is_empty() || reviews;
        let link = |key: &str, text: &'static str| {
            let ink = self.theme.ink;
            div()
                .id(SharedString::from(format!("{key}-{id}")))
                .role(Role::Button)
                .aria_label(text)
                .min_h(px(44.0))
                .flex()
                .items_center()
                .cursor_pointer()
                .hover(move |link| link.text_color(ink))
                .child(text)
        };
        let answer = id.clone();
        div()
            .flex()
            .flex_wrap()
            .gap_x(px(22.0))
            .mt(px(4.0))
            .text_size(px(15.0))
            .line_height(px(21.0))
            .text_color(self.theme.ink_2)
            .when(at != Where::Inside, |row| {
                row.child(
                    link(
                        "see",
                        if reviews {
                            "What changed"
                        } else {
                            "See the work"
                        },
                    )
                    .role(Role::Link)
                    .on_click(self.on(move |_, cx| cx.emit(Go::Page(Page::Work(page.clone()))))),
                )
            })
            .when(words, |row| {
                let text = if reviews {
                    "Ask for a change"
                } else {
                    "Answer in my own words"
                };
                row.child(
                    link("own", text)
                        .on_click(self.on(move |_, cx| cx.emit(Press::Answer(answer.clone())))),
                )
            })
            .into_any_element()
    }

    /// What a worker asked, or how its work is going. It isn't something to read, so it's one line
    /// and no bubble.
    pub fn told(&self, line: &Line) -> AnyElement {
        let theme = self.theme;
        let message = &line.message;
        let worker = message.worker.clone().unwrap_or_default();
        let title = message.subject.clone().unwrap_or("Some work".into());
        let row = |words: &str| {
            let ink = theme.ink;
            div()
                .id(SharedString::from(format!("told-{}", message.id)))
                .aria_label(SharedString::from(format!("{title}{words}")))
                .flex()
                .items_center()
                .gap(px(10.0))
                .min_h(px(44.0))
                .max_w_full()
                .cursor_pointer()
                .text_size(px(15.0))
                .line_height(px(21.0))
                .text_color(theme.ink_2)
                .hover(move |row| row.text_color(ink))
        };
        if let Some(waits) = line.waits {
            let wants = match waits {
                Waits::Answer => " has a question for you",
                Waits::Yes => " needs your yes",
                Waits::Review => " is ready for your review",
            };
            return row(wants)
                .role(Role::Button)
                .child(div().px(px(4.0)).child(dot(theme.active)))
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_x(px(4.0))
                        .child(
                            div()
                                .font_weight(FontWeight::BOLD)
                                .text_color(theme.ink)
                                .child(SharedString::from(title.clone())),
                        )
                        .child(wants.trim_start()),
                )
                .on_click(self.on(move |_, cx| cx.emit(Press::Bring(worker.clone()))))
                .into_any_element();
        }
        let how = match (message.tells, &message.settled) {
            (Some(Tells::Asks), Some(settled)) => format!(", you said “{settled}”"),
            (Some(Tells::Asks), None) => " asked you something".into(),
            (Some(Tells::Done), _) => outcome_of(&message.text),
            _ => format!(": {}", message.text),
        };
        let finished = message.tells == Some(Tells::Done);
        row(&how)
            .role(Role::Link)
            .child(if finished {
                div().px(px(2.0)).child(tick(theme.ink_2))
            } else {
                div().px(px(4.0)).child(ring_dot(theme.ink_4))
            })
            .child(
                div()
                    .min_w_0()
                    .line_clamp(2)
                    .child(SharedString::from(format!("{title}{how}"))),
            )
            .child(chevron(theme.ink_3))
            .on_click(self.on(move |_, cx| cx.emit(Go::Page(Page::Work(worker.clone())))))
            .into_any_element()
    }

    /// Work that left the conversation: a door to each worker, below the answer it belongs to.
    pub fn doors(&self, work: &[Worker]) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .mt(px(4.0))
            .w_full()
            .max_w(px(600.0))
            .children(work.iter().map(|worker| self.door(worker)))
            .into_any_element()
    }

    fn door(&self, worker: &Worker) -> AnyElement {
        let theme = self.theme;
        let (id, words) = (worker.id.clone(), describe(worker));
        let ink = theme.ink;
        let door = SharedString::from(format!("door-{id}"));
        div()
            .id(door.clone())
            .group(door.clone())
            .role(Role::Link)
            .aria_label(SharedString::from(format!("{}. {words}", worker.title)))
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(14.0))
            .min_h(px(64.0))
            .px(px(2.0))
            .py(px(11.0))
            .border_b_1()
            .border_color(theme.line)
            .on_click(self.on(move |_, cx| cx.emit(Go::Page(Page::Work(id.clone())))))
            .child(
                div()
                    .flex_none()
                    .size(px(40.0))
                    .rounded_full()
                    .border_1()
                    .border_color(theme.ink_4)
                    .flex()
                    .items_center()
                    .justify_center()
                    .group_hover(door, move |sign| sign.border_color(ink))
                    .child(sheet_of_paper(ink)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .text_size(px(17.0))
                            .line_height(px(23.0))
                            .child(SharedString::from(worker.title.clone())),
                    )
                    .child(
                        div()
                            .text_size(px(13.0))
                            .line_height(px(18.0))
                            .line_clamp(2)
                            .text_color(theme.ink_2)
                            .child(SharedString::from(words)),
                    ),
            )
            .child(chevron(theme.ink_3))
            .into_any_element()
    }

    /// A line of the conversation, whatever it is.
    pub fn line(&self, line: &Line) -> AnyElement {
        match line.kind {
            _ if line.message.author == crate::home::Author::Me => self.said(line),
            Kind::Says => self.answer(line),
            Kind::Asks | Kind::Informs => div().flex().child(self.told(line)).into_any_element(),
        }
    }
}

pub fn chevron(colour: Hsla) -> impl IntoElement + use<> {
    drawn(12.0, colour, &[(4.0, 2.0), (8.5, 6.0), (4.0, 10.0)])
}

pub fn chevron_back(colour: Hsla) -> impl IntoElement + use<> {
    drawn(12.0, colour, &[(8.0, 2.0), (3.5, 6.0), (8.0, 10.0)])
}

fn sheet_of_paper(colour: Hsla) -> impl IntoElement + use<> {
    let edge = [
        (3.5, 1.5),
        (9.5, 1.5),
        (12.5, 4.5),
        (12.5, 14.5),
        (3.5, 14.5),
        (3.5, 1.5),
    ];
    drawn(16.0, colour, &edge)
}

/// Between two subjects: what comes next and when, over a line.
pub fn rule(
    theme: &crate::theme::Theme,
    name: Option<&str>,
    time: &str,
) -> impl IntoElement + use<> {
    div()
        .mb(px(22.0))
        .pb(px(9.0))
        .border_b_1()
        .border_color(theme.line)
        .flex()
        .items_baseline()
        .gap(px(14.0))
        .text_size(px(20.0))
        .line_height(px(26.0))
        .children(name.map(|name| {
            div()
                .id("subject")
                .role(Role::Heading)
                .aria_level(2)
                .min_w_0()
                .child(SharedString::from(name.to_string()))
        }))
        .child(div().flex_1())
        .child(
            div()
                .flex_none()
                .font_family(MONO)
                .text_size(px(13.0))
                .text_color(theme.ink_3)
                .child(SharedString::from(time.to_string())),
        )
}

/// "Answer: Wind arrow", with what you're to do in bold.
pub fn heading(turn: &Turn) -> gpui::Div {
    div()
        .min_w_0()
        .flex()
        .flex_wrap()
        .gap_x(px(4.0))
        .child(
            div()
                .font_weight(FontWeight::BOLD)
                .child(format!("{}:", turn.verb())),
        )
        .child(SharedString::from(turn.worker.title.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn worker(id: &str, more: &str) -> Worker {
        serde_json::from_str(&format!(
            r#"{{"id":"{id}","rev":1,"title":"{id}","question":"q","doing":"","asks":null,"error":null,{more}}}"#
        ))
        .unwrap()
    }

    const REVIEW: &str =
        r#""review":{"name":"Pull request 7 in calculator","link":"https://example.com/7"}"#;

    #[test]
    fn what_waits_for_you_is_questions_first_and_finished_work_last() {
        let workers = [
            worker("done", &format!(r#""state":"done",{REVIEW}"#)),
            worker("busy", r#""state":"working""#),
            worker("over", r#""state":"done""#),
            Worker {
                asks: Some("Tonight?".into()),
                ..worker("asking", r#""state":"needs_you""#)
            },
        ];
        let turns = Turn::all(&workers);
        let told: Vec<(&str, &str)> = turns
            .iter()
            .map(|turn| (turn.id(), turn.question.as_str()))
            .collect();
        let verbs: Vec<&str> = turns.iter().map(Turn::verb).collect();
        assert_eq!(verbs, ["Answer", "Review"]);
        assert_eq!(
            told,
            [("asking", "Tonight?"), ("done", "Ready for your review")]
        );
    }

    #[test]
    fn a_review_says_in_short_what_was_made_and_what_isnt_done() {
        assert_eq!(
            first_words("Adding works **again**.\n\n- one\n\n**Not done:** the `iPad` part."),
            "Adding works again. Not done: the iPad part."
        );
        let long = first_words(&"word ".repeat(200));
        assert!(long.chars().count() <= LONGEST_NOTE + 1 && long.ends_with("word…"));
    }

    #[test]
    fn finished_work_says_what_came_of_it_when_that_is_short() {
        assert_eq!(
            outcome_of("Saved in `calculator`, on main."),
            ": Saved in calculator, on main."
        );
        for long in ["", "Look at [it](https://example.com/1)", "One.\n\nTwo."] {
            assert_eq!(outcome_of(long), " is finished");
        }
    }

    #[test]
    fn the_button_says_what_it_opens() {
        assert_eq!(
            opening_of("Pull request 7 in calculator"),
            "Open pull request 7"
        );
    }
}
