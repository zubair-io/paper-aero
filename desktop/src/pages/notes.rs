//! What is kept from the conversation, in your words.
use super::{Go, sheet};
use crate::conversation::{Conversation, News};
use crate::home::{Client, MAIN};
use crate::text_box::{TextBox, TextBoxEvent};
use crate::theme::{LIGHT, Theme};
use crate::when::describe_time;
use gpui::{
    AnyElement, ClickEvent, Context, Entity, EventEmitter, FocusHandle, Focusable, FontWeight,
    Hsla, Role, SharedString, Stateful, Subscription, Window, div, prelude::*, px,
};
use serde::Deserialize;
use serde_json::json;

const NOTHING: &str = "Nothing yet. When you say something that will still matter in a month, like a name, a decision or a preference, it’s kept here in your words.";

#[derive(Debug, Deserialize)]
struct Kept {
    notes: Vec<Note>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Note {
    id: String,
    about: String,
    also_known_as: Vec<String>,
    text: String,
    place: Option<String>,
    /// Where the message is that it came from. A note you wrote yourself has none.
    ord: Option<i64>,
    at: i64,
    /// What it said earlier, newest first.
    before: Vec<Before>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
struct Before {
    text: String,
    until: i64,
}

/// Something you said things about.
#[derive(Debug, PartialEq)]
struct Thing<'a> {
    name: &'a str,
    others: &'a [String],
    notes: Vec<&'a Note>,
}

/// Notes by what they are about, in the order each thing first comes up.
fn things<'a>(notes: impl IntoIterator<Item = &'a Note>) -> Vec<Thing<'a>> {
    let mut things: Vec<Thing> = Vec::new();
    for note in notes {
        match things.iter_mut().find(|thing| thing.name == note.about) {
            Some(thing) => thing.notes.push(note),
            None => things.push(Thing {
                name: &note.about,
                others: &note.also_known_as,
                notes: vec![note],
            }),
        }
    }
    things
}

/// The list as last read, and which answer that was: an older one that comes in later is dropped.
#[derive(Default)]
struct List {
    notes: Option<Vec<Note>>,
    asked: usize,
    taken: usize,
}

impl List {
    fn ask(&mut self) -> usize {
        self.asked += 1;
        self.asked
    }

    fn take(&mut self, asked: usize, notes: Vec<Note>) {
        if asked > self.taken {
            self.taken = asked;
            self.notes = Some(notes);
        }
    }

    /// What to show. The note being edited stays, even when the conversation has replaced it since.
    fn shown<'a>(&'a self, edited: Option<&'a Note>) -> Vec<&'a Note> {
        let mut shown: Vec<&Note> = self.notes.iter().flatten().collect();
        if let Some(edited) = edited
            && !shown.iter().any(|note| note.id == edited.id)
        {
            shown.push(edited);
        }
        shown
    }
}

struct Edit {
    note: Note,
    words: Entity<TextBox>,
    saving: bool,
    problem: Option<String>,
    _typing: Subscription,
}

pub struct NotesPage {
    theme: Theme,
    focus: FocusHandle,
    client: Client,
    list: List,
    edit: Option<Edit>,
    problem: Option<String>,
    _news: Subscription,
}

impl EventEmitter<Go> for NotesPage {}

impl gpui::Focusable for NotesPage {
    fn focus_handle(&self, _: &gpui::App) -> FocusHandle {
        self.focus.clone()
    }
}

impl NotesPage {
    pub fn new(
        client: Client,
        conversation: Entity<Conversation>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let news = cx.subscribe(&conversation, |page, _, news, cx| match news {
            News::NotesChanged => page.read(cx),
            News::ConnectionsChanged | News::Draft { .. } => {}
        });
        let mut page = Self {
            theme: Theme::dark(),
            focus,
            client,
            list: List::default(),
            edit: None,
            problem: None,
            _news: news,
        };
        page.read(cx);
        page
    }

    fn read(&mut self, cx: &mut Context<Self>) {
        let (client, asked) = (self.client.clone(), self.list.ask());
        cx.spawn(async move |page, cx| {
            let answer = cx
                .background_executor()
                .spawn(async move {
                    client.ask::<Kept>("GET", "/notes", None::<&()>, "I couldn’t load your notes.")
                })
                .await;
            let _ = page.update(cx, |page, cx| page.take(asked, answer, cx));
        })
        .detach();
    }

    fn take(&mut self, asked: usize, answer: Result<Kept, String>, cx: &mut Context<Self>) {
        match answer {
            Ok(kept) => {
                self.list.take(asked, kept.notes);
                self.problem = None;
            }
            Err(problem) => self.problem = Some(problem),
        }
        cx.notify();
    }

