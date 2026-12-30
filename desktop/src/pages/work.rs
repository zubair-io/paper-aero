//! One worker: what it was asked, how it is going, what it wrote, and a conversation about it.
use super::{COLUMN, Go, close_button};
use crate::chat::{MARKED_FOR, PAGE, PageDown, PageUp, beside_chat};
use crate::composer::{Composer, Sent};
use crate::conversation::{Line, describe};
use crate::exchange::{Draw, Exchange, Press, Redrawn, column_in, in_column, small_button};
use crate::home::{Act, Author, Message, Part, PartState, Picture, Worker, WorkerState};
use crate::prose;
use crate::rows;
use crate::theme::{LIGHT, Theme};
use crate::turns::{Turn, Where};
use crate::when::describe_time;
use gpui::{
    AnyElement, ClipboardItem, Context, Entity, EventEmitter, FocusHandle, Focusable, FollowMode,
    ListAlignment, ListState, Role, SharedString, Subscription, Window, div, list, prelude::*, px,
};
use std::collections::HashSet;
use std::time::Duration;

const COPIED_FOR: Duration = Duration::from_secs(2);

/// One row of the page.
#[derive(Clone, Debug, PartialEq)]
enum Row {
    /// Its title, how it is going and what it wants from you. The worker comes without its parts.
    Head {
        worker: Box<Worker>,
        state: String,
    },
    /// What it was asked, folded away.
    Asked {
        task: String,
        started: String,
    },
    Summary(String),
    /// The photos of its result, which stand under one message.
    Shown {
        of: String,
        pictures: Vec<Picture>,
    },
    Part {
        id: String,
        part: Part,
        titled: bool,
    },
    /// Something a part keeps folded away, like the commands it ran.
    Fold {
        id: String,
        title: String,
        text: String,
    },
    Basis(String),
    Said(Box<Line>),
}

impl Row {
    fn id(&self) -> &str {
        match self {
            Row::Head { .. } => "head",
            Row::Asked { .. } => "asked",
            Row::Summary(_) => "summary",
            Row::Shown { .. } => "shown",
            Row::Part { id, .. } | Row::Fold { id, .. } => id,
            Row::Basis(_) => "basis",
            Row::Said(line) => &line.message.id,
        }
    }
}

fn rows_of(
    worker: &Worker,
    result: Option<&Message>,
    talk: Vec<Line>,
    started: String,
) -> Vec<Row> {
    let state = describe(worker);
    let head = Worker {
        parts: Vec::new(),
        ..worker.clone()
    };
    let summary = worker
        .summary
        .clone()
        .filter(|summary| !summary.is_empty())
        .filter(|_| worker.state == WorkerState::Done || worker.approval.is_some());
    let shown = result
        .filter(|_| worker.state == WorkerState::Done)
        .map(|message| Row::Shown {
            of: message.id.clone(),
            pictures: message.pictures.clone(),
        });
    let parts = worker
        .parts
        .iter()
        .enumerate()
        .flat_map(|(index, part)| rows_of_part(index, part, worker.parts.len() > 1));
    let basis = Some(&worker.basis).filter(|basis| worker.ended.is_some() && !basis.is_empty());
    [
        Row::Head {
            worker: Box::new(head),
            state,
        },
        Row::Asked {
            task: worker.task.clone(),
            started,
        },
    ]
    .into_iter()
    .chain(summary.map(Row::Summary))
    .chain(shown)
    .chain(parts)
    .chain(basis.cloned().map(Row::Basis))
    .chain(talk.into_iter().map(|line| Row::Said(Box::new(line))))
    .collect()
}

/// A part's words, with what it folds away in rows of its own.
fn rows_of_part(index: usize, part: &Part, titled: bool) -> Vec<Row> {
    pieces(&part.text)
        .into_iter()
        .enumerate()
        .map(|(at, piece)| {
            let id = format!("part-{index}-{at}");
            match piece {
                Piece::Words(text) => Row::Part {
                    id,
                    part: Part {
                        text: text.into(),
                        ..part.clone()
                    },
                    titled: titled && at == 0,
                },
                Piece::Fold { title, text } => Row::Fold {
                    id,
                    title: title.into(),
                    text: text.into(),
                },
            }
        })
        .collect()
}

