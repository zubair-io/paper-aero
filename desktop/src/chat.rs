//! The main conversation window: everything said so far, kept live from the home.
use crate::composer::Composer;
use crate::conversation::{
    Conversation, DetailKind, Line, Taken, describe, detail_lines, split_lead,
};
use crate::home::{self, Author, Client, Event, MAIN, MessageState, Resync, Worker, WorkerState};
use crate::markdown::{self, Block, Mark, Text};
use crate::theme::{LIGHT, MONO, SANS, Theme};
use futures::StreamExt;
use gpui::{
    AnyElement, App, Bounds, ClipboardItem, Context, Entity, Focusable, FollowMode, FontStyle,
    FontWeight, HighlightStyle, InteractiveText, IntoElement, ListAlignment, ListState,
    ParentElement, Pixels, Render, Role, SharedString, StrikethroughStyle, Styled, StyledText,
    UnderlineStyle, Window, canvas, div, list, prelude::*, px,
};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::mpsc;

/// Your own words longer than this fold, as they do in the web app.
const FOLD_CHARS: usize = 600;
const COLUMN: f32 = 760.0;

#[derive(Clone, Debug, PartialEq)]
enum Status {
    Connecting,
    Live,
    Offline,
    NeedsSignIn,
    Failed(String),
}

pub struct Chat {
    theme: Theme,
    address: String,
    conversation: Conversation,
    lines: Vec<Line>,
    list: ListState,
    status: Status,
    resync: mpsc::Sender<Resync>,
    unfolded: HashSet<String>,
    composer: Entity<Composer>,
    seen: Rc<RefCell<Seen>>,
    client: Client,
    /// Approvals answered here, which go away before the home says so.
    answered: HashSet<String>,
    /// Each approval's detail, by approval id, while it is shown.
    details: HashMap<String, Vec<(DetailKind, String)>>,
    /// What went wrong with an approval, by approval id.
    problems: HashMap<String, String>,
}

/// Where the list and its lines were painted last frame. GPUI's `item_is_above_viewport`
/// can't be used: with bottom alignment at rest the logical scroll top sits past the last
/// item, so every line reads as above the viewport.
#[derive(Default)]
struct Seen {
    viewport: Option<Bounds<Pixels>>,
    /// Lines placed in the frame being painted.
    placing: HashMap<usize, Bounds<Pixels>>,
    /// Lines of the last whole frame.
    placed: HashMap<usize, Bounds<Pixels>>,
    painted: bool,
}

impl Chat {
    pub fn new(address: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let window_id = uuid::Uuid::new_v4().to_string();
        let client = Client::new(&address);
        let composer = cx.new(|cx| Composer::new(client.clone(), window_id, cx));
        let focus = composer.read(cx).focus_handle(cx);
        window.focus(&focus, cx);
        let (events, mut incoming) = futures::channel::mpsc::unbounded();
        let (resync, resyncs) = mpsc::channel();
        home::follow(address.clone(), events, resyncs);
        cx.spawn(async move |chat, cx| {
            while let Some(event) = incoming.next().await {
                if chat.update(cx, |chat, cx| chat.take(event, cx)).is_err() {
                    break;
                }
            }
        })
        .detach();
        let list = ListState::new(0, ListAlignment::Bottom, px(800.0)).measure_all();
        list.set_follow_mode(FollowMode::Tail);
        Self {
            theme: Theme::dark(),
            address,
            conversation: Conversation::default(),
            lines: Vec::new(),
            list,
            status: Status::Connecting,
            resync,
            unfolded: HashSet::new(),
            seen: Rc::default(),
            composer,
            client,
            answered: HashSet::new(),
            details: HashMap::new(),
            problems: HashMap::new(),
        }
    }

