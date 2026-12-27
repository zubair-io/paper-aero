//! What the conversation and a worker's page share: how a line of talk is drawn, and what you can
//! press in one.
use crate::conversation::{Conversation, DetailKind, Line, describe, detail_lines, split_lead};
use crate::home::{
    Act, Approval, Client, MessageState, Picture, Said, Worker, WorkerState, time_zone,
};
use crate::markdown::{self, Block};
use crate::pages::{Go, Page};
use crate::photos::{Album, Shown};
use crate::prose;
use crate::theme::{LIGHT, MONO, Theme};
use gpui::{
    AnyElement, App, ClickEvent, ClipboardItem, Context, Entity, EventEmitter, FontWeight, Pixels,
    Role, SharedString, Window, div, prelude::*, px, text,
};
use std::collections::{HashMap, HashSet};

/// The width words are set in, on every page.
pub const COLUMN: f32 = 760.0;
/// Your own words longer than this fold, as they do in the web app.
const FOLD_CHARS: usize = 600;

/// What was pressed and what came of it, the same wherever it shows. One for the window.
pub struct Exchange {
    pub client: Client,
    pub conversation: Entity<Conversation>,
    /// Names this window to the home, so its own draft updates come back as already known.
    pub window_id: String,
    theme: Theme,
    /// Long messages of yours that are shown whole.
    unfolded: HashSet<String>,
    given: Given,
    /// Each approval's detail, by approval id, while it is shown.
    details: HashMap<String, Vec<(DetailKind, String)>>,
    /// What went wrong, by the id of the message, worker or approval.
    problems: HashMap<String, String>,
    pub album: Entity<Album>,
}

/// What was answered here, which goes away before the home says so.
#[derive(Default)]
struct Given {
    /// By approval id.
    approvals: HashSet<String>,
    /// The question of each worker's that a short reply answered.
    replies: HashMap<String, String>,
}

impl Given {
    fn open_replies<'a>(&self, worker: &'a Worker) -> &'a [String] {
        let replied = self
            .replies
            .get(&worker.id)
            .is_some_and(|asks| Some(asks) == worker.asks.as_ref());
        if worker.state == WorkerState::NeedsYou && !replied {
            &worker.replies
        } else {
            &[]
        }
    }

    fn open_approval<'a>(&self, worker: &'a Worker) -> Option<&'a Approval> {
        worker.approval.as_ref().filter(|approval| {
            worker.state == WorkerState::NeedsYou && !self.approvals.contains(&approval.id)
        })
    }
}

/// A message or a worker, by its id, looks different now and may have another height.
pub struct Redrawn(pub String);

impl EventEmitter<Redrawn> for Exchange {}
impl EventEmitter<Go> for Exchange {}

/// Whether a line shows the message or worker with this id.
pub fn is_about(line: &Line, id: &str) -> bool {
    line.message.id == id || line.work.iter().any(|worker| worker.id == id)
}

impl Exchange {
    pub fn new(client: Client, conversation: Entity<Conversation>, cx: &mut Context<Self>) -> Self {
        Self {
            album: cx.new(|_| Album::new(client.clone())),
            client,
            conversation,
            window_id: uuid::Uuid::new_v4().to_string(),
            theme: Theme::dark(),
            unfolded: HashSet::new(),
            given: Given::default(),
            details: HashMap::new(),
            problems: HashMap::new(),
        }
    }

    fn redrawn(&self, id: &str, cx: &mut Context<Self>) {
        cx.emit(Redrawn(id.to_string()));
    }

    fn fold(&mut self, message: String, cx: &mut Context<Self>) {
        if !self.unfolded.remove(&message) {
            self.unfolded.insert(message.clone());
        }
        self.redrawn(&message, cx);
    }

