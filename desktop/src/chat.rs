//! The main conversation window: everything said so far, kept live from the home.
use crate::access::Access;
use crate::composer::{Composer, Readdressed, Sent};
use crate::conversation::{Conversation, Line, News, Taken, describe};
use crate::exchange::{COLUMN, Draw, Exchange, Press, Redrawn, column_in, in_column, is_about};
use crate::home::{self, Client, Event, MAIN, Resync};
use crate::homes::Home;
use crate::lending::{Lending, Program};
use crate::model_picker::ModelPicker;
use crate::pages::{self, Go, OpenPage, Page};
use crate::rows;
use crate::select::ring;
use crate::theme::{LIGHT, SANS, Theme, is_narrow};
use crate::turns::{Turn, Where, chevron, chevron_back, dot, ring_dot, rule};
use futures::StreamExt;
use gpui::{
    AnyElement, App, Bounds, BoxShadow, Context, Entity, EventEmitter, Focusable, FollowMode,
    FontWeight, IntoElement, KeyBinding, ListAlignment, ListState, ParentElement, Pixels, Render,
    Role, SharedString, Styled, Subscription, Window, actions, canvas, div, linear_color_stop,
    linear_gradient, list, prelude::*, px, text,
};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::{Arc, mpsc};
use std::time::Duration;

actions!(chat, [PageUp, PageDown]);

fn has_room(window: &Window) -> bool {
    window.viewport_size().width >= px(ROOM_FOR_TWO)
}

/// How wide the conversation is next to a worker.
fn side(window: &Window) -> Pixels {
    (window.viewport_size().width * 0.34).clamp(px(340.0), px(440.0))
}

/// How wide a worker's page is.
pub fn beside_chat(window: &Window) -> Pixels {
    let all = window.viewport_size().width;
    if has_room(window) {
        all - side(window)
    } else {
        all
    }
}

/// How wide the column with what needs you is, next to the conversation.
fn turns_beside(window: &Window) -> Pixels {
    (window.viewport_size().width * 0.33).clamp(px(340.0), px(430.0))
}

/// How wide the page with an answer's photos is.
pub fn photos_beside(window: &Window) -> Pixels {
    let all = window.viewport_size().width;
    if has_room(window) {
        (all * 0.34).clamp(px(380.0), px(480.0))
    } else {
        all
    }
}

/// Closer to the end than this counts as being there.
const NEAR_END: f32 = 120.0;
/// Closer to the start than this, earlier messages are fetched.
const NEAR_START: f32 = 600.0;
/// Wide enough for the conversation to stay next to a worker you opened.
const ROOM_FOR_TWO: f32 = 1100.0;
/// With less height than this, what needs you is one line above the box until you open it.
const ROOM_FOR_CARD: f32 = 520.0;
/// More than this under "Working on" says less, not more.
const MOST_WORKING: usize = 6;
const FLASHED_FOR: Duration = Duration::from_millis(900);
/// How far Page Up and Page Down go, so a line or two stays to find your place by.
pub const PAGE: f32 = 0.9;
/// How long the message you were taken to stays tinted.
pub const MARKED_FOR: Duration = Duration::from_secs(2);
const TRY_EARLIER_AGAIN: Duration = Duration::from_secs(3);

pub fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("pageup", PageUp, Some("Chat")),
        KeyBinding::new("pagedown", PageDown, Some("Chat")),
    ]);
}

#[derive(Clone, Debug, PartialEq)]
enum Status {
    Connecting,
    Live,
    Offline,
    NeedsSignIn,
    Failed(String),
}

/// What only the window around the conversation can do.
pub enum Homeward {
    /// Open another home, or see which one this is.
    Change,
    SignIn,
}

impl EventEmitter<Homeward> for Chat {}

pub struct Chat {
    theme: Theme,
    pub home: Home,
    conversation: Entity<Conversation>,
    page: Option<OpenPage>,
    /// A photo over all of it.
    photo: Option<OpenPage>,
    /// How wide a line of the conversation is.
    width: f32,
    lines: Vec<Line>,
    list: ListState,
    status: Status,
    resync: mpsc::Sender<Resync>,
    composer: Entity<Composer>,
    picker: Entity<ModelPicker>,
    _picking: Subscription,
    seen: Rc<RefCell<Seen>>,
    exchange: Entity<Exchange>,
    lending: Entity<Lending>,
    earlier: Earlier,
    /// The message you were taken to, tinted for a moment.
    marked: Option<String>,
    /// The worker whose card is open, when you picked one.
    chosen: Option<String>,
    /// Whether you folded the card above the box, or opened it. Until then its room decides.
    folded: Option<bool>,
    /// The worker whose card you were just taken to.
    flashed: Option<String>,
    _watching: [Subscription; 6],
}

