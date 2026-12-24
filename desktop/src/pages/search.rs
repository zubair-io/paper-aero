//! Words found anywhere in the conversation, the work and the files.
use super::{Go, OpenSearch, scrolled_sheet};
use crate::home::{Author, Client};
use crate::text_box::{Down, SelectAll, TextBox, TextBoxEvent, Up};
use crate::theme::{LIGHT, Theme};
use crate::when::describe_time;
use gpui::{
    AnyElement, Bounds, Context, Entity, EventEmitter, Focusable, FontWeight, HighlightStyle,
    Pixels, Role, ScrollHandle, SharedString, StyledText, Subscription, Window, canvas, div, point,
    prelude::*, px, transparent_black,
};
use serde::Deserialize;
use std::cell::Cell;
use std::ops::Range;
use std::rc::Rc;
use std::time::Duration;

const TYPING: Duration = Duration::from_millis(150);

#[derive(Debug, Deserialize)]
struct Hits {
    hits: Vec<Hit>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
struct Hit {
    ord: i64,
    at: i64,
    place: String,
    author: Author,
    /// The file the words are in, when they aren't in the message itself.
    file: Option<String>,
    snippet: String,
}

#[derive(Debug, PartialEq)]
struct Found {
    go: Go,
    from: String,
    at: i64,
    words: Words,
}

/// A snippet as it is shown, with the byte ranges that matched.
#[derive(Debug, Default, PartialEq)]
struct Words {
    text: String,
    matches: Vec<Range<usize>>,
}

/// What is looked for and what came back.
#[derive(Default)]
struct Finding {
    words: String,
    /// Whether what came back is for `words`, and not for what was typed before.
    answered: bool,
    found: Option<Vec<Found>>,
    failed: bool,
    chosen: Option<usize>,
}

impl Finding {
    /// Returns whether there is something else to look for now.
    fn look_for(&mut self, words: &str) -> bool {
        let words = words.trim();
        if words == self.words {
            return false;
        }
        self.words = words.to_string();
        self.answered = false;
        self.chosen = None;
        if words.is_empty() {
            self.found = None;
            self.failed = false;
        }
        !words.is_empty()
    }

    /// An answer for anything but the words there now came too late.
    fn take(&mut self, words: &str, answer: Result<Vec<Hit>, String>) {
        if words != self.words {
            return;
        }
        self.answered = true;
        self.chosen = None;
        self.failed = answer.is_err();
        if let Ok(hits) = answer {
            self.found = Some(hits.into_iter().map(Found::from).collect());
        }
    }

    fn shown(&self) -> &[Found] {
        match &self.found {
            Some(found) if !self.failed => found,
            _ => &[],
        }
    }

    fn next(&mut self) {
        let last = self.shown().len().checked_sub(1);
        self.chosen = last.map(|last| self.chosen.map_or(0, |at| (at + 1).min(last)));
    }

    /// Up from the first one goes back to the field.
    fn previous(&mut self) {
        self.chosen = self.chosen.and_then(|at| at.checked_sub(1));
    }