    /// Asks the home for something off the window's thread, then takes in what came of it.
    fn ask<T: Send + 'static>(
        &self,
        about: String,
        cx: &mut Context<Self>,
        request: impl FnOnce(&Client) -> Result<T, String> + Send + 'static,
        then: impl FnOnce(&mut Self, Result<T, String>) + 'static,
    ) {
        let client = self.client.clone();
        cx.spawn(async move |exchange, cx| {
            let answer = cx
                .background_executor()
                .spawn(async move { request(&client) })
                .await;
            let _ = exchange.update(cx, |exchange, cx| {
                then(exchange, answer);
                exchange.redrawn(&about, cx);
            });
        })
        .detach();
    }

    fn change_message(&mut self, message: String, act: Act, cx: &mut Context<Self>) {
        self.problems.remove(&message);
        self.redrawn(&message, cx);
        let id = message.clone();
        self.ask(
            message.clone(),
            cx,
            move |client| client.change_message(&id, act),
            move |exchange, done| exchange.note(message, done),
        );
    }

    pub fn change_worker(&mut self, worker: String, act: Act, cx: &mut Context<Self>) {
        self.problems.remove(&worker);
        self.redrawn(&worker, cx);
        let id = worker.clone();
        self.ask(
            worker.clone(),
            cx,
            move |client| client.change_worker(&id, act),
            move |exchange, done| exchange.note(worker, done),
        );
    }

    fn note(&mut self, id: String, done: Result<(), String>) {
        if let Err(problem) = done {
            self.problems.insert(id, problem);
        }
    }

    /// Says a short reply to the worker that asked.
    fn reply(&mut self, worker: String, asks: String, words: String, cx: &mut Context<Self>) {
        self.problems.remove(&worker);
        self.given.replies.insert(worker.clone(), asks);
        self.redrawn(&worker, cx);
        let said = Said {
            id: uuid::Uuid::new_v4().to_string(),
            place: worker.clone(),
            text: words,
            files: Vec::new(),
            tz: time_zone(),
        };
        self.ask(
            worker.clone(),
            cx,
            move |client| client.say(&said),
            move |exchange, sent| {
                if sent.is_err() {
                    exchange.given.replies.remove(&worker);
                }
                exchange.note(worker, sent);
            },
        );
    }

    fn look(&mut self, worker: String, approval: String, cx: &mut Context<Self>) {
        self.problems.remove(&approval);
        let shown = self.details.remove(&approval).is_some();
        self.redrawn(&worker, cx);
        if shown {
            return;
        }
        let (from, about) = (worker.clone(), approval.clone());
        self.ask(
            worker,
            cx,
            move |client| client.approval_detail(&from, &about),
            move |exchange, detail| match detail {
                Ok(detail) => {
                    exchange.details.insert(approval, detail_lines(&detail));
                }
                Err(problem) => {
                    exchange.problems.insert(approval, problem);
                }
            },
        );
    }

    /// Only a browser can ask for the home's passkey, so a yes that needs it is given on the home's own page.
    fn say_yes_in_browser(&mut self, worker: String, approval: String, cx: &mut Context<Self>) {
        self.problems.remove(&approval);
        self.redrawn(&worker, cx);
        let client = self.client.clone();
        cx.spawn(async move |exchange, cx| {
            let of = worker.clone();
            let page = cx
                .background_executor()
                .spawn(async move { client.work_page(&of) })
                .await;
            let _ = exchange.update(cx, |exchange, cx| {
                match page {
                    Ok(page) => cx.open_url(&page),
                    Err(problem) => exchange.note(approval, Err(problem)),
                }
                exchange.redrawn(&worker, cx);
            });
        })
        .detach();
    }

    fn decide(&mut self, worker: String, approval: String, yes: bool, cx: &mut Context<Self>) {
        self.problems.remove(&approval);
        self.given.approvals.insert(approval.clone());
        self.redrawn(&worker, cx);
        let (from, about) = (worker.clone(), approval.clone());
        self.ask(
            worker,
            cx,
            move |client| client.decide(&from, &about, yes),
            move |exchange, decided| {
                if decided.is_err() {
                    exchange.given.approvals.remove(&approval);
                }
                exchange.note(approval, decided);
            },
        );
    }
}