    fn take(&mut self, event: Event, cx: &mut Context<Self>) {
        match event {
            Event::Opened(opened) => {
                let draft = opened.draft.clone();
                self.composer.update(cx, |composer, cx| {
                    composer.take_draft(&draft.text, &draft.files, draft.rev, "", cx)
                });
                self.conversation.open(opened);
                self.lines = self.conversation.lines();
                self.list.reset(self.lines.len());
                self.list.scroll_to_end();
                self.status = Status::Live;
            }
            Event::Update(home::Update::Draft { draft, device }) => {
                if draft.place == MAIN {
                    self.composer.update(cx, |composer, cx| {
                        composer.take_draft(&draft.text, &draft.files, draft.rev, &device, cx)
                    });
                }
            }
            Event::Update(update) => {
                let now = matches!(update, home::Update::Now { .. });
                match self.conversation.take(update) {
                    Taken::Changed => self.refresh(),
                    Taken::Unchanged => {}
                    Taken::Behind(rev) => {
                        let _ = self.resync.send(Resync(rev));
                    }
                }
                if now {
                    self.status = Status::Live;
                }
            }
            Event::Lost => self.status = Status::Offline,
            Event::NeedsSignIn => self.status = Status::NeedsSignIn,
            Event::Failed(error) => self.status = Status::Failed(error),
        }
        cx.notify();
    }

    /// Redraws only from the first line that changed.
    fn refresh(&mut self) {
        let lines = self.conversation.lines();
        let first = self
            .lines
            .iter()
            .zip(&lines)
            .position(|(old, new)| old != new)
            .unwrap_or(self.lines.len().min(lines.len()));
        if first < self.lines.len() || first < lines.len() {
            self.list
                .splice(first..self.lines.len(), lines.len() - first);
        }
        self.lines = lines;
    }

    fn status_words(&self) -> Option<String> {
        match &self.status {
            Status::Live => None,
            Status::Connecting => Some(format!("Connecting to {}", self.address)),
            Status::Offline => Some("Offline. Trying again.".into()),
            Status::NeedsSignIn => Some(format!(
                "{} asks for a passkey. This app can only open a home that runs on this computer for now.",
                self.address
            )),
            Status::Failed(error) => Some(format!(
                "Can't reach {}. Trying again. ({error})",
                self.address
            )),
        }
    }

    /// Work still going whose line you can't see. It is listed above the box instead.
    fn out_of_sight(&self) -> Vec<Worker> {
        let mut seen = self.seen.borrow_mut();
        if std::mem::take(&mut seen.painted) {
            seen.placed = std::mem::take(&mut seen.placing);
        }
        let viewport = seen.viewport;
        let seen = &seen.placed;
        let in_sight: HashSet<&str> = self
            .lines
            .iter()
            .enumerate()
            .filter(|(index, _)| {
                matches!((viewport, seen.get(index)), (Some(viewport), Some(line))
                    if line.bottom() > viewport.top() && line.top() < viewport.bottom())
            })
            .flat_map(|(_, line)| line.work.iter().map(|w| w.id.as_str()))
            .collect();
        self.conversation
            .busy()
            .into_iter()
            .filter(|w| !in_sight.contains(w.id.as_str()))
            .collect()
    }