#[derive(Debug, PartialEq)]
enum Piece<'a> {
    Words(&'a str),
    Fold { title: &'a str, text: &'a str },
}

/// Splits at `<details><summary>`, the one bit of HTML the core writes and the web app folds.
/// There is always a piece of words first, for the part's title to stand on.
fn pieces(text: &str) -> Vec<Piece<'_>> {
    let fold = text.find("<details>").and_then(|start| {
        let (title, rest) = text[start + "<details>".len()..]
            .trim_start()
            .strip_prefix("<summary>")?
            .split_once("</summary>")?;
        Some((&text[..start], title, rest))
    });
    let Some((before, title, rest)) = fold else {
        return vec![Piece::Words(text)];
    };
    let (inside, after) = rest.split_once("</details>").unwrap_or((rest, ""));
    let mut found = vec![
        Piece::Words(before.trim_end()),
        Piece::Fold {
            title,
            text: inside.trim(),
        },
    ];
    if !after.trim().is_empty() {
        found.extend(pieces(after.trim_start()));
    }
    found
}

/// "Started 9:05 PM. Written by Clever. It takes some thought."
fn describe_start(worker: &Worker) -> String {
    let started = format!("Started {}.", describe_time(worker.at));
    match &worker.model_name {
        Some(name) => format!("{started} Written by {name}. {}", worker.why)
            .trim_end()
            .to_string(),
        None => started,
    }
}