/// Draws lines of talk. Made anew for each frame.
pub struct Draw<'a> {
    entity: Entity<Exchange>,
    exchange: &'a Exchange,
    theme: &'a Theme,
    /// The newest answer's first sentence is set large, where there's room for it.
    large: bool,
    /// How wide a line is.
    width: f32,
    cx: &'a App,
}

impl<'a> Draw<'a> {
    pub fn new(entity: &Entity<Exchange>, large: bool, width: f32, cx: &'a App) -> Self {
        let exchange = entity.read(cx);
        Self {
            entity: entity.clone(),
            exchange,
            theme: &exchange.theme,
            large,
            width,
            cx,
        }
    }

    fn on(
        &self,
        act: impl Fn(&mut Exchange, &mut Context<Exchange>) + 'static,
    ) -> impl Fn(&ClickEvent, &mut Window, &mut App) + 'static {
        let exchange = self.entity.clone();
        move |_, _, cx| exchange.update(cx, |exchange, cx| act(exchange, cx))
    }

    fn problem(&self, id: &str) -> Option<AnyElement> {
        self.exchange.problems.get(id).map(|problem| {
            div()
                .id(SharedString::from(format!("problem-{id}")))
                .role(Role::Alert)
                .aria_label(SharedString::from(problem.clone()))
                .text_size(px(13.0))
                .text_color(self.theme.active)
                .child(SharedString::from(problem.clone()))
                .into_any_element()
        })
    }

    /// Something you said.
    pub fn said(&self, line: &Line) -> AnyElement {
        let theme = self.theme;
        let message = &line.message;
        let long = message.text.chars().count() > FOLD_CHARS;
        let folded = long && !self.exchange.unfolded.contains(&message.id);
        let shown: String = if folded {
            let cut: String = message.text.chars().take(FOLD_CHARS * 2 / 3).collect();
            format!("{}…", cut.trim_end())
        } else {
            message.text.clone()
        };
        let id = message.id.clone();
        let bubble = div()
            .max_w(px(COLUMN * 0.8))
            .bg(theme.raised)
            .rounded(px(12.0))
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .children(message.files.iter().map(|file| {
                div()
                    .text_size(px(13.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(theme.ink_2)
                    .child(SharedString::from(file.name.clone()))
            }))
            .when(!shown.is_empty(), |bubble| {
                bubble.child(
                    div()
                        .text_size(px(17.0))
                        .line_height(px(26.0))
                        .child(text!(id = format!("{id}-words"), shown)),
                )
            })
            .when(long, |bubble| {
                bubble.child(
                    div()
                        .id(SharedString::from(format!("{id}-more")))
                        .role(Role::Button)
                        .aria_label(if folded { "Show all" } else { "Show less" })
                        .cursor_pointer()
                        .text_size(px(13.0))
                        .text_color(theme.ink_3)
                        .child(if folded { "more" } else { "less" })
                        .on_click(self.on(move |exchange, cx| exchange.fold(id.clone(), cx))),
                )
            });
        div()
            .flex()
            .flex_col()
            .items_end()
            .child(bubble)
            .children(self.under(line))
            .children(self.problem(&message.id))
            .into_any_element()
    }

    /// How a message of yours is going, and what you can do about it.
    fn under(&self, line: &Line) -> Option<AnyElement> {
        let theme = self.theme;
        let message = &line.message;
        let (words, press, act) = match message.state {
            MessageState::Answering => ("Answering…".to_string(), "Stop", Act::Stop),
            MessageState::Stopped => ("Stopped".to_string(), "Answer it", Act::Again),
            MessageState::Failed => {
                let error = message.error.clone().unwrap_or("Failed".into());
                (error, "Try again", Act::Again)
            }
            _ => return None,
        };
        let id = message.id.clone();
        Some(
            div()
                .flex()
                .items_center()
                .gap(px(16.0))
                .min_h(px(44.0))
                .text_size(px(13.0))
                .text_color(theme.ink_2)
                .child(
                    div()
                        .id(SharedString::from(format!("{id}-state")))
                        .role(Role::Status)
                        .aria_label(SharedString::from(words.clone()))
                        .min_w_0()
                        .child(words),
                )
                .child(small_button(theme, format!("{id}-act"), press).on_click(
                    self.on(move |exchange, cx| exchange.change_message(id.clone(), act, cx)),
                ))
                .into_any_element(),
        )
    }

    /// Something Paper Aero or a worker said.
    pub fn answer(&self, line: &Line) -> AnyElement {
        let theme = self.theme;
        let message = &line.message;
        let finished = message.state != MessageState::Writing;
        let (lead, rest) = if line.newest {
            split_lead(&message.text, finished)
        } else {
            ("", message.text.as_str())
        };
        let id = &message.id;
        let group = SharedString::from(format!("{id}-answer"));
        div()
            .group(group.clone())
            .flex()
            .flex_col()
            .text_color(if line.newest { theme.ink } else { theme.ink_2 })
            .children(self.speaker(line))
            .when(!lead.is_empty(), |column| {
                column.child(self.lead(id, lead, !rest.is_empty()))
            })
            .child(prose::markdown(theme, id, rest))
            .children(self.shown(id, &message.pictures))
            .when(message.state == MessageState::Failed, |column| {
                column.child(
                    div()
                        .mt(px(8.0))
                        .text_size(px(13.0))
                        .text_color(theme.active)
                        .child(message.error.clone().unwrap_or("Failed".into())),
                )
            })
            .when(!line.work.is_empty() && finished, |column| {
                if message.worker.is_some() {
                    column.children(
                        line.work
                            .iter()
                            .map(|worker| self.wants(worker, &message.text)),
                    )
                } else {
                    column.child(div().mt(px(20.0)).child(self.fork(&line.work, false)))
                }
            })
            .when(finished && !message.text.is_empty(), |column| {
                column.child(self.copy(id, &message.text, group))
            })
            .into_any_element()
    }

    /// The photos under an answer.
    pub fn shown(&self, message: &str, pictures: &[Picture]) -> Option<AnyElement> {
        let shown = Shown {
            exchange: &self.entity,
            theme: self.theme,
            of: message,
            pictures,
            cx: self.cx,
        };
        (!pictures.is_empty()).then(|| shown.in_answer(self.width))
    }

    /// The worker that is talking, or what its words are about once it said more further down.
    fn speaker(&self, line: &Line) -> Option<AnyElement> {
        line.message.worker.as_ref()?;
        let name = if !line.work.is_empty() {
            self.fork(&line.work, true)
        } else {
            div()
                .text_size(px(13.0))
                .font_weight(FontWeight::BOLD)
                .text_color(self.theme.ink_2)
                .child(line.message.subject.clone()?)
                .into_any_element()
        };
        Some(div().mb(px(10.0)).child(name).into_any_element())
    }

    fn lead(&self, id: &str, lead: &str, more: bool) -> AnyElement {
        div()
            .map(|words| {
                if self.large {
                    words
                        .font_family(LIGHT)
                        .text_size(px(27.0))
                        .line_height(px(35.0))
                } else {
                    words.text_size(px(17.0)).line_height(px(26.0))
                }
            })
            .when(more, |words| words.mb(px(16.0)))
            .children(
                markdown::parse(lead)
                    .into_iter()
                    .next()
                    .map(|block| match block {
                        Block::Paragraph(text) => {
                            prose::rich(self.theme, format!("{id}-lead"), text)
                        }
                        _ => lead.to_string().into_any_element(),
                    }),
            )
            .into_any_element()
    }

    /// What the worker that just spoke needs from you.
    fn wants(&self, worker: &Worker, said: &str) -> AnyElement {
        let asks = self
            .exchange
            .given
            .open_approval(worker)
            .filter(|approval| approval.question != said)
            .map(|approval| approval.question.clone());
        div()
            .flex()
            .flex_col()
            .children(self.replies(worker))
            .when_some(asks, |column, asks| {
                column.child(
                    div()
                        .mt(px(18.0))
                        .mb(px(2.0))
                        .text_color(self.theme.accent)
                        .child(SharedString::from(asks)),
                )
            })
            .children(self.approval(worker))
            .into_any_element()
    }

    fn copy(&self, id: &str, text: &str, group: SharedString) -> AnyElement {
        let theme = self.theme;
        let text = text.to_string();
        div()
            .id(SharedString::from(format!("{id}-copy")))
            .role(Role::Button)
            .aria_label("Copy this answer")
            .mt(px(8.0))
            .cursor_pointer()
            .text_size(px(13.0))
            // Without a pointer nothing would ever bring it out.
            .text_color(if cfg!(target_os = "ios") {
                theme.ink_3
            } else {
                gpui::transparent_black()
            })
            .group_hover(group, |copy| copy.text_color(theme.ink_3))
            .hover(|copy| copy.text_color(theme.ink))
            .child("Copy")
            .on_click(move |_, _, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
            })
            .into_any_element()
    }

    /// Work that left the conversation: a line from the answer to each worker, which opens its
    /// page. `speaking` is a worker's own words, where its name stands above them with no line to
    /// it.
    fn fork(&self, work: &[Worker], speaking: bool) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .children(work.iter().enumerate().map(|(index, worker)| {
                div()
                    .flex()
                    .gap(px(12.0))
                    .child(self.rail(worker, !speaking, !speaking && index + 1 < work.len()))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .pb(px(if speaking { 0.0 } else { 14.0 }))
                            .child(self.branch(worker, speaking))
                            .when(!speaking, |column| {
                                column
                                    .children(self.replies(worker))
                                    .children(self.approval(worker))
                            }),
                    )
            }))
            .into_any_element()
    }

    /// The line down to a worker's dot, and on to the next one.
    fn rail(&self, worker: &Worker, above: bool, below: bool) -> AnyElement {
        let theme = self.theme;
        let node = div()
            .size(px(14.0))
            .rounded_full()
            .border(px(3.0))
            .map(|node| match worker.state {
                WorkerState::NeedsYou | WorkerState::Failed => {
                    node.border_color(theme.accent_fill).bg(theme.accent_fill)
                }
                WorkerState::Done | WorkerState::Stopped => {
                    node.border_color(theme.ink).bg(theme.ink)
                }
                _ => node.border_color(theme.ink).bg(theme.base),
            });
        div()
            .w(px(14.0))
            .flex_none()
            .flex()
            .flex_col()
            .items_center()
            .child(
                div()
                    .w(px(3.0))
                    .h(px(4.0))
                    .when(above, |rail| rail.bg(theme.ink)),
            )
            .child(node)
            .child(
                div()
                    .w(px(3.0))
                    .flex_1()
                    .when(below, |rail| rail.bg(theme.ink)),
            )
            .into_any_element()
    }

    /// A worker's title and how it is going.
    fn branch(&self, worker: &Worker, speaking: bool) -> AnyElement {
        let theme = self.theme;
        let wants_you = matches!(worker.state, WorkerState::NeedsYou | WorkerState::Failed);
        let words = match (&worker.asks, speaking) {
            (Some(asks), false) => asks.clone(),
            _ => describe(worker),
        };
        let id = worker.id.clone();
        let group = SharedString::from(format!("branch-{id}"));
        div()
            .id(group.clone())
            .group(group.clone())
            .role(Role::Link)
            .aria_label(SharedString::from(format!("{}. {words}", worker.title)))
            .cursor_pointer()
            .flex()
            .items_start()
            .gap(px(12.0))
            .on_click(self.on(move |_, cx| cx.emit(Go::Page(Page::Work(id.clone())))))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .text_size(px(16.0))
                            .line_height(px(22.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(theme.ink)
                            .group_hover(group.clone(), |title| title.underline())
                            .child(SharedString::from(worker.title.clone())),
                    )
                    .child(
                        div()
                            .text_size(px(13.0))
                            .line_height(px(18.0))
                            .text_color(if wants_you { theme.accent } else { theme.ink_2 })
                            .child(SharedString::from(words)),
                    ),
            )
            .child(
                div()
                    .flex_none()
                    .text_size(px(20.0))
                    .line_height(px(22.0))
                    .text_color(theme.ink_2)
                    .group_hover(group, |more| more.text_color(theme.ink))
                    .child("›"),
            )
            .into_any_element()
    }

    /// Short answers to a worker's question. What you press is said to that worker.
    pub fn replies(&self, worker: &Worker) -> Option<AnyElement> {
        let replies = self.exchange.given.open_replies(worker);
        let problem = self.problem(&worker.id);
        if replies.is_empty() && problem.is_none() {
            return None;
        }
        let asks = worker.asks.clone().unwrap_or_default();
        Some(
            div()
                .id(SharedString::from(format!("replies-{}", worker.id)))
                .role(Role::Group)
                .aria_label(SharedString::from(format!("Answer {}", worker.title)))
                .flex()
                .flex_wrap()
                .gap_x(px(28.0))
                .children(replies.iter().enumerate().map(|(index, reply)| {
                    let (id, asks, words) = (worker.id.clone(), asks.clone(), reply.clone());
                    self.choice(format!("reply-{}-{index}", worker.id), reply, index == 0)
                        .on_click(self.on(move |exchange, cx| {
                            exchange.reply(id.clone(), asks.clone(), words.clone(), cx)
                        }))
                }))
                .children(problem)
                .into_any_element(),
        )
    }

    fn choice(&self, id: String, words: &str, first: bool) -> gpui::Stateful<gpui::Div> {
        let theme = self.theme;
        div()
            .id(SharedString::from(id))
            .role(Role::Button)
            .aria_label(SharedString::from(words.to_string()))
            .min_h(px(44.0))
            .flex()
            .items_center()
            .cursor_pointer()
            .text_size(px(16.0))
            .font_weight(FontWeight::BOLD)
            .text_color(if first { theme.accent } else { theme.ink_2 })
            .hover(|choice| choice.text_color(theme.ink))
            .child(SharedString::from(words.to_string()))
    }

    /// Something a worker may only do when you say so, with exactly what would happen.
    pub fn approval(&self, worker: &Worker) -> Option<AnyElement> {
        let theme = self.theme;
        let approval = self.exchange.given.open_approval(worker)?;
        let detail = self.exchange.details.get(&approval.id);
        let look = if detail.is_some() {
            "Hide the details"
        } else {
            "Show the details"
        };
        let in_browser = approval.confirm;
        let decide = |yes: bool| {
            let (worker, approval) = (worker.id.clone(), approval.id.clone());
            self.on(move |exchange, cx| match yes && in_browser {
                true => exchange.say_yes_in_browser(worker.clone(), approval.clone(), cx),
                false => exchange.decide(worker.clone(), approval.clone(), yes, cx),
            })
        };
        let key = |index: usize| format!("approval-{}-{index}", approval.id);
        let (from, about) = (worker.id.clone(), approval.id.clone());
        Some(
            div()
                .id(SharedString::from(format!("approval-{}", approval.id)))
                .role(Role::Group)
                .aria_label(SharedString::from(format!("Asked by {}", worker.title)))
                .flex()
                .flex_col()
                .children(approval.mind.iter().map(|mind| {
                    div()
                        .mb(px(4.0))
                        .text_size(px(15.0))
                        .line_height(px(22.0))
                        .text_color(theme.ink_2)
                        .child(SharedString::from(mind.clone()))
                }))
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_x(px(28.0))
                        .child(
                            self.choice(key(0), &approval.yes, true)
                                .on_click(decide(true)),
                        )
                        .child(
                            self.choice(key(1), &approval.no, false)
                                .on_click(decide(false)),
                        )
                        .child(
                            self.choice(key(2), look, false)
                                .aria_expanded(detail.is_some())
                                .on_click(self.on(move |exchange, cx| {
                                    exchange.look(from.clone(), about.clone(), cx)
                                })),
                        ),
                )
                .children(in_browser.then(|| {
                    div()
                        .mb(px(4.0))
                        .text_size(px(15.0))
                        .line_height(px(22.0))
                        .text_color(theme.ink_2)
                        .child("You say yes in your browser, with your passkey.")
                }))
                .children(detail.map(|lines| self.detail(&approval.id, lines)))
                .children(self.problem(&approval.id))
                .into_any_element(),
        )
    }

    fn detail(&self, approval: &str, lines: &[(DetailKind, String)]) -> AnyElement {
        div()
            .id(SharedString::from(format!("detail-{approval}")))
            .aria_label("Exactly what would happen")
            .mt(px(8.0))
            .mb(px(12.0))
            .py(px(14.0))
            .max_h(px(560.0))
            .overflow_scroll()
            .rounded(px(12.0))
            .bg(self.theme.raised)
            .font_family(MONO)
            .text_size(px(13.0))
            .line_height(px(20.0))
            .children(
                lines
                    .iter()
                    .map(|(kind, text)| self.detail_line(*kind, text)),
            )
            .into_any_element()
    }

    fn detail_line(&self, kind: DetailKind, text: &str) -> AnyElement {
        let theme = self.theme;
        let colour = match kind {
            DetailKind::Added | DetailKind::File => theme.ink,
            DetailKind::Gone | DetailKind::Place => theme.ink_3,
            DetailKind::Plain => theme.ink_2,
        };
        let edge = match kind {
            DetailKind::Added => theme.accent_fill,
            _ => gpui::transparent_black(),
        };
        // An empty line would have no height.
        let text = if text.is_empty() { " " } else { text };
        div()
            .px(px(16.0))
            .border_l(px(3.0))
            .border_color(edge)
            .whitespace_nowrap()
            .text_color(colour)
            .when(kind == DetailKind::File, |line| {
                line.font_weight(FontWeight::BOLD)
            })
            .when(kind == DetailKind::Gone, |line| line.line_through())
            .child(SharedString::from(text.to_string()))
            .into_any_element()
    }
}

