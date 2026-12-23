//! What is kept from the conversation, in your words.
use super::{Go, sheet};
use crate::conversation::Conversation;
use crate::home::Client;
use crate::theme::Theme;
use gpui::{Context, Entity, EventEmitter, FocusHandle, Window, div, prelude::*};

pub struct NotesPage {
    theme: Theme,
    focus: FocusHandle,
}

impl EventEmitter<Go> for NotesPage {}

impl NotesPage {
    pub fn new(
        _: Client,
        _: Entity<Conversation>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        Self {
            theme: Theme::dark(),
            focus,
        }
    }
}

impl Render for NotesPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div().size_full().track_focus(&self.focus).child(sheet(
            &self.theme,
            Some("Notes".into()),
            div(),
            cx,
        ))
    }
}
