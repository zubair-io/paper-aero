//! One worker: what it was asked, how it is going and what it wrote.
use super::{Go, sheet};
use crate::conversation::Conversation;
use crate::home::Client;
use crate::theme::Theme;
use gpui::{Context, Entity, EventEmitter, FocusHandle, Window, div, prelude::*};

pub struct WorkPage {
    theme: Theme,
    focus: FocusHandle,
}

impl EventEmitter<Go> for WorkPage {}

impl WorkPage {
    pub fn new(
        _: String,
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

impl Render for WorkPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div().size_full().track_focus(&self.focus).child(sheet(
            &self.theme,
            Some("Work".into()),
            div(),
            cx,
        ))
    }
}