    fn edit(&mut self, note: Note, window: &mut Window, cx: &mut Context<Self>) {
        let words = cx.new(|cx| TextBox::new("Note", cx).many_lines().with_text(&note.text));
        window.focus(&words.focus_handle(cx), cx);
        // Enter is a new line here, as in the web app: only Save saves.
        let typing = cx.subscribe(&words, |_, words, event, cx| {
            if *event == TextBoxEvent::Submitted {
                words.update(cx, |words, cx| words.insert("\n", cx));
            }
        });
        self.edit = Some(Edit {
            note,
            words,
            saving: false,
            problem: None,
            _typing: typing,
        });
        cx.notify();
    }

    fn stop_editing(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.edit = None;
        window.focus(&self.focus, cx);
        cx.notify();
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(edit) = self.edit.as_mut().filter(|edit| !edit.saving) else {
            return;
        };
        let text = edit.words.read(cx).text().to_string();
        if text.trim() == edit.note.text {
            return self.stop_editing(window, cx);
        }
        edit.saving = true;
        edit.problem = None;
        cx.notify();
        let id = edit.note.id.clone();
        let (client, asked) = (self.client.clone(), self.list.ask());
        cx.spawn_in(window, async move |page, cx| {
            let path = format!("/notes/{id}");
            let answer = cx
                .background_executor()
                .spawn(async move {
                    let otherwise = "That wasn’t saved. Try once more.";
                    client.ask::<Kept>("PUT", &path, Some(&json!({ "text": text })), otherwise)
                })
                .await;
            let _ = page.update_in(cx, |page, window, cx| {
                page.saved(&id, asked, answer, window, cx)
            });
        })
        .detach();
    }

    /// Unlike the web app, words that weren't saved stay in the box.
    fn saved(
        &mut self,
        id: &str,
        asked: usize,
        answer: Result<Kept, String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match (self.edit.as_mut().filter(|edit| edit.note.id == id), answer) {
            (Some(edit), Err(problem)) => {
                edit.saving = false;
                edit.problem = Some(problem);
                cx.notify();
            }
            (Some(_), answer) => {
                self.stop_editing(window, cx);
                self.take(asked, answer, cx);
            }
            (None, answer) => self.take(asked, answer, cx),
        }
    }

    fn forget(&mut self, id: String, cx: &mut Context<Self>) {
        let (client, asked) = (self.client.clone(), self.list.ask());
        cx.spawn(async move |page, cx| {
            let answer = cx
                .background_executor()
                .spawn(async move {
                    let otherwise = "That didn’t work. Try once more.";
                    client.ask::<Kept>("DELETE", &format!("/notes/{id}"), None::<&()>, otherwise)
                })
                .await;
            let _ = page.update(cx, |page, cx| page.take(asked, answer, cx));
        })
        .detach();
    }

    fn render_thing(&self, thing: Thing, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        div()
            .mb(px(40.0))
            .child(
                div()
                    .id(SharedString::from(format!("thing-{}", thing.name)))
                    .role(Role::Heading)
                    .aria_level(2)
                    .font_family(LIGHT)
                    .text_size(px(28.0))
                    .line_height(px(34.0))
                    .child(SharedString::from(thing.name.to_string())),
            )
            .when(!thing.others.is_empty(), |section| {
                section.child(caption(theme.ink_3).child(SharedString::from(format!(
                    "also {}",
                    thing.others.join(", ")
                ))))
            })
            .children(thing.notes.into_iter().map(|note| {
                let edit = self.edit.as_ref().filter(|edit| edit.note.id == note.id);
                div().pt(px(14.0)).child(match edit {
                    Some(edit) => self.render_edit(edit, cx),
                    None => self.render_note(note, cx),
                })
            }))
            .into_any_element()
    }

    fn render_note(&self, note: &Note, cx: &mut Context<Self>) -> AnyElement {
        let (edited, forgotten) = (note.clone(), note.id.clone());
        div()
            .child(SharedString::from(note.text.clone()))
            .children(note.before.iter().map(|before| {
                let until = describe_time(before.until);
                div()
                    .mt(px(2.0))
                    .text_size(px(15.0))
                    .line_height(px(21.0))
                    .text_color(self.theme.ink_3)
                    .child(SharedString::from(format!(
                        "Until {until}: {}",
                        before.text
                    )))
            }))
            .child(
                caption(self.theme.ink_2)
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_x(px(20.0))
                    .child(self.render_source(note, cx))
                    .child(div().flex_1())
                    .child(
                        self.button(format!("edit-{}", note.id), "Edit")
                            .on_click(cx.listener(move |page, _: &ClickEvent, window, cx| {
                                page.edit(edited.clone(), window, cx)
                            })),
                    )
                    .child(
                        self.button(format!("forget-{}", note.id), "Forget")
                            .on_click(cx.listener(move |page, _: &ClickEvent, _, cx| {
                                page.forget(forgotten.clone(), cx)
                            })),
                    ),
            )
            .into_any_element()
    }