/// The whole work as Markdown, as the web app copies it.
fn as_text(worker: &Worker) -> String {
    let many = worker.parts.len() > 1;
    let short = worker
        .summary
        .clone()
        .filter(|summary| many && worker.state == WorkerState::Done && !summary.is_empty());
    let parts = worker.parts.iter().map(|part| {
        if many {
            format!("## {}\n\n{}", part.title, part.text)
        } else {
            part.text.clone()
        }
    });
    let basis = (!worker.basis.is_empty()).then(|| format!("---\n\n{}", worker.basis));
    std::iter::once(format!("# {}", worker.title))
        .chain(short)
        .chain(parts)
        .chain(basis)
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub struct WorkPage {
    theme: Theme,
    /// Has the keyboard when there is no box to type in.
    focus: FocusHandle,
    id: String,
    exchange: Entity<Exchange>,
    rows: Vec<Row>,
    list: ListState,
    composer: Option<Entity<Composer>>,
    /// Rows that are unfolded, by id. They start folded.
    unfolded: HashSet<String>,
    copied: bool,
    /// Why the work isn't here.
    problem: Option<String>,
    /// The message you were taken to, tinted for a moment.
    marked: Option<String>,
    /// How wide a row is.
    width: f32,
    _watching: Vec<Subscription>,
}

impl EventEmitter<Go> for WorkPage {}

impl gpui::Focusable for WorkPage {
    fn focus_handle(&self, _: &gpui::App) -> FocusHandle {
        self.focus.clone()
    }
}

impl WorkPage {
    pub fn new(
        id: String,
        at: Option<i64>,
        exchange: Entity<Exchange>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let conversation = exchange.read(cx).conversation.clone();
        let watching = vec![
            cx.observe_in(&conversation, window, |page, _, window, cx| {
                page.refresh(window, cx)
            }),
            cx.subscribe(&exchange, |page, _, Redrawn(id), cx| page.redraw(id, cx)),
            cx.subscribe_in(&exchange, window, |page, _, press, window, cx| {
                let composer = page.composer.as_ref();
                if let (Press::Answer(id), Some(composer)) = (press, composer)
                    && *id == page.id
                {
                    let focus = composer.read(cx).focus_handle(cx);
                    window.focus(&focus, cx);
                }
            }),
        ];
        let mut page = Self {
            theme: Theme::dark(),
            focus,
            id,
            exchange,
            rows: Vec::new(),
            list: ListState::new(0, ListAlignment::Top, px(800.0)).measure_all(),
            composer: None,
            unfolded: HashSet::new(),
            copied: false,
            problem: None,
            marked: None,
            width: COLUMN,
            _watching: watching,
        };
        page.refresh(window, cx);
        page.visit(at, window, cx);
        page
    }

    /// Brings in the talk about this work, then goes to the message the page was opened at.
    fn visit(&mut self, at: Option<i64>, window: &mut Window, cx: &mut Context<Self>) {
        let (client, conversation) = {
            let exchange = self.exchange.read(cx);
            (exchange.client.clone(), exchange.conversation.clone())
        };
        let id = self.id.clone();
        let loading =
            conversation.update(cx, |conversation, cx| conversation.visit(id, client, cx));
        cx.spawn_in(window, async move |page, cx| {
            let loaded = loading.await;
            let _ = page.update_in(cx, |page, window, cx| {
                page.problem = loaded.err();
                page.refresh(window, cx);
                if let Some(ord) = at {
                    page.show(ord, window, cx);
                }
            });
        })
        .detach();
    }

    fn worker<'a>(&self, cx: &'a gpui::App) -> Option<&'a Worker> {
        let conversation = &self.exchange.read(cx).conversation;
        conversation.read(cx).worker(&self.id)
    }

    fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let rows = self.worker(cx).map(|worker| {
            let conversation = self.exchange.read(cx).conversation.read(cx);
            let result = conversation.result_with_pictures(&self.id);
            rows_of(
                worker,
                result,
                conversation.talk(&self.id),
                describe_start(worker),
            )
        });
        if let Some(rows) = rows {
            rows::settle(&self.list, &self.rows, &rows, Row::id);
            self.rows = rows;
            self.add_composer(window, cx);
        }
        cx.notify();
    }

    fn add_composer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.composer.is_some() {
            return;
        }
        let Some(label) = self.worker(cx).map(|w| format!("Message {}", w.title)) else {
            return;
        };
        let composer = cx.new(|cx| Composer::new(&self.exchange, self.id.clone(), label, cx));
        self._watching
            .push(cx.subscribe(&composer, |page, _, _: &Sent, cx| {
                page.list.set_follow_mode(FollowMode::Tail);
                cx.notify();
            }));
        let focus = composer.read(cx).focus_handle(cx);
        window.focus(&focus, cx);
        self.composer = Some(composer);
    }

    fn redraw(&mut self, id: &str, cx: &mut Context<Self>) {
        for (index, row) in self.rows.iter().enumerate() {
            let about = match row {
                Row::Head { worker, .. } => worker.id == id,
                row => row.id() == id,
            };
            if about {
                self.list.remeasure_items(index..index + 1);
            }
        }
        cx.notify();
    }

    fn show(&mut self, ord: i64, window: &mut Window, cx: &mut Context<Self>) {
        let said = self.rows.iter().find_map(|row| match row {
            Row::Said(line) if line.message.ord == ord => Some(line.message.id.clone()),
            _ => None,
        });
        // The first message is the task, which is at the top of the page.
        let Some(id) = said else {
            self.unfolded.insert("asked".into());
            self.redraw("asked", cx);
            return;
        };
        self.marked = Some(id.clone());
        cx.notify();
        rows::after_drawing(window, cx, move |page: &mut Self, _, cx| {
            if let Some(index) = page.rows.iter().position(|row| row.id() == id) {
                rows::centre(&page.list, index);
                cx.notify();
            }
        });
        cx.spawn(async move |page, cx| {
            cx.background_executor().timer(MARKED_FOR).await;
            let _ = page.update(cx, |page, cx| {
                page.marked = None;
                cx.notify();
            });
        })
        .detach();
    }

    fn fold(&mut self, row: &str, cx: &mut Context<Self>) {
        if !self.unfolded.remove(row) {
            self.unfolded.insert(row.to_string());
        }
        self.redraw(row, cx);
    }

    fn copy(&mut self, cx: &mut Context<Self>) {
        let Some(text) = self.worker(cx).map(as_text) else {
            return;
        };
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        self.copied = true;
        cx.notify();
        cx.spawn(async move |page, cx| {
            cx.background_executor().timer(COPIED_FOR).await;
            let _ = page.update(cx, |page, cx| {
                page.copied = false;
                cx.notify();
            });
        })
        .detach();
    }

    fn scroll(&mut self, pages: f32, cx: &mut Context<Self>) {
        rows::page(&self.list, pages);
        cx.notify();
    }

    fn render_row(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let Some(row) = self.rows.get(index) else {
            return div().into_any_element();
        };
        let theme = &self.theme;
        let (body, below) = match row {
            Row::Head { worker, state } => (self.render_head(worker, state, cx), 0.0),
            Row::Asked { task, started } => (self.render_asked(task, started, cx), 28.0),
            Row::Summary(text) => {
                let shown_next = matches!(self.rows.get(index + 1), Some(Row::Shown { .. }));
                let below = if shown_next { 0.0 } else { 36.0 };
                (self.render_summary(text), below)
            }
            Row::Shown { of, pictures } => {
                let shown = Draw::new(&self.exchange, self.width, cx).shown(of, pictures);
                (div().children(shown).into_any_element(), 36.0)
            }
            Row::Part { id, part, titled } => {
                let folds_next = matches!(self.rows.get(index + 1), Some(Row::Fold { .. }));
                let (body, below) = self.render_part(id, part, *titled);
                (body, if folds_next { 0.0 } else { below })
            }
            Row::Fold { id, title, text } => {
                let body = prose::markdown_at(theme, id, text, 15.0, 21.0);
                (self.render_fold(id, title, body, cx), 14.0)
            }
            Row::Basis(text) => {
                let basis = prose::markdown(theme, "basis", text);
                let quiet = div().text_color(theme.ink_2).child(basis);
                (quiet.into_any_element(), 0.0)
            }
            Row::Said(line) => (self.render_talk(line, cx), 22.0),
        };
        let first_said = matches!(row, Row::Said(_))
            && !matches!(self.rows.get(index.wrapping_sub(1)), Some(Row::Said(_)));
        let marked = self.marked.as_deref() == Some(row.id());
        in_column(theme, marked, body)
            .when(index == 0, |row| row.pt(px(72.0)))
            .when(first_said, |row| row.pt(px(60.0)))
            .pb(px(if index + 1 == self.rows.len() {
                32.0
            } else {
                below
            }))
            .into_any_element()
    }

    fn render_head(&self, worker: &Worker, state: &str, cx: &mut Context<Self>) -> AnyElement {
        let draw = Draw::new(&self.exchange, self.width, cx);
        let turn = Turn::of(worker).map(|turn| draw.turn(&turn, Where::Inside));
        div()
            .flex()
            .flex_col()
            .child(
                div()
                    .id("page-title")
                    .role(Role::Heading)
                    .aria_level(1)
                    .aria_label(SharedString::from(worker.title.clone()))
                    .mr(px(40.0))
                    .mb(px(8.0))
                    .font_family(LIGHT)
                    .text_size(px(40.0))
                    .line_height(px(44.0))
                    .child(SharedString::from(worker.title.clone())),
            )
            .child(self.render_state(worker, state, cx))
            .children(turn.map(|turn| div().mt(px(12.0)).mb(px(28.0)).child(turn)))
            .into_any_element()
    }

    /// How it is going, and the one thing you can do about it.
    fn render_state(&self, worker: &Worker, state: &str, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let asks = worker.state == WorkerState::NeedsYou;
        let act = |act: Act| {
            let id = worker.id.clone();
            cx.listener(move |page, _, _, cx| {
                let id = id.clone();
                page.exchange
                    .update(cx, |exchange, cx| exchange.change_worker(id, act, cx));
            })
        };
        let busy = matches!(
            worker.state,
            WorkerState::Queued | WorkerState::Working | WorkerState::NeedsYou
        );
        let button = |words| small_button(theme, "act".into(), words);
        div()
            .flex()
            .items_center()
            .gap(px(10.0))
            .min_h(px(44.0))
            .text_size(px(17.0))
            .line_height(px(26.0))
            .text_color(theme.ink_2)
            .when(busy, |line| {
                line.child(div().flex_none().size(px(8.0)).rounded_full().bg(if asks {
                    theme.active
                } else {
                    theme.ink_2
                }))
            })
            .child(
                div()
                    .id("state")
                    .role(Role::Status)
                    .aria_label(SharedString::from(state.to_string()))
                    .flex_1()
                    .min_w_0()
                    .child(SharedString::from(state.to_string())),
            )
            .child(if busy {
                button("Stop").on_click(act(Act::Stop))
            } else if worker.state == WorkerState::Done {
                button(if self.copied { "Copied" } else { "Copy" })
                    .on_click(cx.listener(|page, _, _, cx| page.copy(cx)))
            } else {
                button("Carry on").on_click(act(Act::Again))
            })
            .into_any_element()
    }

    fn render_asked(&self, task: &str, started: &str, cx: &mut Context<Self>) -> AnyElement {
        let body = div()
            .child(
                div()
                    .mb(px(14.0))
                    .child(SharedString::from(task.to_string())),
            )
            .child(SharedString::from(started.to_string()));
        self.render_fold("asked", "What it was asked", body.into_any_element(), cx)
    }

    fn render_fold(
        &self,
        id: &str,
        title: &str,
        body: AnyElement,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = &self.theme;
        let unfolded = self.unfolded.contains(id);
        let row = id.to_string();
        div()
            .flex()
            .flex_col()
            .text_size(px(15.0))
            .line_height(px(21.0))
            .text_color(theme.ink_2)
            .child(
                div()
                    .id(SharedString::from(format!("{id}-fold")))
                    .role(Role::Button)
                    .aria_label(SharedString::from(title.to_string()))
                    .aria_expanded(unfolded)
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .min_h(px(44.0))
                    .cursor_pointer()
                    .hover(|title| title.text_color(theme.ink))
                    .child(if unfolded { "▾" } else { "▸" })
                    .child(SharedString::from(title.to_string()))
                    .on_click(cx.listener(move |page, _, _, cx| page.fold(&row, cx))),
            )
            .when(unfolded, |fold| fold.child(body))
            .into_any_element()
    }

    fn render_summary(&self, text: &str) -> AnyElement {
        let sized = prose::markdown_at(&self.theme, "summary", text, 22.0, 32.0);
        div().font_family(LIGHT).child(sized).into_any_element()
    }

    fn render_part(&self, id: &str, part: &Part, titled: bool) -> (AnyElement, f32) {
        let theme = &self.theme;
        let (title, words) = match part.state {
            PartState::Waiting => (theme.ink_4, theme.ink_3),
            PartState::Writing => (theme.ink_2, theme.ink),
            PartState::Done => (theme.ink, theme.ink),
        };
        let body = div()
            .text_color(words)
            .when(titled, |section| {
                section.child(
                    div()
                        .id(SharedString::from(format!("{id}-title")))
                        .role(Role::Heading)
                        .aria_level(2)
                        .aria_label(SharedString::from(part.title.clone()))
                        .mb(px(10.0))
                        .font_family(LIGHT)
                        .text_size(px(28.0))
                        .line_height(px(34.0))
                        .text_color(title)
                        .child(SharedString::from(part.title.clone())),
                )
            })
            .when(!part.text.is_empty(), |section| {
                section.child(prose::markdown(theme, id, &part.text))
            })
            .into_any_element();
        let below = if part.state == PartState::Waiting {
            14.0
        } else {
            36.0
        };
        (body, below)
    }

    fn render_talk(&self, line: &Line, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let draw = Draw::new(&self.exchange, self.width, cx);
        match line.message.author {
            Author::Me => draw.said(line),
            Author::Chat => draw.answer(line),
            Author::Main => div()
                .text_size(px(17.0))
                .line_height(px(26.0))
                .text_color(theme.ink_2)
                .child(
                    div()
                        .text_size(px(13.0))
                        .line_height(px(18.0))
                        .text_color(theme.ink_3)
                        .child("Paper Aero passed this on"),
                )
                .child(SharedString::from(line.message.text.clone()))
                .into_any_element(),
        }
    }

    fn render_missing(&self) -> AnyElement {
        let theme = &self.theme;
        let words = if self.problem.is_some() {
            "I couldn’t open that work."
        } else {
            ""
        };
        div()
            .flex_1()
            .flex()
            .justify_center()
            .px(px(24.0))
            .pt(px(72.0))
            .child(
                div()
                    .id("missing")
                    .role(Role::Alert)
                    .aria_label(words)
                    .w_full()
                    .max_w(px(COLUMN))
                    .text_size(px(17.0))
                    .line_height(px(26.0))
                    .text_color(theme.ink_2)
                    .child(words),
            )
            .into_any_element()
    }
}