/// A button in small bold words, like Stop.
pub fn small_button(theme: &Theme, id: String, words: &'static str) -> gpui::Stateful<gpui::Div> {
    let ink_2 = theme.ink_2;
    div()
        .id(SharedString::from(id))
        .role(Role::Button)
        .aria_label(words)
        .flex_none()
        .min_h(px(44.0))
        .flex()
        .items_center()
        .cursor_pointer()
        .text_size(px(13.0))
        .font_weight(FontWeight::BOLD)
        .text_color(theme.ink)
        .hover(move |button| button.text_color(ink_2))
        .child(words)
}

/// How wide the column is in something this wide.
pub fn column_in(width: Pixels) -> f32 {
    (f32::from(width) - 48.0).min(COLUMN)
}

/// A line's place in the list: one column in the middle, tinted for a moment when you were taken
/// to it.
pub fn in_column(theme: &Theme, marked: bool, body: AnyElement) -> gpui::Div {
    div().w_full().flex().justify_center().px(px(24.0)).child(
        div()
            .relative()
            .w_full()
            .max_w(px(COLUMN))
            .when(marked, |column| {
                column.child(
                    div()
                        .absolute()
                        .inset(px(-10.0))
                        .rounded(px(14.0))
                        .bg(theme.accent.opacity(0.16)),
                )
            })
            .child(body),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answered_question_goes_away_until_the_next_one() {
        let mut worker: Worker = serde_json::from_str(
            r#"{"id":"w","rev":1,"title":"Speed test","question":"q","state":"needs_you","doing":"",
            "asks":"When?","replies":["Tonight"],"error":null,
            "approval":{"id":"a","question":"May I?","yes":"Yes","no":"No"}}"#,
        )
        .unwrap();
        let mut given = Given::default();
        assert_eq!(given.open_replies(&worker), ["Tonight"]);
        assert!(given.open_approval(&worker).is_some());

        given.replies.insert("w".into(), "When?".into());
        given.approvals.insert("a".into());
        assert!(given.open_replies(&worker).is_empty());
        assert!(given.open_approval(&worker).is_none());

        worker.asks = Some("How long?".into());
        assert_eq!(given.open_replies(&worker), ["Tonight"]);
        worker.state = WorkerState::Working;
        assert!(given.open_replies(&worker).is_empty());
    }
}