    fn render_source(&self, note: &Note, cx: &mut Context<Self>) -> AnyElement {
        let when = describe_time(note.at);
        let Some(ord) = note.ord else {
            return div()
                .child(SharedString::from(format!("You wrote this {when}")))
                .into_any_element();
        };
        let go = Go::Message {
            place: note.place.clone().unwrap_or_else(|| MAIN.into()),
            ord,
        };
        let ink = self.theme.ink;
        div()
            .id(SharedString::from(format!("source-{}", note.id)))
            .role(Role::Link)
            .min_h(px(44.0))
            .flex()
            .items_center()
            .cursor_pointer()
            .hover(move |link| link.text_color(ink))
            .child(SharedString::from(format!("You said this {when}")))
            .on_click(cx.listener(move |_, _, _, cx| cx.emit(go.clone())))
            .into_any_element()
    }

    fn render_edit(&self, edit: &Edit, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let words = edit.words.focus_handle(cx);
        div()
            .child(
                div()
                    .id("note-words")
                    .min_h(px(102.0))
                    .px(px(14.0))
                    .py(px(12.0))
                    .rounded(px(10.0))
                    .bg(theme.yours)
                    .on_click(move |_, window, cx| window.focus(&words, cx))
                    .child(edit.words.clone()),
            )
            .children(edit.problem.clone().map(|problem| {
                div()
                    .id("edit-problem")
                    .role(Role::Alert)
                    .mt(px(8.0))
                    .child(SharedString::from(problem))
            }))
            .child(
                caption(theme.ink)
                    .flex()
                    .gap_x(px(24.0))
                    .child(
                        self.button("save".into(), "Save")
                            .when(edit.saving, |save| save.text_color(theme.ink_3))
                            .on_click(cx.listener(|page, _: &ClickEvent, window, cx| {
                                page.save(window, cx)
                            })),
                    )
                    .child(self.button("cancel".into(), "Cancel").on_click(cx.listener(
                        |page, _: &ClickEvent, window, cx| page.stop_editing(window, cx),
                    ))),
            )
            .into_any_element()
    }

    fn button(&self, id: String, name: &'static str) -> Stateful<gpui::Div> {
        let ink = self.theme.ink;
        div()
            .id(SharedString::from(id))
            .role(Role::Button)
            .aria_label(name)
            .min_h(px(44.0))
            .flex()
            .items_center()
            .cursor_pointer()
            .font_weight(FontWeight::BOLD)
            .hover(move |button| button.text_color(ink))
            .child(name)
    }
}

fn caption(ink: Hsla) -> gpui::Div {
    div()
        .text_size(px(13.0))
        .line_height(px(18.0))
        .text_color(ink)
}

impl Render for NotesPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let edited = self.edit.as_ref().map(|edit| &edit.note);
        let shown = self.list.shown(edited);
        let nothing = shown.is_empty() && self.list.notes.is_some();
        let sections: Vec<AnyElement> = things(shown)
            .into_iter()
            .map(|thing| self.render_thing(thing, cx))
            .collect();
        let body = div()
            .text_size(px(17.0))
            .line_height(px(26.0))
            .children(self.problem.clone().map(|problem| {
                div()
                    .id("problem")
                    .role(Role::Alert)
                    .mb(px(17.0))
                    .child(SharedString::from(problem))
            }))
            .children(sections)
            .when(nothing, |body| {
                body.child(div().text_color(self.theme.ink_2).child(NOTHING))
            });
        div().size_full().track_focus(&self.focus).child(sheet(
            &self.theme,
            Some("Notes".into()),
            body,
            cx,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(id: &str, about: &str) -> Note {
        serde_json::from_value(json!({
            "id": id, "about": about, "alsoKnownAs": ["Airport"], "text": format!("{id}."),
            "quote": "", "message": null, "place": null, "ord": null, "at": 0,
            "before": [{ "text": "Earlier.", "at": 0, "until": 1 }],
        }))
        .unwrap()
    }

    fn ids<'a>(notes: &[&'a Note]) -> Vec<&'a str> {
        notes.iter().map(|note| note.id.as_str()).collect()
    }

    #[test]
    fn groups_notes_by_what_they_are_about() {
        let notes = [note("a", "Transit"), note("b", "You"), note("c", "Transit")];
        let things = things(&notes);
        assert_eq!(things.len(), 2);
        assert_eq!((things[0].name, things[1].name), ("Transit", "You"));
        assert_eq!(things[0].others, ["Airport"]);
        assert_eq!(ids(&things[0].notes), ["a", "c"]);
    }

    #[test]
    fn an_older_list_does_not_come_back() {
        let mut list = List::default();
        let (first, second) = (list.ask(), list.ask());
        list.take(second, vec![note("new", "You")]);
        list.take(first, vec![note("old", "You")]);
        assert_eq!(ids(&list.shown(None)), ["new"]);
    }

    #[test]
    fn the_note_being_edited_stays() {
        let mut list = List::default();
        let edited = note("a", "Transit");
        let asked = list.ask();
        list.take(asked, vec![edited.clone(), note("b", "You")]);
        assert_eq!(ids(&list.shown(Some(&edited))), ["a", "b"]);
        let asked = list.ask();
        list.take(asked, vec![note("b", "You")]);
        assert_eq!(ids(&list.shown(Some(&edited))), ["b", "a"]);
    }
}
