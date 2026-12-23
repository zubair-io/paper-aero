//! Words found anywhere in the conversation, the work and the files.
use super::{Go, sheet};
use crate::home::Client;
use crate::theme::Theme;
use gpui::{Context, EventEmitter, FocusHandle, Window, div, prelude::*};

pub struct SearchPage {
    theme: Theme,
    focus: FocusHandle,
}

impl EventEmitter<Go> for SearchPage {}

impl SearchPage {
    pub fn new(_: Client, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        Self {
            theme: Theme::dark(),
            focus,
        }
    }
}

impl Render for SearchPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div().size_full().track_focus(&self.focus).child(sheet(
            &self.theme,
            Some("Search".into()),
            div(),
            cx,
        ))
    }
}