    /// The one Enter opens: the chosen one, or else the best, once it is for the words there now.
    fn opens(&self) -> Option<&Go> {
        let index = self.chosen.or(self.answered.then_some(0))?;
        self.shown().get(index).map(|found| &found.go)
    }
}

impl From<Hit> for Found {
    fn from(hit: Hit) -> Self {
        let from = match (&hit.file, hit.author) {
            (Some(file), _) => format!("In {file}"),
            (None, Author::Me) => "You".into(),
            (None, _) => "Answer".into(),
        };
        Self {
            go: Go::Message {
                place: hit.place,
                ord: hit.ord,
            },
            from,
            at: hit.at,
            words: read_snippet(&hit.snippet),
        }
    }
}

/// The home puts U+0002 and U+0003 around what matched. The snippet is a cut out of Markdown, so
/// its marks mean nothing here, and its lines run on as they do in the web app.
fn read_snippet(snippet: &str) -> Words {
    let mut words = Words::default();
    let mut start = None;
    for character in without_marks(snippet).chars() {
        match character {
            '\u{2}' => start = Some(words.text.len()),
            '\u{3}' => {
                let matched = start.take().map(|start| start..words.text.len());
                words.matches.extend(matched.filter(|m| !m.is_empty()));
            }
            space if space.is_whitespace() => {
                if !words.text.is_empty() && !words.text.ends_with(' ') {
                    words.text.push(' ');
                }
            }
            other => words.text.push(other),
        }
    }
    words
}

/// The web app's `/\*\*|__|`|(^|\s)#{1,6}(?=\s)/g`, taken out.
fn without_marks(snippet: &str) -> String {
    let mut kept = String::new();
    let mut rest = snippet;
    while let Some(first) = rest.chars().next() {
        let at_start = rest.len() == snippet.len();
        let mark = heading_mark(rest, at_start).or_else(|| {
            ["**", "__", "`"]
                .iter()
                .find(|mark| rest.starts_with(**mark))
                .map(|mark| mark.len())
        });
        let taken = mark.unwrap_or(first.len_utf8());
        if mark.is_none() {
            kept.push(first);
        }
        rest = &rest[taken..];
    }
    kept
}

/// How long the heading mark `rest` starts with is, with the space before it.
fn heading_mark(rest: &str, at_start: bool) -> Option<usize> {
    let after_space = rest.trim_start_matches('#');
    let (space, marks) = match rest.chars().next()? {
        '#' if at_start => (0, rest.len() - after_space.len()),
        space if space.is_whitespace() => {
            let after = &rest[space.len_utf8()..];
            let marks = after.len() - after.trim_start_matches('#').len();
            (space.len_utf8(), marks)
        }
        _ => return None,
    };
    let length = space + marks;
    let ends = rest[length..].starts_with(char::is_whitespace);
    ((1..=6).contains(&marks) && ends).then_some(length)
}

fn search_path(words: &str) -> String {
    let encoded: String = words
        .bytes()
        .map(|byte| match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' => char::from(byte).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect();
    format!("/search?words={encoded}")
}

pub struct SearchPage {
    theme: Theme,
    client: Client,
    field: Entity<TextBox>,
    finding: Finding,
    scroll: ScrollHandle,
    /// Set when the chosen result has to be brought into sight at the next drawing.
    reveal: Rc<Cell<bool>>,
    _typing: Subscription,
}

impl EventEmitter<Go> for SearchPage {}

impl gpui::Focusable for SearchPage {
    fn focus_handle(&self, cx: &gpui::App) -> gpui::FocusHandle {
        self.field.read(cx).focus_handle(cx)
    }
}

impl SearchPage {
    pub fn new(client: Client, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let field = cx.new(|cx| TextBox::new("Search everything", cx).sized(28.0, 34.0));
        window.focus(&field.focus_handle(cx), cx);
        let typing = cx.subscribe(&field, |page, _, event, cx| match event {
            TextBoxEvent::Changed => page.typed(cx),
            TextBoxEvent::Submitted => page.open(cx),
            TextBoxEvent::Pasted(_) => {}
        });
        Self {
            theme: Theme::dark(),
            client,
            field,
            finding: Finding::default(),
            scroll: ScrollHandle::new(),
            reveal: Rc::default(),
            _typing: typing,
        }
    }

    fn typed(&mut self, cx: &mut Context<Self>) {
        self.scroll.set_offset(point(px(0.0), px(0.0)));
        cx.notify();
        let looks = self.finding.look_for(self.field.read(cx).text());
        if !looks {
            return;
        }
        let words = self.finding.words.clone();
        let client = self.client.clone();
        cx.spawn(async move |page, cx| {
            cx.background_executor().timer(TYPING).await;
            let still = page.read_with(cx, |page, _| page.finding.words == words);
            if !still.unwrap_or(false) {
                return;
            }
            let path = search_path(&words);
            let answer = cx
                .background_executor()
                .spawn(async move { client.ask::<Hits>("GET", &path, None::<&()>, "") })
                .await;
            let _ = page.update(cx, |page, cx| {
                page.finding.take(&words, answer.map(|answer| answer.hits));
                cx.notify();
            });
        })
        .detach();
    }

    fn open(&mut self, cx: &mut Context<Self>) {
        if let Some(go) = self.finding.opens() {
            cx.emit(go.clone());
        }
    }

    fn choose(&mut self, change: impl FnOnce(&mut Finding), cx: &mut Context<Self>) {
        change(&mut self.finding);
        match self.finding.chosen {
            Some(_) => self.reveal.set(true),
            None => self.scroll.set_offset(point(px(0.0), px(0.0))),
        }
        cx.stop_propagation();
        cx.notify();
    }

    fn render_field(&self, window: &Window, cx: &Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let focused = self.field.focus_handle(cx).is_focused(window);
        div()
            .mb(px(20.0))
            .pb(px(10.0))
            .border_b_1()
            .border_color(if focused { theme.accent } else { theme.line })
            .font_family(LIGHT)
            .child(self.field.clone())
            .into_any_element()
    }

    fn render_answer(&self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let quiet = |words: &'static str| {
            div()
                .id("quiet")
                .my(px(17.0))
                .text_color(self.theme.ink_2)
                .child(words)
        };
        if self.finding.failed {
            let failed = quiet("I couldn’t search just now.").role(Role::Alert);
            return vec![failed.into_any_element()];
        }
        match &self.finding.found {
            None => Vec::new(),
            Some(found) if found.is_empty() => {
                let nothing = quiet("Nothing with those words.").role(Role::Status);
                vec![nothing.into_any_element()]
            }
            Some(found) => found
                .iter()
                .enumerate()
                .map(|(index, found)| self.render_found(index, found, cx))
                .collect(),
        }
    }

    fn render_found(&self, index: usize, found: &Found, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let chosen = self.finding.chosen == Some(index);
        let strong = HighlightStyle {
            color: Some(theme.ink),
            font_weight: Some(FontWeight::BOLD),
            ..Default::default()
        };
        let matches = found.words.matches.iter().map(|m| (m.clone(), strong));
        let above = format!("{} · {}", found.from, describe_time(found.at));
        let go = found.go.clone();
        div()
            .id(("found", index))
            .role(Role::Link)
            .aria_label(SharedString::from(format!("{above}: {}", found.words.text)))
            .relative()
            .mx(px(-10.0))
            .px(px(8.0))
            .py(px(12.0))
            .border_2()
            .rounded(px(4.0))
            .border_color(if chosen {
                theme.accent
            } else {
                transparent_black()
            })
            .cursor_pointer()
            .text_color(theme.ink_2)
            .child(
                div()
                    .mb(px(2.0))
                    .text_size(px(13.0))
                    .line_height(px(18.0))
                    .text_color(theme.ink_3)
                    .child(above),
            )
            .child(StyledText::new(found.words.text.clone()).with_highlights(matches))
            .when(chosen, |row| {
                row.aria_active_descendant().child(self.revealing())
            })
            .on_click(cx.listener(move |_, _, _, cx| cx.emit(go.clone())))
            .into_any_element()
    }

    /// Lies over the chosen result to learn where it is, and scrolls if that is out of sight.
    fn revealing(&self) -> AnyElement {
        let (scroll, reveal) = (self.scroll.clone(), self.reveal.clone());
        canvas(
            move |row, window, _| {
                let moved = out_of_sight(row, scroll.bounds());
                if reveal.replace(false) && moved != px(0.0) {
                    scroll.set_offset(scroll.offset() + point(px(0.0), moved));
                    window.on_next_frame(|window, _| window.refresh());
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0()
        .into_any_element()
    }
}

/// How far `row` has to move to be whole inside `view`, with a little room around it.
fn out_of_sight(row: Bounds<Pixels>, view: Bounds<Pixels>) -> Pixels {
    let room = px(24.0);
    let above = view.top() + room - row.top();
    let below = view.bottom() - room - row.bottom();
    if above > px(0.0) {
        above
    } else {
        below.min(px(0.0))
    }
}

impl Render for SearchPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let body = div()
            .id("search")
            .role(Role::Search)
            .text_size(px(17.0))
            .line_height(px(26.0))
            .child(self.render_field(window, cx))
            .children(self.render_answer(cx));
        div()
            .size_full()
            // The field has its own Up and Down, so they are taken before they reach it.
            .capture_action(cx.listener(|page, _: &Down, _, cx| page.choose(Finding::next, cx)))
            .capture_action(cx.listener(|page, _: &Up, _, cx| page.choose(Finding::previous, cx)))
            .on_action(cx.listener(|page, _: &OpenSearch, window, cx| {
                let focus = page.field.focus_handle(cx);
                window.focus(&focus, cx);
                focus.dispatch_action(&SelectAll, window, cx);
            }))
            .child(scrolled_sheet(
                &self.theme,
                None,
                body,
                Some(&self.scroll),
                cx,
            ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::size;

    fn hit(ord: i64, snippet: &str) -> Hit {
        Hit {
            ord,
            at: 0,
            place: "main".into(),
            author: Author::Me,
            file: None,
            snippet: snippet.into(),
        }
    }

    fn looking_for(words: &str) -> Finding {
        let mut finding = Finding::default();
        assert!(finding.look_for(words));
        finding
    }

    fn opened(finding: &Finding) -> Option<i64> {
        finding.opens().map(|go| match go {
            Go::Message { ord, .. } => *ord,
            other => panic!("{other:?}"),
        })
    }

    #[test]
    fn reads_the_marks_of_what_matched() {
        let words = read_snippet("…the café 🙂 \u{2}Größe\u{3}, then \u{2}größe\u{3}…");
        assert_eq!(words.text, "…the café 🙂 Größe, then größe…");
        let matched: Vec<&str> = words
            .matches
            .iter()
            .map(|m| &words.text[m.clone()])
            .collect();
        assert_eq!(matched, ["Größe", "größe"]);
    }

    #[test]
    fn takes_markdown_marks_out_of_a_snippet() {
        for (snippet, text) in [
            (
                "**The \u{2}budget\u{3}** is `250 ms`",
                "The budget is 250 ms",
            ),
            ("# Title\n\n## Part\nwords", "Title Part words"),
            ("it is issue #7 and C# too", "it is issue #7 and C# too"),
            ("####### seven", "####### seven"),
            ("a # # b", "a b"),
        ] {
            assert_eq!(read_snippet(snippet).text, text);
        }
        assert!(read_snippet("cut \u{2}open").matches.is_empty());
    }

    #[test]
    fn a_late_answer_changes_nothing() {
        let mut finding = looking_for("bud");
        assert!(finding.look_for("budget "));
        finding.take("budget", Ok(vec![hit(2, "budget")]));
        finding.take("bud", Ok(vec![hit(1, "bud")]));
        finding.take("bud", Err("late".into()));
        assert_eq!(finding.shown().len(), 1);
        assert_eq!(opened(&finding), Some(2));
        assert!(!finding.look_for(" budget"), "the same words again");
    }

    #[test]
    fn an_empty_field_shows_nothing() {
        let mut finding = looking_for("budget");
        finding.take("budget", Err("no".into()));
        assert!(finding.failed);
        assert!(!finding.look_for("  "));
        assert!(finding.found.is_none() && !finding.failed);
        finding.take("budget", Ok(vec![hit(1, "budget")]));
        assert!(finding.found.is_none());
    }

    #[test]
    fn arrows_move_through_what_is_found() {
        let mut finding = looking_for("a");
        finding.next();
        assert_eq!((finding.chosen, opened(&finding)), (None, None));
        finding.take("a", Ok(vec![hit(5, "a"), hit(3, "a")]));
        assert_eq!(opened(&finding), Some(5));
        finding.next();
        finding.next();
        finding.next();
        assert_eq!(opened(&finding), Some(3));
        finding.previous();
        assert_eq!(finding.chosen, Some(0));
        finding.previous();
        assert_eq!(finding.chosen, None);
        finding.look_for("ab");
        assert_eq!(opened(&finding), None, "these are for other words");
    }

    #[test]
    fn says_where_a_result_is_from() {
        let mut in_file = hit(1, "a");
        in_file.file = Some("plan.pdf".into());
        assert_eq!(Found::from(in_file).from, "In plan.pdf");
        let mut answer = hit(1, "a");
        answer.author = Author::Main;
        assert_eq!(Found::from(answer).from, "Answer");
        assert_eq!(Found::from(hit(1, "a")).from, "You");
    }

    #[test]
    fn puts_any_words_in_the_address() {
        assert_eq!(search_path("a b&é"), "/search?words=a%20b%26%C3%A9");
    }

    #[test]
    fn moves_only_what_is_out_of_sight() {
        let view = Bounds::new(point(px(0.0), px(0.0)), size(px(100.0), px(400.0)));
        let row = |top: f32| Bounds::new(point(px(0.0), px(top)), size(px(100.0), px(50.0)));
        assert_eq!(out_of_sight(row(100.0), view), px(0.0));
        assert_eq!(out_of_sight(row(390.0), view), px(-64.0));
        assert_eq!(out_of_sight(row(-30.0), view), px(54.0));
    }
}