/// Fetching earlier messages.
enum Earlier {
    /// Ready to, once the list has been drawn since this many frames: until then it doesn't know
    /// how far from the start it is.
    After(usize),
    Asked,
}

/// Where the lines were painted last frame, to draw again once they moved.
#[derive(Default)]
struct Seen {
    /// Lines placed in the frame being painted.
    placing: HashMap<usize, Bounds<Pixels>>,
    /// Lines of the last whole frame.
    placed: HashMap<usize, Bounds<Pixels>>,
    painted: bool,
    frames: usize,
}

impl Chat {
    pub fn new(
        access: Arc<Access>,
        program: Option<Program>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let conversation = cx.new(|_| Conversation::default());
        let client = Client::new(access.clone());
        let exchange = cx.new(|cx| Exchange::new(client.clone(), conversation.clone(), cx));
        let composer = cx.new(|cx| Composer::new(&exchange, MAIN.into(), "Message Paper Aero", cx));
        // On a phone that would bring up the keyboard over the conversation.
        if !cfg!(target_os = "ios") {
            let focus = composer.read(cx).focus_handle(cx);
            window.focus(&focus, cx);
        }
        let picker = cx.new(|cx| ModelPicker::new(client.clone(), window, cx));
        let picking = cx.subscribe_in(&picker, window, |chat, _, go: &Go, window, cx| {
            chat.go(go.clone(), window, cx)
        });
        let (events, mut incoming) = futures::channel::mpsc::unbounded();
        let (resync, resyncs) = mpsc::channel();
        let home = access.home.clone();
        home::follow(access, events, resyncs);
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
        let watching = [
            cx.observe(&conversation, |chat, _, cx| chat.refresh(cx)),
            cx.subscribe(&exchange, |chat, _, Redrawn(id), cx| chat.redraw(id, cx)),
            cx.subscribe_in(&exchange, window, |chat, _, go: &Go, window, cx| {
                chat.go(go.clone(), window, cx)
            }),
            cx.subscribe(&composer, |chat, _, _: &Sent, cx| chat.scroll_to_end(cx)),
            cx.subscribe(&composer, |_, _, _: &Readdressed, cx| cx.notify()),
            cx.subscribe_in(&exchange, window, |chat, _, press: &Press, window, cx| {
                chat.press(press, window, cx)
            }),
        ];
        Self {
            theme: Theme::dark(),
            home,
            conversation,
            page: None,
            photo: None,
            width: COLUMN,
            lines: Vec::new(),
            list,
            status: Status::Connecting,
            resync,
            seen: Rc::default(),
            composer,
            exchange,
            lending: cx.new(|cx| Lending::new(program, cx)),
            earlier: Earlier::After(0),
            marked: None,
            chosen: None,
            folded: None,
            flashed: None,
            _watching: watching,
            picker,
            _picking: picking,
        }
    }

    fn take(&mut self, event: Event, cx: &mut Context<Self>) {
        match event {
            Event::Opened(opened) => {
                self.conversation.update(cx, |conversation, cx| {
                    conversation.open(opened);
                    cx.emit(News::NotesChanged);
                    cx.emit(News::ConnectionsChanged);
                    cx.emit(News::Draft {
                        place: MAIN.into(),
                        from: String::new(),
                    });
                    cx.notify();
                });
                self.lines = self.conversation.read(cx).lines();
                self.list.reset(self.lines.len());
                self.list.scroll_to_end();
                self.earlier = Earlier::After(self.frames());
                self.status = Status::Live;
                self.picker.update(cx, |picker, cx| picker.load(cx));
            }
            Event::Update(update) => {
                if matches!(update, home::Update::Now { .. }) {
                    self.status = Status::Live;
                }
                self.take_update(update, cx);
            }
            Event::Lost => self.status = Status::Offline,
            Event::NeedsSignIn => self.status = Status::NeedsSignIn,
            Event::Failed(error) => self.status = Status::Failed(error),
        }
        cx.notify();
    }

    fn take_update(&mut self, update: home::Update, cx: &mut Context<Self>) {
        let news = match &update {
            home::Update::Notes => Some(News::NotesChanged),
            home::Update::Connected => Some(News::ConnectionsChanged),
            home::Update::Draft { draft, device } => Some(News::Draft {
                place: draft.place.clone(),
                from: device.clone(),
            }),
            _ => None,
        };
        let taken = self.conversation.update(cx, |conversation, cx| {
            let taken = conversation.take(update);
            if let Some(news) = news {
                cx.emit(news);
            }
            if taken == Taken::Changed {
                cx.notify();
            }
            taken
        });
        if let Taken::Behind(rev) = taken {
            let _ = self.resync.send(Resync(rev));
        }
    }