    fn render_going(&self, going: Vec<Worker>) -> AnyElement {
        let theme = &self.theme;
        div()
            .id("going")
            .role(Role::List)
            .aria_label("Work going on")
            .flex()
            .flex_col()
            .gap(px(6.0))
            .pb(px(10.0))
            .px(px(18.0))
            .children(going.into_iter().map(|worker| {
                let asks = worker.state == WorkerState::NeedsYou;
                let words = worker.asks.clone().unwrap_or_else(|| describe(&worker));
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .text_size(px(13.0))
                    .child(div().size(px(8.0)).rounded_full().bg(if asks {
                        theme.accent_fill
                    } else {
                        theme.ink_3
                    }))
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .text_color(theme.ink)
                            .child(SharedString::from(worker.title)),
                    )
                    .child(
                        div()
                            .flex_1()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .text_color(if asks { theme.accent } else { theme.ink_2 })
                            .child(SharedString::from(words)),
                    )
            }))
            .into_any_element()
    }

    fn render_line(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let Some(line) = self.lines.get(index) else {
            return div().into_any_element();
        };
        let body = match line.message.author {
            Author::Me => self.render_yours(line, cx),
            Author::Chat | Author::Main => self.render_answer(line, cx),
        };
        let seen = self.seen.clone();
        div()
            .relative()
            .w_full()
            .flex()
            .justify_center()
            .px(px(24.0))
            .pb(px(28.0))
            .child(div().w_full().max_w(px(COLUMN)).child(body))
            .child(
                canvas(
                    move |bounds, _, _| {
                        seen.borrow_mut().placing.insert(index, bounds);
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full(),
            )
            .into_any_element()
    }

    fn render_yours(&self, line: &Line, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let message = &line.message;
        let long = message.text.chars().count() > FOLD_CHARS;
        let folded = long && !self.unfolded.contains(&message.id);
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
                bubble.child(div().text_size(px(17.0)).line_height(px(26.0)).child(shown))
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
                        .on_click(cx.listener(move |chat, _, _, cx| {
                            if !chat.unfolded.remove(&id) {
                                chat.unfolded.insert(id.clone());
                            }
                            chat.refresh_line(&id);
                            cx.notify();
                        })),
                )
            });
        let under = match message.state {
            MessageState::Answering => Some("Answering…".to_string()),
            MessageState::Stopped => Some("Stopped".into()),
            MessageState::Failed => Some(message.error.clone().unwrap_or("Failed".into())),
            MessageState::Sending => Some("Sending…".into()),
            _ => None,
        };
        div()
            .flex()
            .flex_col()
            .items_end()
            .gap(px(6.0))
            .child(bubble)
            .when_some(under, |column, under| {
                column.child(
                    div()
                        .text_size(px(13.0))
                        .text_color(theme.ink_3)
                        .child(under),
                )
            })
            .into_any_element()
    }

    fn refresh_worker(&self, worker: &str) {
        for (index, line) in self.lines.iter().enumerate() {
            if line.work.iter().any(|w| w.id == worker) {
                self.list.remeasure_items(index..index + 1);
            }
        }
    }

    fn look(&mut self, worker: String, approval: String, cx: &mut Context<Self>) {
        if self.details.remove(&approval).is_some() {
            self.refresh_worker(&worker);
            cx.notify();
            return;
        }
        self.problems.remove(&approval);
        let client = self.client.clone();
        cx.spawn(async move |chat, cx| {
            let (from, about) = (worker.clone(), approval.clone());
            let detail = cx
                .background_executor()
                .spawn(async move { client.approval_detail(&from, &about) })
                .await;
            let _ = chat.update(cx, |chat, cx| {
                match detail {
                    Ok(detail) => {
                        chat.details.insert(approval, detail_lines(&detail));
                    }
                    Err(problem) => {
                        chat.problems.insert(approval, problem);
                    }
                }
                chat.refresh_worker(&worker);
                cx.notify();
            });
        })
        .detach();
    }

    fn decide(&mut self, worker: String, approval: String, yes: bool, cx: &mut Context<Self>) {
        self.problems.remove(&approval);
        self.answered.insert(approval.clone());
        self.refresh_worker(&worker);
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |chat, cx| {
            let (from, about) = (worker.clone(), approval.clone());
            let decided = cx
                .background_executor()
                .spawn(async move { client.decide(&from, &about, yes) })
                .await;
            if let Err(problem) = decided {
                let _ = chat.update(cx, |chat, cx| {
                    chat.answered.remove(&approval);
                    chat.problems.insert(approval, problem);
                    chat.refresh_worker(&worker);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn render_approval(&self, worker: &Worker, cx: &mut Context<Self>) -> Option<AnyElement> {
        let theme = &self.theme;
        let approval = worker.approval.as_ref().filter(|approval| {
            worker.state == WorkerState::NeedsYou && !self.answered.contains(&approval.id)
        })?;
        let detail = self.details.get(&approval.id);
        let answer = |label: &str, index: usize, yes: Option<bool>, cx: &mut Context<Self>| {
            let (worker, approval) = (worker.id.clone(), approval.id.clone());
            div()
                .id(SharedString::from(format!("approval-{approval}-{index}")))
                .role(Role::Button)
                .min_h(px(44.0))
                .flex()
                .items_center()
                .cursor_pointer()
                .text_size(px(16.0))
                .font_weight(FontWeight::BOLD)
                .text_color(if yes == Some(true) {
                    theme.accent
                } else {
                    theme.ink_2
                })
                .hover(|button| button.text_color(theme.ink))
                .child(SharedString::from(label.to_string()))
                .on_click(cx.listener(move |chat, _, _, cx| match yes {
                    Some(yes) => chat.decide(worker.clone(), approval.clone(), yes, cx),
                    None => chat.look(worker.clone(), approval.clone(), cx),
                }))
        };
        let look = if detail.is_some() {
            "Hide the details"
        } else {
            "Show the details"
        };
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
                        .child(answer(&approval.yes, 0, Some(true), cx))
                        .child(answer(&approval.no, 1, Some(false), cx))
                        .child(answer(look, 2, None, cx)),
                )
                .when_some(detail, |card, lines| {
                    card.child(
                        div()
                            .id(SharedString::from(format!("detail-{}", approval.id)))
                            .aria_label("Exactly what would happen")
                            .mt(px(8.0))
                            .mb(px(12.0))
                            .py(px(14.0))
                            .max_h(px(560.0))
                            .overflow_scroll()
                            .rounded(px(12.0))
                            .bg(theme.raised)
                            .font_family(MONO)
                            .text_size(px(13.0))
                            .line_height(px(20.0))
                            .children(lines.iter().map(|(kind, text)| {
                                let (colour, border) = match kind {
                                    DetailKind::Added => (theme.ink, theme.accent_fill),
                                    DetailKind::Gone | DetailKind::Place => {
                                        (theme.ink_3, gpui::transparent_black())
                                    }
                                    DetailKind::File | DetailKind::Plain => {
                                        (theme.ink_2, gpui::transparent_black())
                                    }
                                };
                                let colour = if *kind == DetailKind::File {
                                    theme.ink
                                } else {
                                    colour
                                };
                                div()
                                    .px(px(16.0))
                                    .border_l(px(3.0))
                                    .border_color(border)
                                    .whitespace_nowrap()
                                    .text_color(colour)
                                    .when(*kind == DetailKind::File, |line| {
                                        line.font_weight(FontWeight::BOLD)
                                    })
                                    .when(*kind == DetailKind::Gone, |line| line.line_through())
                                    .child(SharedString::from(if text.is_empty() {
                                        " ".to_string()
                                    } else {
                                        text.clone()
                                    }))
                            })),
                    )
                })
                .when_some(self.problems.get(&approval.id), |card, problem| {
                    card.child(
                        div()
                            .id(SharedString::from(format!("problem-{}", approval.id)))
                            .role(Role::Alert)
                            .text_size(px(13.0))
                            .text_color(theme.active)
                            .child(SharedString::from(problem.clone())),
                    )
                })
                .into_any_element(),
        )
    }

    fn refresh_line(&mut self, id: &str) {
        if let Some(index) = self.lines.iter().position(|line| line.message.id == id) {
            self.list.remeasure_items(index..index + 1);
        }
    }

    fn render_answer(&self, line: &Line, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let message = &line.message;
        let finished = message.state != MessageState::Writing;
        let (lead, rest) = if line.newest {
            split_lead(&message.text, finished)
        } else {
            ("", message.text.as_str())
        };
        let ink = if line.newest { theme.ink } else { theme.ink_2 };
        let text = message.text.clone();
        let id = message.id.clone();
        let group = SharedString::from(format!("{id}-answer"));
        div()
            .group(group.clone())
            .flex()
            .flex_col()
            .text_color(ink)
            .when(message.worker.is_some(), |column| {
                if line.work.is_empty() {
                    column.when_some(message.subject.clone(), |column, subject| {
                        column.child(
                            div()
                                .mb(px(10.0))
                                .text_size(px(13.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(theme.ink_2)
                                .child(subject),
                        )
                    })
                } else {
                    column.child(
                        div()
                            .mb(px(10.0))
                            .child(self.render_fork(&line.work, true, cx)),
                    )
                }
            })
            .when(!lead.is_empty(), |column| {
                column.child(
                    div()
                        .font_family(LIGHT)
                        .text_size(px(27.0))
                        .line_height(px(35.0))
                        .when(!rest.is_empty(), |lead| lead.mb(px(16.0)))
                        .children(markdown::parse(lead).into_iter().next().map(
                            |block| match block {
                                Block::Paragraph(text) => self.rich(format!("{id}-lead"), text),
                                _ => lead.to_string().into_any_element(),
                            },
                        )),
                )
            })
            .child(self.render_markdown(&id, rest))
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
                    column.children(line.work.iter().map(|worker| {
                        let asks = worker
                            .approval
                            .as_ref()
                            .filter(|approval| approval.question != message.text)
                            .map(|approval| approval.question.clone());
                        div()
                            .flex()
                            .flex_col()
                            .child(self.render_replies(worker, cx))
                            .when_some(asks, |column, asks| {
                                column.child(
                                    div()
                                        .mt(px(18.0))
                                        .mb(px(2.0))
                                        .text_color(theme.accent)
                                        .child(SharedString::from(asks)),
                                )
                            })
                            .children(self.render_approval(worker, cx))
                    }))
                } else {
                    column.child(
                        div()
                            .mt(px(20.0))
                            .child(self.render_fork(&line.work, false, cx)),
                    )
                }
            })
            .when(finished && !text.is_empty(), |column| {
                column.child(
                    div()
                        .id(SharedString::from(format!("{id}-copy")))
                        .role(Role::Button)
                        .aria_label("Copy this answer")
                        .mt(px(8.0))
                        .cursor_pointer()
                        .text_size(px(13.0))
                        .text_color(gpui::transparent_black())
                        .group_hover(group, |copy| copy.text_color(theme.ink_3))
                        .hover(|copy| copy.text_color(theme.ink))
                        .child("Copy")
                        .on_click(cx.listener(move |_, _, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
                        })),
                )
            })
            .into_any_element()
    }

    /// Work that left the conversation: a line from the answer to each worker. `speaking` is a
    /// worker's own words, where its name stands above them with no line to it.
    fn render_fork(&self, work: &[Worker], speaking: bool, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let count = work.len();
        div()
            .flex()
            .flex_col()
            .children(work.iter().enumerate().map(|(index, worker)| {
                let wants_you = matches!(worker.state, WorkerState::NeedsYou | WorkerState::Failed);
                let words = match (&worker.asks, speaking) {
                    (Some(asks), false) => asks.clone(),
                    _ => describe(worker),
                };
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
                let rail = div()
                    .w(px(14.0))
                    .flex_none()
                    .flex()
                    .flex_col()
                    .items_center()
                    .child(
                        div()
                            .w(px(3.0))
                            .h(px(4.0))
                            .when(!speaking, |rail| rail.bg(theme.ink)),
                    )
                    .child(node)
                    .child(
                        div()
                            .w(px(3.0))
                            .flex_1()
                            .when(!speaking && index + 1 < count, |rail| rail.bg(theme.ink)),
                    );
                div()
                    .flex()
                    .gap(px(12.0))
                    .child(rail)
                    .child(
                        div()
                            .flex_1()
                            .flex()
                            .flex_col()
                            .pb(px(if speaking { 0.0 } else { 14.0 }))
                            .child(
                                div()
                                    .text_size(px(16.0))
                                    .line_height(px(22.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(theme.ink)
                                    .child(SharedString::from(worker.title.clone())),
                            )
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .line_height(px(18.0))
                                    .text_color(if wants_you { theme.accent } else { theme.ink_2 })
                                    .child(SharedString::from(words)),
                            )
                            .when(!speaking, |column| {
                                column
                                    .child(self.render_replies(worker, cx))
                                    .children(self.render_approval(worker, cx))
                            }),
                    )
                    .into_any_element()
            }))
            .into_any_element()
    }

    /// Short answers to a worker's question. What you press is said to that worker.
    fn render_replies(&self, worker: &Worker, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let open = worker.state == WorkerState::NeedsYou && !worker.replies.is_empty();
        div()
            .id(SharedString::from(format!("replies-{}", worker.id)))
            .role(Role::Group)
            .aria_label(SharedString::from(format!("Answer {}", worker.title)))
            .flex()
            .flex_wrap()
            .gap_x(px(28.0))
            .when(open, |row| {
                row.children(worker.replies.iter().enumerate().map(|(index, reply)| {
                    let (id, words) = (worker.id.clone(), reply.clone());
                    div()
                        .id(SharedString::from(format!("reply-{}-{index}", worker.id)))
                        .role(Role::Button)
                        .min_h(px(44.0))
                        .flex()
                        .items_center()
                        .cursor_pointer()
                        .text_size(px(16.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(if index == 0 {
                            theme.accent
                        } else {
                            theme.ink_2
                        })
                        .hover(|reply| reply.text_color(theme.ink))
                        .child(SharedString::from(reply.clone()))
                        .on_click(cx.listener(move |chat, _, _, cx| {
                            chat.composer
                                .update(cx, |composer, cx| composer.reply(&id, &words, cx));
                        }))
                }))
            })
            .into_any_element()
    }

    fn render_markdown(&self, id: &str, text: &str) -> AnyElement {
        let theme = &self.theme;
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .text_size(px(17.0))
            .line_height(px(26.0))
            .children(
                markdown::parse(text)
                    .into_iter()
                    .enumerate()
                    .map(|(index, block)| {
                        let key = format!("{id}-{index}");
                        match block {
                            Block::Paragraph(text) => self.rich(key, text).into_any_element(),
                            Block::Heading(text) => div()
                                .mt(px(8.0))
                                .text_size(px(20.0))
                                .line_height(px(26.0))
                                .child(self.rich(key, text))
                                .into_any_element(),
                            Block::Item {
                                depth,
                                number,
                                text,
                            } => div()
                                .flex()
                                .pl(px(depth as f32 * 20.0))
                                .gap(px(8.0))
                                .child(
                                    div()
                                        .flex_none()
                                        .min_w(px(16.0))
                                        .text_color(theme.ink_3)
                                        .child(number.map_or("•".to_string(), |n| format!("{n}."))),
                                )
                                .child(div().flex_1().child(self.rich(key, text)))
                                .into_any_element(),
                            Block::Quote(text) => div()
                                .pl(px(14.0))
                                .border_l_2()
                                .border_color(theme.line)
                                .text_color(theme.ink_2)
                                .child(self.rich(key, text))
                                .into_any_element(),
                            Block::Code(code) => div()
                                .bg(theme.raised)
                                .rounded(px(8.0))
                                .p(px(12.0))
                                .font_family(MONO)
                                .text_size(px(13.0))
                                .line_height(px(19.0))
                                .text_color(theme.ink)
                                .child(code)
                                .into_any_element(),
                            Block::Rule => div().h(px(1.0)).bg(theme.line).into_any_element(),
                        }
                    }),
            )
            .into_any_element()
    }

    fn rich(&self, key: String, text: Text) -> AnyElement {
        let theme = &self.theme;
        let highlights: Vec<_> = text
            .marks
            .iter()
            .map(|(range, mark)| {
                let style = match mark {
                    Mark::Strong => HighlightStyle {
                        font_weight: Some(FontWeight::BOLD),
                        ..Default::default()
                    },
                    Mark::Emphasis => HighlightStyle {
                        font_style: Some(FontStyle::Italic),
                        ..Default::default()
                    },
                    Mark::Code => HighlightStyle {
                        background_color: Some(theme.raised),
                        ..Default::default()
                    },
                    Mark::Strike => HighlightStyle {
                        strikethrough: Some(StrikethroughStyle {
                            thickness: px(1.0),
                            color: None,
                        }),
                        ..Default::default()
                    },
                    Mark::Link(_) => HighlightStyle {
                        underline: Some(UnderlineStyle {
                            thickness: px(1.0),
                            color: Some(theme.ink_3),
                            wavy: false,
                        }),
                        ..Default::default()
                    },
                };
                (range.clone(), style)
            })
            .collect();
        let links: Vec<(std::ops::Range<usize>, String)> = text
            .marks
            .iter()
            .filter_map(|(range, mark)| match mark {
                Mark::Link(index) => text
                    .links
                    .get(*index)
                    .map(|url| (range.clone(), url.clone())),
                _ => None,
            })
            .collect();
        let styled = StyledText::new(text.text).with_highlights(highlights);
        if links.is_empty() {
            return styled.into_any_element();
        }
        let ranges = links.iter().map(|(range, _)| range.clone()).collect();
        InteractiveText::new(SharedString::from(key), styled)
            .on_click(ranges, move |index, _, cx: &mut App| {
                if let Some((_, url)) = links.get(index)
                    && (url.starts_with("https://") || url.starts_with("http://"))
                {
                    cx.open_url(url);
                }
            })
            .into_any_element()
    }
}

impl Render for Chat {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &self.theme;
        let status = self.status_words();
        let empty = self.lines.is_empty() && self.status == Status::Live;
        let going = self.out_of_sight();
        let top = if cfg!(target_os = "macos") {
            36.0
        } else {
            20.0
        };
        div()
            .id("chat")
            .role(Role::Application)
            .aria_label("Paper Aero")
            .size_full()
            .flex()
            .flex_col()
            .bg(theme.base)
            .text_color(theme.ink)
            .font_family(SANS)
            .child(
                div()
                    .flex()
                    .justify_center()
                    .px(px(24.0))
                    .pt(px(top))
                    .pb(px(16.0))
                    .child(
                        div()
                            .w_full()
                            .max_w(px(COLUMN))
                            .flex()
                            .items_baseline()
                            .justify_between()
                            .gap(px(16.0))
                            .child(
                                div()
                                    .id("title")
                                    .role(Role::Heading)
                                    .aria_level(1)
                                    .font_family(LIGHT)
                                    .text_size(px(28.0))
                                    .line_height(px(34.0))
                                    .child("Paper Aero"),
                            )
                            .when_some(status, |bar, status| {
                                bar.child(
                                    div()
                                        .id("status")
                                        .role(Role::Status)
                                        .aria_label(SharedString::from(status.clone()))
                                        .text_size(px(13.0))
                                        .text_color(theme.ink_3)
                                        .child(status),
                                )
                            }),
                    ),
            )
            .child(if empty {
                div()
                    .flex_1()
                    .flex()
                    .items_center()
                    .justify_center()
                    .px(px(24.0))
                    .child(
                        div()
                            .w_full()
                            .max_w(px(COLUMN))
                            .font_family(LIGHT)
                            .text_size(px(40.0))
                            .line_height(px(44.0))
                            .text_color(theme.ink_2)
                            .child("What are we making?"),
                    )
                    .into_any_element()
            } else {
                let seen = self.seen.clone();
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .overflow_hidden()
                    .child(
                        canvas(
                            move |bounds, _, _| {
                                let mut seen = seen.borrow_mut();
                                seen.viewport = Some(bounds);
                                seen.painted = true;
                            },
                            |_, _, _, _| {},
                        )
                        .absolute()
                        .size_full(),
                    )
                    .child(
                        list(
                            self.list.clone(),
                            cx.processor(|chat, index, _, cx| chat.render_line(index, cx)),
                        )
                        .size_full(),
                    )
                    .into_any_element()
            })
            .child(
                div()
                    .flex()
                    .justify_center()
                    .px(px(24.0))
                    .pb(px(20.0))
                    .child(
                        div()
                            .w_full()
                            .max_w(px(COLUMN))
                            .flex()
                            .flex_col()
                            .when(!going.is_empty(), |footer| {
                                footer.child(self.render_going(going))
                            })
                            .child(self.composer.clone()),
                    ),
            )
    }
}