impl Render for WorkPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.width = column_in(beside_chat(window));
        let theme = &self.theme;
        div()
            .id("work")
            .size_full()
            .relative()
            .flex()
            .flex_col()
            // With a box to type in, a click elsewhere must not take the keyboard from it.
            .when(self.composer.is_none(), |page| {
                page.track_focus(&self.focus)
            })
            .on_action(cx.listener(|page, _: &PageUp, _, cx| page.scroll(-PAGE, cx)))
            .on_action(cx.listener(|page, _: &PageDown, _, cx| page.scroll(PAGE, cx)))
            .child(if self.rows.is_empty() {
                self.render_missing()
            } else {
                let rows = cx.processor(|page, index, _, cx| page.render_row(index, cx));
                div()
                    .flex_1()
                    .min_h_0()
                    .overflow_hidden()
                    .child(list(self.list.clone(), rows).size_full())
                    .into_any_element()
            })
            .children(self.composer.clone().map(|composer| {
                div()
                    .flex()
                    .justify_center()
                    .px(px(24.0))
                    .pt(px(10.0))
                    .pb(px(14.0))
                    .bg(theme.panel)
                    .border_t_1()
                    .border_color(theme.line)
                    .child(div().w_full().max_w(px(COLUMN)).child(composer))
            }))
            .child(close_button(theme, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn worker(json: &str) -> Worker {
        serde_json::from_str(json).unwrap()
    }

    fn done() -> Worker {
        worker(
            r#"{"id":"w","rev":1,"title":"Fast RAW opening","task":"How?","question":"q","state":"done",
            "doing":"","asks":null,"replies":[],"summary":"Yes, if you show the preview first.","error":null,
            "basis":"Made from what the model knows.","ended":5,
            "parts":[{"title":"Launch","text":"One","state":"done"},{"title":"Memory","text":"Two","state":"done"}]}"#,
        )
    }

    fn ids(worker: &Worker) -> Vec<String> {
        rows_of(worker, None, Vec::new(), String::new())
            .iter()
            .map(|row| row.id().to_string())
            .collect()
    }

    #[test]
    fn copies_like_the_web_app() {
        assert_eq!(
            as_text(&done()),
            "# Fast RAW opening\n\nYes, if you show the preview first.\n\n## Launch\n\nOne\n\n## Memory\n\nTwo\n\n---\n\nMade from what the model knows."
        );
        let mut single = done();
        single.parts.truncate(1);
        single.basis.clear();
        assert_eq!(as_text(&single), "# Fast RAW opening\n\nOne");
    }

    #[test]
    fn the_summary_and_basis_wait_for_the_end() {
        assert_eq!(
            ids(&done()),
            ["head", "asked", "summary", "part-0-0", "part-1-0", "basis"]
        );
        let mut working = done();
        working.state = WorkerState::Working;
        working.ended = None;
        assert_eq!(ids(&working), ["head", "asked", "part-0-0", "part-1-0"]);
    }

    #[test]
    fn what_a_part_folds_away_is_a_row_of_its_own() {
        let text = "Fixed.\n\n<details>\n<summary>What it ran: 1 command</summary>\n\n- `sh check.sh` worked\n\n</details>\n\nMore.";
        assert_eq!(
            pieces(text),
            [
                Piece::Words("Fixed."),
                Piece::Fold {
                    title: "What it ran: 1 command",
                    text: "- `sh check.sh` worked"
                },
                Piece::Words("More."),
            ]
        );
        assert_eq!(pieces("a <details> b"), [Piece::Words("a <details> b")]);
    }

    #[test]
    fn live_words_only_change_their_own_part() {
        let mut working = done();
        working.state = WorkerState::Working;
        working.doing = "Writing Memory".into();
        let before = rows_of(&working, None, Vec::new(), String::new());
        working.parts[1].text.push_str(" three");
        let after = rows_of(&working, None, Vec::new(), String::new());
        let changed: Vec<&str> = before
            .iter()
            .zip(&after)
            .filter(|(old, new)| old != new)
            .map(|(_, new)| new.id())
            .collect();
        assert_eq!(changed, ["part-1-0"]);
    }
}