    fn refresh(&mut self, cx: &mut Context<Self>) {
        let lines = self.conversation.read(cx).lines();
        rows::settle(&self.list, &self.lines, &lines, |line| &line.message.id);
        self.lines = lines;
        // It was answered somewhere else, so the next words are for the conversation again.
        let to = self.composer.read(cx).to().map(str::to_string);
        if to.is_some_and(|id| self.turns(cx).iter().all(|turn| turn.id() != id)) {
            self.composer
                .update(cx, |composer, cx| composer.write_to(None, cx));
        }
        cx.notify();
    }

    fn redraw(&mut self, id: &str, cx: &mut Context<Self>) {
        for (index, _) in self
            .lines
            .iter()
            .enumerate()
            .filter(|(_, line)| is_about(line, id))
        {
            self.list.remeasure_items(index..index + 1);
        }
        cx.notify();
    }

    fn turns(&self, cx: &App) -> Vec<Turn> {
        Turn::all(self.conversation.read(cx).workers())
    }

    fn choose(&mut self, worker: &str, cx: &mut Context<Self>) {
        self.chosen = Some(worker.to_string());
        cx.notify();
    }

    fn fold(&mut self, folded: bool, cx: &mut Context<Self>) {
        self.folded = Some(folded);
        if !folded {
            self.composer
                .update(cx, |composer, cx| composer.write_to(None, cx));
        }
        cx.notify();
    }

    fn press(&mut self, press: &Press, window: &mut Window, cx: &mut Context<Self>) {
        match press {
            // With the work next to the conversation, its card is on its own page.
            Press::Bring(id) if self.beside(window) => {
                self.go(Go::Page(Page::Work(id.clone())), window, cx)
            }
            Press::Bring(id) => {
                self.choose(id, cx);
                self.fold(false, cx);
                self.flashed = Some(id.clone());
                cx.spawn(async move |chat, cx| {
                    cx.background_executor().timer(FLASHED_FOR).await;
                    let _ = chat.update(cx, |chat, cx| {
                        chat.flashed = None;
                        cx.notify();
                    });
                })
                .detach();
            }
            // The page of the work has a box of its own.
            Press::Answer(id) if self.page.is_none() || self.along(window) => {
                let turn = self.turns(cx).into_iter().find(|turn| turn.id() == id);
                let Some(turn) = turn else { return };
                self.choose(id, cx);
                let to = Some((turn.worker.id, turn.worker.title));
                self.composer
                    .update(cx, |composer, cx| composer.write_to(to, cx));
                let focus = self.composer.read(cx).focus_handle(cx);
                window.focus(&focus, cx);
            }
            Press::Answer(_) => {}
        }
    }

    fn frames(&self) -> usize {
        self.seen.borrow().frames
    }

    fn scroll(&mut self, pages: f32, cx: &mut Context<Self>) {
        if self.page.is_none() {
            rows::page(&self.list, pages);
            cx.notify();
        }
    }

    fn at_end(&self) -> bool {
        self.frames() == 0 || rows::from_end(&self.list) < px(NEAR_END)
    }

    fn scroll_to_end(&mut self, cx: &mut Context<Self>) {
        self.list.scroll_to_end();
        cx.notify();
    }

    /// Fetches earlier messages once you are near the first one. Called for each frame, since a
    /// short conversation can be near its start without any scrolling.
    fn load_earlier_when_near(&mut self, cx: &mut Context<Self>) {
        let drawn = matches!(self.earlier, Earlier::After(frames) if self.frames() > frames);
        let wanted = drawn
            && rows::from_start(&self.list) < px(NEAR_START)
            && self.conversation.read(cx).has_more(MAIN);
        if !wanted {
            return;
        }
        self.earlier = Earlier::Asked;
        let client = self.exchange.read(cx).client.clone();
        let loading = self.conversation.update(cx, |conversation, cx| {
            conversation.load_earlier(MAIN, client, cx)
        });
        cx.spawn(async move |chat, cx| {
            if loading.await.is_err() {
                cx.background_executor().timer(TRY_EARLIER_AGAIN).await;
            }
            let _ = chat.update(cx, |chat, cx| {
                chat.earlier = Earlier::After(chat.frames());
                cx.notify();
            });
        })
        .detach();
    }

    /// Takes you to something said here, fetching back to it first if need be.
    fn show(&mut self, ord: i64, window: &mut Window, cx: &mut Context<Self>) {
        let client = self.exchange.read(cx).client.clone();
        let loading = self.conversation.update(cx, |conversation, cx| {
            conversation.load_back_to(MAIN, ord, client, cx)
        });
        cx.spawn_in(window, async move |chat, cx| {
            // What didn't load isn't here to go to, and the conversation says it is offline.
            let _ = loading.await;
            let _ = chat.update_in(cx, |chat, window, cx| chat.show_loaded(ord, window, cx));
        })
        .detach();
    }

