//! Pages that open on top of the conversation: a worker's work, notes, models and search.
mod models;
mod notes;
mod search;
mod work;

use crate::chat::Chat;
use crate::conversation::Conversation;
use crate::home::Client;
use crate::models::ModelChoices;
use crate::theme::{LIGHT, Theme};
use gpui::{
    AnyElement, AnyView, App, Context, Entity, EventEmitter, FocusHandle, KeyBinding, Role,
    ScrollHandle, SharedString, Subscription, Window, actions, div, prelude::*, px,
};

actions!(pages, [Close, OpenSearch, NextStop, PreviousStop]);

pub const COLUMN: f32 = 760.0;

#[derive(Clone, Debug, PartialEq)]
pub enum Page {
    /// A worker, by its id.
    Work(String),
    Notes,
    Models,
    Search,
}

pub const NAV: [(&str, Page); 3] = [
    ("Notes", Page::Notes),
    ("Models", Page::Models),
    ("Search", Page::Search),
];

/// Where a page wants to go next. A page emits this; the window follows it.
#[derive(Clone, Debug, PartialEq)]
pub enum Go {
    Close,
    Page(Page),
    /// Something said in `place` (the main conversation or a worker), by its `ord`.
    Message {
        place: String,
        ord: i64,
    },
}

pub struct OpenPage {
    pub view: AnyView,
    _going: Subscription,
}

pub fn bind_keys(cx: &mut App) {
    let find = if cfg!(target_os = "macos") {
        "cmd-f"
    } else {
        "ctrl-f"
    };
    cx.bind_keys([
        KeyBinding::new("escape", Close, Some("Chat")),
        KeyBinding::new(find, OpenSearch, Some("Chat")),
        KeyBinding::new("tab", NextStop, Some("Chat")),
        KeyBinding::new("shift-tab", PreviousStop, Some("Chat")),
    ]);
}

/// Moves the keyboard to the next or previous thing in `page`, passing over the conversation that
/// lies under it.
pub fn step(page: &FocusHandle, back: bool, window: &mut Window, cx: &mut App) {
    let start = window.focused(cx);
    loop {
        if back {
            window.focus_prev(cx)
        } else {
            window.focus_next(cx)
        }
        let now = window.focused(cx);
        if now.is_none() || now == start || page.contains_focused(window, cx) {
            return;
        }
    }
}

pub fn open(
    page: Page,
    client: Client,
    models: Entity<ModelChoices>,
    conversation: Entity<Conversation>,
    window: &mut Window,
    cx: &mut Context<Chat>,
) -> OpenPage {
    match page {
        Page::Work(id) => {
            let view = cx.new(|cx| work::WorkPage::new(id, client, conversation, window, cx));
            opened(view, window, cx)
        }
        Page::Notes => {
            let view = cx.new(|cx| notes::NotesPage::new(client, conversation, window, cx));
            opened(view, window, cx)
        }
        Page::Models => {
            let view = cx.new(|cx| models::ModelsPage::new(models, window, cx));
            opened(view, window, cx)
        }
        Page::Search => {
            let view = cx.new(|cx| search::SearchPage::new(client, window, cx));
            opened(view, window, cx)
        }
    }
}

fn opened<V: Render + EventEmitter<Go>>(
    view: Entity<V>,
    window: &mut Window,
    cx: &mut Context<Chat>,
) -> OpenPage {
    let going = cx.subscribe_in(&view, window, |chat, _, go: &Go, window, cx| {
        chat.go(go.clone(), window, cx)
    });
    OpenPage {
        view: view.into(),
        _going: going,
    }
}

/// A page's frame: it scrolls, holds one column and has a close button at the top right. The page
/// must focus something of its own when it opens, or Escape has nowhere to start from.
pub fn sheet<V: Render + EventEmitter<Go>>(
    theme: &Theme,
    title: Option<SharedString>,
    body: impl IntoElement,
    cx: &mut Context<V>,
) -> AnyElement {
    scrolled_sheet(theme, title, body, None, cx)
}

/// A `sheet` whose scrolling the page can follow and change.
pub fn scrolled_sheet<V: Render + EventEmitter<Go>>(
    theme: &Theme,
    title: Option<SharedString>,
    body: impl IntoElement,
    scroll: Option<&ScrollHandle>,
    cx: &mut Context<V>,
) -> AnyElement {
    div()
        .size_full()
        .relative()
        .child(
            div()
                .id("sheet")
                .size_full()
                .overflow_y_scroll()
                .when_some(scroll, |sheet, scroll| sheet.track_scroll(scroll))
                .flex()
                .flex_col()
                .items_center()
                .child(
                    div()
                        .w_full()
                        .max_w(px(COLUMN + 48.0))
                        .px(px(24.0))
                        .pt(px(72.0))
                        .pb(px(80.0))
                        .flex()
                        .flex_col()
                        .children(title.map(|title| {
                            div()
                                .id("page-title")
                                .role(Role::Heading)
                                .aria_level(1)
                                .mb(px(28.0))
                                .font_family(LIGHT)
                                .text_size(px(40.0))
                                .line_height(px(46.0))
                                .child(title)
                        }))
                        .child(body),
                ),
        )
        .child(
            div()
                .id("close")
                .role(Role::Button)
                .aria_label("Close")
                .absolute()
                .top(px(14.0))
                .right(px(14.0))
                .size(px(44.0))
                .rounded_full()
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .bg(theme.base)
                .text_size(px(24.0))
                .text_color(theme.ink_2)
                .hover(|close| close.text_color(theme.ink))
                .child("×")
                .on_click(cx.listener(|_, _, _, cx| cx.emit(Go::Close))),
        )
        .into_any_element()
}
