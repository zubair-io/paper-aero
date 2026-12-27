//! Pages that open on top of the conversation: a worker's work, notes, connections, models and search.
mod add_folder;
mod connections;
mod models;
mod notes;
mod photo;
mod photos;
mod search;
mod work;

use crate::chat::Chat;
use crate::exchange::Exchange;
use crate::lending::Lending;
use crate::models::ModelChoices;
use crate::select::ring;
use crate::theme::{LIGHT, Theme};
use gpui::{
    AnyElement, AnyView, App, Context, Div, Entity, EventEmitter, FocusHandle, Focusable,
    FontWeight, KeyBinding, Role, ScrollHandle, SharedString, Stateful, Subscription, Window,
    actions, div, prelude::*, px,
};

actions!(pages, [Close, OpenSearch, NextStop, PreviousStop]);

pub use crate::exchange::COLUMN;
pub use add_folder::{Look, Taker};

#[derive(Clone, Debug, PartialEq)]
pub enum Page {
    /// A worker, by its id.
    Work(String),
    Notes,
    Connections,
    Models,
    Search,
    /// All the photos under an answer, by its id.
    Photos(String),
    /// One of them, over whatever is open.
    Photo {
        of: String,
        id: String,
    },
}

pub const NAV: [(&str, Page); 4] = [
    ("Notes", Page::Notes),
    ("Connections", Page::Connections),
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
    pub page: Page,
    pub view: AnyView,
    /// What holds everything the keyboard can reach in it.
    pub focus: FocusHandle,
    _going: Subscription,
}

pub fn quiet(theme: &Theme, words: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(15.0))
        .line_height(px(21.0))
        .text_color(theme.ink_3)
        .child(words.into())
}

pub fn button(theme: &Theme, id: String, words: impl Into<SharedString>) -> Stateful<Div> {
    let ink = theme.ink;
    let words = words.into();
    ring(div().id(SharedString::from(id)), theme)
        .role(Role::Button)
        .aria_label(words.clone())
        .tab_index(0)
        .min_h(px(44.0))
        .mx(px(-8.0))
        .px(px(6.0))
        .rounded(px(6.0))
        .flex()
        .flex_none()
        .items_center()
        .cursor_pointer()
        .text_size(px(13.0))
        .font_weight(FontWeight::BOLD)
        .text_color(theme.ink_2)
        .hover(move |button| button.text_color(ink))
        .child(words)
}

pub fn bind_keys(cx: &mut App) {
    let find = if cfg!(target_vendor = "apple") {
        "cmd-f"
    } else {
        "ctrl-f"
    };
    cx.bind_keys([
        KeyBinding::new("escape", Close, Some("Chat")),
        KeyBinding::new("left", photo::Previous, Some("Photo")),
        KeyBinding::new("right", photo::Next, Some("Photo")),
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

/// Opens a page. `at` is the message to open a worker's page at, by its `ord`.
pub fn open(
    page: Page,
    at: Option<i64>,
    exchange: Entity<Exchange>,
    lending: Entity<Lending>,
    models: Entity<ModelChoices>,
    window: &mut Window,
    cx: &mut Context<Chat>,
) -> OpenPage {
    let (client, conversation) = {
        let exchange = exchange.read(cx);
        (exchange.client.clone(), exchange.conversation.clone())
    };
    match page.clone() {
        Page::Work(id) => {
            let view = cx.new(|cx| work::WorkPage::new(id, at, exchange, window, cx));
            opened(page, view, window, cx)
        }
        Page::Notes => {
            let view = cx.new(|cx| notes::NotesPage::new(client, conversation, window, cx));
            opened(page, view, window, cx)
        }
        Page::Connections => {
            let view = cx.new(|cx| {
                connections::ConnectionsPage::new(client, conversation, lending, window, cx)
            });
            opened(page, view, window, cx)
        }
        Page::Models => {
            let view = cx.new(|cx| models::ModelsPage::new(models, window, cx));
            opened(page, view, window, cx)
        }
        Page::Search => {
            let view = cx.new(|cx| search::SearchPage::new(client, window, cx));
            opened(page, view, window, cx)
        }
        Page::Photos(of) => {
            let view = cx.new(|cx| photos::PhotosPage::new(of, exchange, window, cx));
            opened(page, view, window, cx)
        }
        Page::Photo { of, id } => {
            let view = cx.new(|cx| photo::PhotoPage::new(&of, &id, exchange, window, cx));
            opened(page, view, window, cx)
        }
    }
}

fn opened<V: Render + Focusable + EventEmitter<Go>>(
    page: Page,
    view: Entity<V>,
    window: &mut Window,
    cx: &mut Context<Chat>,
) -> OpenPage {
    let focus = view.focus_handle(cx);
    let going = cx.subscribe_in(&view, window, |chat, _, go: &Go, window, cx| {
        chat.go(go.clone(), window, cx)
    });
    OpenPage {
        page,
        view: view.into(),
        focus,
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
        .child(column(title, body, scroll))
        .child(close_button(theme, cx))
        .into_any_element()
}

/// One scrolling column under a title.
pub fn column(
    title: Option<SharedString>,
    body: impl IntoElement,
    scroll: Option<&ScrollHandle>,
) -> impl IntoElement {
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
                        .aria_label(title.clone())
                        .mb(px(28.0))
                        .font_family(LIGHT)
                        .text_size(px(40.0))
                        .line_height(px(46.0))
                        .child(title)
                }))
                .child(body),
        )
}

/// The × at a page's top right.
pub fn close_button<V: Render + EventEmitter<Go>>(
    theme: &Theme,
    cx: &mut Context<V>,
) -> AnyElement {
    let ink = theme.ink;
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
        .hover(move |close| close.text_color(ink))
        .child("×")
        .on_click(cx.listener(|_, _, _, cx| cx.emit(Go::Close)))
        .into_any_element()
}