    fn show_loaded(&mut self, ord: i64, window: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.id_at(ord) else { return };
        self.list.pause_following_tail();
        self.marked = Some(id.clone());
        cx.notify();
        rows::after_drawing(window, cx, move |chat: &mut Self, _, cx| {
            if let Some(index) = chat.lines.iter().position(|line| line.message.id == id) {
                rows::centre(&chat.list, index);
                cx.notify();
            }
        });
        cx.spawn(async move |chat, cx| {
            cx.background_executor().timer(MARKED_FOR).await;
            let _ = chat.update(cx, |chat, cx| {
                if chat.id_at(ord) == chat.marked {
                    chat.marked = None;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn id_at(&self, ord: i64) -> Option<String> {
        self.lines
            .iter()
            .find(|line| line.message.ord == ord)
            .map(|line| line.message.id.clone())
    }

    pub fn go(&mut self, go: Go, window: &mut Window, cx: &mut Context<Self>) {
        match go {
            Go::Close if self.photo.is_some() => {
                self.photo = None;
                self.take_keyboard(window, cx);
                cx.notify();
            }
            Go::Close => self.close(window, cx),
            Go::Message { place, ord } if place == MAIN => {
                self.close(window, cx);
                self.show(ord, window, cx);
            }
            Go::Message { place, ord } => self.open(Page::Work(place), Some(ord), window, cx),
            Go::Page(page @ Page::Photo { .. }) => {
                self.photo = Some(self.make(page, None, window, cx));
                cx.notify();
            }
            Go::Page(page) => {
                let there = self.page.as_ref().is_some_and(|open| open.page == page);
                if !there {
                    self.open(page, None, window, cx)
                }
            }
        }
    }

    /// Puts the keyboard where it was: in the page that is open, or in the box.
    pub fn take_keyboard(&self, window: &mut Window, cx: &mut App) {
        let focus = match self.photo.as_ref().or(self.page.as_ref()) {
            Some(page) => page.focus.clone(),
            None if cfg!(target_os = "ios") => return window.blur(cx),
            None => self.composer.read(cx).focus_handle(cx),
        };
        window.focus(&focus, cx);
    }

    fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.page = None;
        self.take_keyboard(window, cx);
        cx.notify();
    }

    fn open(&mut self, page: Page, at: Option<i64>, window: &mut Window, cx: &mut Context<Self>) {
        // The old page goes first, so its box has saved its draft when the new one reads it.
        self.page = None;
        self.page = Some(self.make(page, at, window, cx));
        cx.notify();
    }

    fn make(
        &self,
        page: Page,
        at: Option<i64>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> OpenPage {
        pages::open(
            page,
            at,
            self.exchange.clone(),
            self.lending.clone(),
            self.picker.read(cx).models.clone(),
            window,
            cx,
        )
    }

    /// Whether the conversation stays next to the page that is open.
    fn beside(&self, window: &Window) -> bool {
        let work = self
            .page
            .as_ref()
            .is_some_and(|open| matches!(open.page, Page::Work(_)));
        work && has_room(window)
    }

    /// Whether an answer's photos stand next to the conversation, which goes on as it was.
    fn along(&self, window: &Window) -> bool {
        let photos = self
            .page
            .as_ref()
            .is_some_and(|open| matches!(open.page, Page::Photos(_)));
        photos && has_room(window)
    }

    fn render_nav(&self, narrow: bool, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        // Under a page it would still take the keyboard, and with nothing in it yet it has no
        // line for the names next to it to stand on.
        let picking = self.page.is_none() && self.picker.read(cx).models.read(cx).all.is_some();
        div()
            .id("nav")
            .role(Role::Navigation)
            .aria_label("Pages")
            .flex()
            .flex_none()
            .items_center()
            .gap(px(if narrow { 20.0 } else { 24.0 }))
            .when(narrow, |nav| nav.w_full().overflow_x_scroll())
            .children(picking.then(|| self.picker.clone()))
            .children(pages::NAV.iter().map(|(name, page)| {
                div()
                    .id(*name)
                    .role(Role::Link)
                    .aria_label(*name)
                    .cursor_pointer()
                    .text_size(px(15.0))
                    .text_color(theme.ink_2)
                    .hover(|link| link.text_color(theme.ink))
                    .child(*name)
                    .on_click(cx.listener(move |chat, _, window, cx| {
                        chat.go(Go::Page(page.clone()), window, cx)
                    }))
            }))
            .child(
                div()
                    .id("home")
                    .role(Role::Link)
                    .aria_label(SharedString::from(format!("Home: {}", self.home.name())))
                    .cursor_pointer()
                    .text_size(px(15.0))
                    .text_color(theme.ink_2)
                    .hover(|link| link.text_color(theme.ink))
                    .child("Home")
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Homeward::Change))),
            )
            .into_any_element()
    }

    fn status_words(&self) -> Option<String> {
        match &self.status {
            Status::Live => None,
            Status::Connecting => Some(format!("Connecting to {}", self.home.name())),
            Status::Offline => Some("Offline. Trying again.".into()),
            Status::NeedsSignIn => Some("Signed out.".into()),
            Status::Failed(error) => Some(format!(
                "Can’t open {}. Trying again. ({error})",
                self.home.name()
            )),
        }
    }

    /// The way back in, when the home doesn't know this computer.
    fn render_sign_in(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let theme = &self.theme;
        (self.status == Status::NeedsSignIn).then(|| {
            ring(div().id("sign-in"), theme)
                .role(Role::Button)
                .tab_index(0)
                .flex_none()
                .rounded(px(6.0))
                .cursor_pointer()
                .text_size(px(13.0))
                .font_weight(FontWeight::BOLD)
                .text_color(theme.ink)
                .underline()
                .child("Sign in")
                .on_click(cx.listener(|_, _, _, cx| cx.emit(Homeward::SignIn)))
                .into_any_element()
        })
    }

    /// What needs you next to the conversation: one of them open, the others in short, and what is
    /// being worked on.
    fn render_turns(&self, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let width = turns_beside(window);
        let turns = self.turns(cx);
        let open = self.open_turn(&turns);
        let headline = match turns.len() {
            0 => "Nothing needs you".to_string(),
            1 => "1 needs you".to_string(),
            many => format!("{many} need you"),
        };
        let draw = Draw::new(&self.exchange, f32::from(width) - 84.0, cx);
        div()
            .id("turns")
            .role(Role::Complementary)
            .aria_label("What needs you")
            .absolute()
            .top_0()
            .right_0()
            .bottom_0()
            .w(width)
            .overflow_y_scroll()
            .bg(theme.panel)
            .border_l_1()
            .border_color(theme.line)
            .px(px(22.0))
            .pt(px(if cfg!(target_os = "macos") {
                36.0
            } else {
                20.0
            }))
            .pb(px(32.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .id("turns-title")
                    .role(Role::Heading)
                    .aria_level(2)
                    .aria_label(SharedString::from(headline.clone()))
                    .mb(px(18.0))
                    .font_family(LIGHT)
                    .text_size(px(34.0))
                    .line_height(px(42.0))
                    .child(SharedString::from(headline)),
            )
            .children(open.map(|turn| self.lit(turn, draw.turn(turn, Where::Beside))))
            .children(
                turns
                    .iter()
                    .filter(|turn| Some(turn.id()) != open.map(Turn::id))
                    .map(|turn| self.render_other(turn, cx)),
            )
            .children(self.render_working(cx))
            .into_any_element()
    }

    fn open_turn<'a>(&self, turns: &'a [Turn]) -> Option<&'a Turn> {
        turns
            .iter()
            .find(|turn| Some(turn.id()) == self.chosen.as_deref())
            .or(turns.first())
    }

    /// A card, with an edge for a moment when you were taken to it.
    fn lit(&self, turn: &Turn, card: AnyElement) -> gpui::Div {
        let lit = self.flashed.as_deref() == Some(turn.id());
        div()
            .rounded(px(16.0))
            .border_2()
            .border_color(if lit {
                self.theme.accent
            } else {
                gpui::transparent_black()
            })
            .child(card)
    }

    fn render_other(&self, turn: &Turn, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let id = turn.worker.id.clone();
        let raised = theme.raised;
        div()
            .id(SharedString::from(format!("other-{id}")))
            .role(Role::Button)
            .aria_label(SharedString::from(format!(
                "{}. {}",
                turn.worker.title, turn.question
            )))
            .cursor_pointer()
            .flex()
            .gap(px(9.0))
            .px(px(20.0))
            .py(px(15.0))
            .border_b_1()
            .border_color(theme.line)
            .hover(move |row| row.bg(raised))
            .child(div().pt(px(5.0)).child(ring_dot(theme.accent)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .text_size(px(13.0))
                            .line_height(px(18.0))
                            .text_color(theme.ink_2)
                            .child(SharedString::from(turn.worker.title.clone())),
                    )
                    .child(
                        div()
                            .text_size(px(16.0))
                            .line_height(px(22.0))
                            .line_clamp(2)
                            .child(SharedString::from(turn.question.clone())),
                    ),
            )
            .on_click(cx.listener(move |chat, _, _, cx| chat.choose(&id, cx)))
            .into_any_element()
    }

    fn render_working(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let theme = &self.theme;
        let working: Vec<(String, String, String)> = self
            .conversation
            .read(cx)
            .working()
            .into_iter()
            .map(|worker| (worker.id.clone(), worker.title.clone(), describe(worker)))
            .collect();
        let rest = working.len().saturating_sub(MOST_WORKING);
        let quiet = |words: String| {
            div()
                .text_size(px(13.0))
                .line_height(px(18.0))
                .text_color(theme.ink_3)
                .child(SharedString::from(words))
        };
        (!working.is_empty()).then(|| {
            div()
                .mt(px(34.0))
                .flex()
                .flex_col()
                .child(quiet("Working on".into()).mb(px(4.0)))
                .children(
                    working
                        .into_iter()
                        .take(MOST_WORKING)
                        .map(|(id, title, words)| {
                            div()
                                .id(SharedString::from(format!("working-{id}")))
                                .role(Role::Link)
                                .aria_label(SharedString::from(format!("{title}. {words}")))
                                .cursor_pointer()
                                .flex()
                                .items_center()
                                .gap(px(10.0))
                                .min_h(px(56.0))
                                .py(px(7.0))
                                .border_b_1()
                                .border_color(theme.line)
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .child(
                                            div()
                                                .text_size(px(16.0))
                                                .line_height(px(21.0))
                                                .child(SharedString::from(title)),
                                        )
                                        .child(quiet(words)),
                                )
                                .child(chevron(theme.ink_3))
                                .on_click(cx.listener(move |chat, _, window, cx| {
                                    chat.go(Go::Page(Page::Work(id.clone())), window, cx)
                                }))
                        }),
                )
                .children((rest > 0).then(|| quiet(format!("And {rest} more")).mt(px(12.0))))
                .into_any_element()
        })
    }

    /// Above the box, where there's no room beside the conversation: what needs you, one at a time,
    /// or else one line about what is going on.
    fn render_above(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        if has_room(window) && !self.along(window) {
            return None;
        }
        let turns = self.turns(cx);
        let Some(turn) = self.open_turn(&turns) else {
            return self.render_busy(cx);
        };
        let small = window.viewport_size().height - window.insets().ime.bottom < px(ROOM_FOR_CARD);
        let shut = self.composer.read(cx).to().is_some() || self.folded.unwrap_or(small);
        let body = if shut {
            self.render_shut(turn, turns.len(), cx)
        } else {
            let steps = self.render_steps(turn, &turns, cx);
            let card = Draw::new(&self.exchange, self.width, cx).turn_with(
                turn,
                Where::Tight,
                Some(steps),
            );
            self.lit(turn, card).into_any_element()
        };
        Some(div().mb(px(8.0)).child(body).into_any_element())
    }

    /// "1 of 3", with the way to the others and to fold the card away.
    fn render_steps(&self, open: &Turn, turns: &[Turn], cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let count = turns.len();
        let place = turns.iter().position(|turn| turn == open).unwrap_or(0);
        let ink = theme.ink;
        let button = |id: &'static str, label: &'static str, icon: AnyElement| {
            div()
                .id(id)
                .role(Role::Button)
                .aria_label(label)
                .size(px(36.0))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |button| button.text_color(ink))
                .child(icon)
        };
        let to = |by: usize| {
            let id = turns[(place + by) % count].worker.id.clone();
            cx.listener(move |chat: &mut Self, _: &gpui::ClickEvent, _, cx| chat.choose(&id, cx))
        };
        let (before, next) = (to(count - 1), to(1));
        div()
            .flex_none()
            .flex()
            .items_center()
            .mt(px(-8.0))
            .mr(px(-10.0))
            .when(count > 1, |steps| {
                let back = chevron_back(theme.ink_2).into_any_element();
                let on = chevron(theme.ink_2).into_any_element();
                steps
                    .child(button("turn-before", "The one before", back).on_click(before))
                    .child(SharedString::from(format!("{} of {count}", place + 1)))
                    .child(button("turn-next", "The next one", on).on_click(next))
            })
            .child(
                button(
                    "turn-fold",
                    "Fold away",
                    crate::select::arrow(theme.ink_2, false).into_any_element(),
                )
                .on_click(cx.listener(|chat, _, _, cx| chat.fold(true, cx))),
            )
            .into_any_element()
    }

    fn render_shut(&self, turn: &Turn, count: usize, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let headline = if count == 1 {
            "1 needs you".to_string()
        } else {
            format!("{count} need you")
        };
        div()
            .id("turn-shut")
            .role(Role::Button)
            .aria_expanded(false)
            .aria_label(SharedString::from(format!("{headline}. {}", turn.question)))
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(10.0))
            .min_h(px(48.0))
            .px(px(16.0))
            .bg(theme.card)
            .rounded(px(14.0))
            .text_size(px(15.0))
            .line_height(px(21.0))
            .child(dot(theme.accent))
            .child(
                div()
                    .flex_none()
                    .font_weight(FontWeight::BOLD)
                    .child(SharedString::from(headline)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .text_color(theme.ink_2)
                    .child(SharedString::from(turn.question.clone())),
            )
            .on_click(cx.listener(|chat, _, _, cx| chat.fold(false, cx)))
            .into_any_element()
    }

    fn render_busy(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let theme = &self.theme;
        let working = self.conversation.read(cx).working();
        let first = working.first()?;
        let id = first.id.clone();
        let words = match working.len() {
            1 => format!("Working on {}", first.title),
            many => format!("Working on {} and {} more", first.title, many - 1),
        };
        let line = div()
            .id("busy")
            .role(Role::Link)
            .aria_label(SharedString::from(words.clone()))
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(10.0))
            .min_h(px(44.0))
            .px(px(18.0))
            .text_size(px(13.0))
            .text_color(theme.ink_2)
            .child(dot(theme.ink_3).size(px(8.0)))
            .child(
                div()
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .child(SharedString::from(words)),
            )
            .on_click(cx.listener(move |chat, _, window, cx| {
                chat.go(Go::Page(Page::Work(id.clone())), window, cx)
            }));
        Some(line.into_any_element())
    }

    fn render_line(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let Some(line) = self.lines.get(index) else {
            return div().into_any_element();
        };
        let body = Draw::new(&self.exchange, self.width, cx).line(line);
        let marked = self.marked.as_ref() == Some(&line.message.id);
        let seen = self.seen.clone();
        let last = index + 1 == self.lines.len();
        div()
            .relative()
            .w_full()
            .pt(px(line.above))
            .when(last, |row| row.pb(px(28.0)))
            .when_some(line.rule.as_ref(), |row, above| {
                let above = rule(&self.theme, above.name.as_deref(), &above.time);
                row.child(in_column(&self.theme, false, above.into_any_element()))
            })
            .child(in_column(&self.theme, marked, body))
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

    fn render_latest(&self, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        div()
            .absolute()
            .bottom(px(8.0))
            .w_full()
            .flex()
            .justify_center()
            .child(
                div()
                    .id("latest")
                    .role(Role::Button)
                    .aria_label("Latest")
                    .h(px(44.0))
                    .px(px(20.0))
                    .flex()
                    .items_center()
                    .cursor_pointer()
                    .rounded_full()
                    .bg(theme.float)
                    .shadow(vec![
                        BoxShadow::new(px(0.0), px(8.0), gpui::black().opacity(0.45))
                            .blur_radius(px(24.0)),
                    ])
                    .text_size(px(13.0))
                    .font_weight(FontWeight::BOLD)
                    .hover(|latest| latest.bg(theme.line))
                    .child("Latest")
                    .on_click(cx.listener(|chat, _, _, cx| chat.scroll_to_end(cx))),
            )
            .into_any_element()
    }

    /// The conversation, or what stands there before anything is said.
    fn render_talk(&self, beside: bool, cx: &mut Context<Self>) -> AnyElement {
        if self.lines.is_empty() && self.status == Status::Live {
            return self.render_empty();
        }
        let seen = self.seen.clone();
        div()
            .relative()
            .flex_1()
            .min_h_0()
            .overflow_hidden()
            .child(
                canvas(
                    move |_, _, _| {
                        let mut seen = seen.borrow_mut();
                        seen.painted = true;
                        seen.frames += 1;
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full(),
            )
            .child(
                list(
                    self.list.clone(),
                    cx.processor(move |chat, index, _, cx| chat.render_line(index, cx)),
                )
                .size_full(),
            )
            .child(
                // What scrolls away goes softly under the top.
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .w_full()
                    .h(px(20.0))
                    .bg(linear_gradient(
                        180.0,
                        linear_color_stop(self.theme.base, 0.0),
                        linear_color_stop(self.theme.base.opacity(0.0), 1.0),
                    )),
            )
            .when(!self.at_end() && !beside, |talk| {
                talk.child(self.render_latest(cx))
            })
            .into_any_element()
    }

    fn render_empty(&self) -> AnyElement {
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
                    .text_color(self.theme.ink_2)
                    .child(text!("What are we making?")),
            )
            .into_any_element()
    }

    fn render_top(
        &self,
        beside: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let theme = &self.theme;
        let narrow = is_narrow(window);
        // On a phone the conversation needs the room more while you type.
        if narrow && window.insets().ime.bottom > px(0.0) {
            return None;
        }
        let top = if narrow {
            8.0
        } else if cfg!(target_os = "macos") {
            36.0
        } else {
            20.0
        };
        let title = div()
            .id("title")
            .role(Role::Heading)
            .font_family(LIGHT)
            .text_size(px(28.0))
            .line_height(px(34.0));
        let bar = div().flex().justify_center().px(px(24.0)).pt(px(top));
        if beside {
            let beside = bar
                .pb(px(12.0))
                .child(
                    title
                        .aria_level(2)
                        .w_full()
                        .text_color(theme.ink_2)
                        .child("Chat"),
                )
                .into_any_element();
            return Some(beside);
        }
        let nav = self.render_nav(narrow, cx);
        let (nav, below) = if narrow {
            (None, Some(nav))
        } else {
            (Some(nav), None)
        };
        let bar = bar
            .flex_col()
            .items_center()
            .gap(px(6.0))
            .pb(px(if narrow { 10.0 } else { 16.0 }))
            .child(
                div()
                    .w_full()
                    .max_w(px(COLUMN))
                    .flex()
                    .items_baseline()
                    .gap(px(16.0))
                    .child(
                        title
                            .aria_level(1)
                            .aria_label("Paper Aero")
                            .child("Paper Aero"),
                    )
                    .when_some(self.status_words(), |bar, status| {
                        bar.child(
                            div()
                                .id("status")
                                .role(Role::Status)
                                .aria_label(SharedString::from(status.clone()))
                                .min_w_0()
                                .text_size(px(13.0))
                                .text_color(theme.ink_3)
                                .child(status),
                        )
                    })
                    .children(self.render_sign_in(cx))
                    .child(div().flex_1())
                    .children(nav),
            )
            .children(below)
            .into_any_element();
        Some(bar)
    }

    fn render_foot(&self, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let above = self.render_above(window, cx);
        div()
            .flex()
            .justify_center()
            .px(px(if is_narrow(window) { 12.0 } else { 24.0 }))
            .pb(px(if is_narrow(window) { 8.0 } else { 20.0 }))
            .child(
                div()
                    .w_full()
                    .max_w(px(COLUMN))
                    .flex()
                    .flex_col()
                    .children(above)
                    .child(self.composer.clone()),
            )
            .into_any_element()
    }

    /// What this frame shows was worked out from where things were in the last one. Draws again if
    /// they moved.
    fn settle_after_drawing(&self, window: &mut Window, cx: &mut Context<Self>) {
        {
            let mut seen = self.seen.borrow_mut();
            if std::mem::take(&mut seen.painted) {
                seen.placed = std::mem::take(&mut seen.placing);
            }
        }
        cx.on_next_frame(window, |chat, _, cx| {
            let seen = chat.seen.borrow();
            if seen.painted && seen.placing != seen.placed {
                cx.notify();
            }
        });
    }
}

impl Render for Chat {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let beside = self.beside(window);
        let along = self.along(window);
        let all = window.viewport_size().width;
        let side = side(window);
        let panel = photos_beside(window);
        let turns = !beside && !along && has_room(window) && !self.lines.is_empty();
        let left = match () {
            _ if beside => side,
            _ if along => all - panel,
            _ if turns => all - turns_beside(window),
            _ => all,
        };
        self.width = column_in(left);
        self.load_earlier_when_near(cx);
        self.settle_after_drawing(window, cx);
        let theme = &self.theme;
        div()
            .id("chat")
            .role(Role::Application)
            .aria_label("Paper Aero")
            .size_full()
            .bg(theme.base)
            .text_color(theme.ink)
            .font_family(SANS)
            .relative()
            .key_context("Chat")
            .on_action(cx.listener(|chat, _: &pages::Close, window, cx| {
                if chat.photo.is_some() || chat.page.is_some() {
                    chat.go(Go::Close, window, cx)
                }
            }))
            .on_action(cx.listener(|chat, _: &pages::OpenSearch, window, cx| {
                chat.go(Go::Page(Page::Search), window, cx)
            }))
            .on_action(cx.listener(|chat, _: &PageUp, _, cx| chat.scroll(-PAGE, cx)))
            .on_action(cx.listener(|chat, _: &PageDown, _, cx| chat.scroll(PAGE, cx)))
            .on_action(cx.listener(|chat, _: &pages::NextStop, window, cx| {
                match chat.photo.as_ref().or(chat.page.as_ref()) {
                    Some(page) => pages::step(&page.focus, false, window, cx),
                    None => window.focus_next(cx),
                }
            }))
            .on_action(cx.listener(|chat, _: &pages::PreviousStop, window, cx| {
                match chat.photo.as_ref().or(chat.page.as_ref()) {
                    Some(page) => pages::step(&page.focus, true, window, cx),
                    None => window.focus_prev(cx),
                }
            }))
            .child(
                div()
                    .h_full()
                    .flex()
                    .flex_col()
                    .map(|column| {
                        if beside || along {
                            column.w(left).border_r_1().border_color(theme.line)
                        } else {
                            column.w(left)
                        }
                    })
                    .children(self.render_top(beside, window, cx))
                    .child(self.render_talk(beside, cx))
                    .when(!beside, |column| column.child(self.render_foot(window, cx))),
            )
            .children(turns.then(|| self.render_turns(window, cx)))
            .children(self.page.as_ref().map(|page| {
                div()
                    .absolute()
                    .top_0()
                    .right_0()
                    .bottom_0()
                    .left(if beside || along { left } else { px(0.0) })
                    .occlude()
                    .bg(theme.base)
                    .child(page.view.clone())
            }))
            .children(self.photo.as_ref().map(|photo| {
                div()
                    .absolute()
                    .inset_0()
                    .occlude()
                    .child(photo.view.clone())
            }))
    }
}
