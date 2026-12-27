//! Where is your Paper Aero? Finds a home, signs this computer in to it, and switches between the
//! ones it knows.
use crate::access::Key;
use crate::homes::{DEVICE, Home, this_computer};
use crate::pages::{Go, column, sheet, step};
use crate::select::ring;
use crate::sign_in::{self, Approval, Found, Place, Standing};
use crate::text_box::{LINE, TextBox, TextBoxEvent};
use crate::theme::{LIGHT, SANS, Theme};
use gpui::{
    AnyElement, App, ClipboardItem, Context, Div, Entity, EventEmitter, FocusHandle, Focusable,
    FontWeight, MouseButton, Role, SharedString, Stateful, Subscription, Task, Window, div,
    prelude::*, px,
};
use std::sync::Arc;
use std::time::Duration;

/// How often to see if the browser came back.
const LOOK_AGAIN: Duration = Duration::from_millis(250);
const HERE: &str = "http://localhost:8787";

/// A home to open from now on, with the key it just gave if it gave one.
pub struct Chosen(pub Home, pub Option<Key>);

/// Paper Aero on this computer, inside this app.
pub struct StartHere;

/// How the one inside this app stands. Without its server there is none.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Own {
    Missing,
    /// It was never started.
    New,
    Known,
    Open,
}

/// A home to take off this computer.
pub struct Forgotten(pub Home);

pub struct Welcome {
    theme: Theme,
    focus: FocusHandle,
    /// The homes this computer knows, and the address of the one that is open behind this.
    homes: Vec<Home>,
    open: Option<String>,
    own: Own,
    address: Entity<TextBox>,
    doing: Doing,
    problem: Option<String>,
    /// Whatever is being asked of a home. Dropping it stops listening for the answer.
    asking: Option<Task<()>>,
    _listening: Subscription,
}

enum Doing {
    Choosing,
    Looking,
    /// A home that needs a link.
    Locked(Home),
    Approving(Arc<Approval<Key>>),
}

impl EventEmitter<Chosen> for Welcome {}
impl EventEmitter<StartHere> for Welcome {}
impl EventEmitter<Forgotten> for Welcome {}
impl EventEmitter<Go> for Welcome {}

impl Focusable for Welcome {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Welcome {
    pub fn new(
        homes: Vec<Home>,
        open: Option<String>,
        own: Own,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let address =
            cx.new(|cx| TextBox::new("home.example.com", cx).named("Its address, or a link"));
        let listening = cx.subscribe(&address, |welcome, _, event, cx| match event {
            TextBoxEvent::Submitted => welcome.find(cx),
            TextBoxEvent::Changed => {
                welcome.problem = None;
                cx.notify();
            }
            TextBoxEvent::Pasted(_) => {}
        });
        let focus = cx.focus_handle();
        // The first thing to press is starting here, not typing an address.
        let first = match own {
            Own::New => focus.clone(),
            _ => address.focus_handle(cx),
        };
        window.focus(&first, cx);
        Self {
            theme: Theme::dark(),
            focus,
            homes,
            open,
            own,
            address,
            doing: Doing::Choosing,
            problem: None,
            asking: None,
            _listening: listening,
        }
    }

    pub fn know(&mut self, homes: Vec<Home>, open: Option<String>, cx: &mut Context<Self>) {
        (self.homes, self.open) = (homes, open);
        cx.notify();
    }

    fn find(&mut self, cx: &mut Context<Self>) {
        let typed = self.address.read(cx).text().to_string();
        if typed.trim().is_empty() {
            return;
        }
        match sign_in::place(&typed) {
            Ok(Place::Address(address)) => self.look(address, cx),
            Ok(Place::Link { home, code }) => self.pair(home, code, cx),
            Err(problem) => self.back(Some(problem), cx),
        }
    }

    fn look(&mut self, address: String, cx: &mut Context<Self>) {
        self.ask(
            cx,
            move || sign_in::look(&address),
            |welcome, found, cx| match found {
                Ok(Found::Open(home)) => cx.emit(Chosen(home, None)),
                Ok(Found::Locked(home)) => {
                    welcome.doing = Doing::Locked(home);
                    welcome.address.update(cx, |address, cx| address.clear(cx));
                }
                Ok(Found::Asks(home)) => welcome.approve(home, cx),
                Err(problem) => welcome.back(Some(problem), cx),
            },
        );
    }

    fn pair(&mut self, home: Home, code: String, cx: &mut Context<Self>) {
        self.ask(
            cx,
            move || sign_in::pair(home, &code),
            |welcome, let_in, cx| match let_in {
                Ok((home, key)) => cx.emit(Chosen(home, Some(key))),
                Err(problem) => welcome.back(Some(problem), cx),
            },
        );
    }

    /// Signs in to a home this computer knows, again.
    pub fn sign_in(&mut self, home: Home, cx: &mut Context<Self>) {
        if home.paths.connect.is_some() {
            return self.approve(home, cx);
        }
        self.doing = Doing::Locked(home);
        cx.notify();
    }

    fn approve(&mut self, home: Home, cx: &mut Context<Self>) {
        match Approval::start(&home) {
            Ok(approval) => {
                let approval = Arc::new(approval);
                cx.open_url(&approval.page);
                self.wait(home, approval, cx);
            }
            Err(error) => {
                let problem = format!("This {DEVICE} couldn’t wait for your browser. ({error})");
                self.back(Some(problem), cx);
            }
        }
    }

    fn wait(&mut self, home: Home, approval: Arc<Approval<Key>>, cx: &mut Context<Self>) {
        self.doing = Doing::Approving(approval.clone());
        self.asking = Some(cx.spawn(async move |welcome, cx| {
            let over = loop {
                cx.background_executor().timer(LOOK_AGAIN).await;
                let approval = approval.clone();
                let standing = cx.background_spawn(async move { approval.check() }).await;
                match standing {
                    Standing::Waiting => {}
                    over => break over,
                }
            };
            let _ = welcome.update(cx, |welcome, cx| match over {
                Standing::Approved(key) => cx.emit(Chosen(home, Some(key))),
                Standing::Over(why) => welcome.back(Some(why), cx),
                Standing::Waiting => {}
            });
        }));
        cx.notify();
    }

    /// A link the system opened. The answer to a sign-in that is waiting carries on by itself. Any page can open
    /// one that leads to another home, so that only fills the box, and the person presses Continue.
    pub fn read_link(&mut self, link: String, cx: &mut Context<Self>) {
        let Doing::Approving(approval) = &self.doing else {
            self.back(None, cx);
            self.address
                .update(cx, |address, cx| address.set_text(&link, cx));
            return;
        };
        if !approval.expects(&link) {
            return;
        }
        let (home, approval) = (approval.home().clone(), approval.clone());
        self.ask(
            cx,
            move || approval.read(&link),
            |welcome, answer, cx| match answer {
                Ok(key) => cx.emit(Chosen(home, Some(key))),
                Err(why) => welcome.back(Some(why), cx),
            },
        );
    }

    /// Asks a home something off the window's thread. Asking something else forgets this.
    fn ask<T: Send + 'static>(
        &mut self,
        cx: &mut Context<Self>,
        question: impl FnOnce() -> T + Send + 'static,
        then: impl FnOnce(&mut Self, T, &mut Context<Self>) + 'static,
    ) {
        self.doing = Doing::Looking;
        self.problem = None;
        self.asking = Some(cx.spawn(async move |welcome, cx| {
            let answer = cx.background_spawn(async move { question() }).await;
            let _ = welcome.update(cx, |welcome, cx| {
                then(welcome, answer, cx);
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn back(&mut self, problem: Option<String>, cx: &mut Context<Self>) {
        self.asking = None;
        self.doing = Doing::Choosing;
        self.problem = problem;
        cx.notify();
    }

    /// Escape, or the page's ×: out of a sign-in first, then out of the page.
    pub fn leave(&mut self, cx: &mut Context<Self>) {
        match self.doing {
            Doing::Choosing if self.open.is_some() => cx.emit(Go::Close),
            Doing::Choosing => {}
            _ => self.back(None, cx),
        }
    }

    pub fn step(&self, back: bool, window: &mut Window, cx: &mut App) {
        step(&self.focus, back, window, cx);
    }
}

/// Drawing.
impl Welcome {
    fn words(&self, words: impl Into<SharedString>) -> Div {
        div()
            .max_w(px(560.0))
            .text_size(px(15.0))
            .line_height(px(22.0))
            .text_color(self.theme.ink_2)
            .child(words.into())
    }

    fn heading(&self, words: impl Into<SharedString>) -> impl IntoElement {
        div()
            .id("heading")
            .role(Role::Heading)
            .aria_level(2)
            .mt(px(48.0))
            .mb(px(8.0))
            .font_family(LIGHT)
            .text_size(px(28.0))
            .line_height(px(34.0))
            .child(words.into())
    }

    /// Words to press, lined up with the page around them.
    fn button(&self, id: impl Into<SharedString>, words: impl Into<SharedString>) -> Stateful<Div> {
        let ink = self.theme.ink;
        let words = words.into();
        ring(div().id(id.into()), &self.theme)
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
            .text_color(self.theme.ink_2)
            .hover(|button| button.text_color(ink))
            .child(words)
    }

    fn render_box(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let focus = self.address.focus_handle(cx);
        div()
            .mt(px(20.0))
            .max_w(px(560.0))
            .flex()
            .items_center()
            .gap(px(20.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .min_h(px(48.0))
                    .px(px(14.0))
                    .py(px((48.0 - LINE) / 2.0))
                    .rounded(px(10.0))
                    .bg(self.theme.yours)
                    .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                        window.focus(&focus, cx)
                    })
                    .child(self.address.clone()),
            )
            .child(
                self.button("continue", "Continue")
                    .text_color(self.theme.accent)
                    .on_click(cx.listener(|welcome, _, _, cx| welcome.find(cx))),
            )
    }

    fn render_problem(&self) -> Option<impl IntoElement + use<>> {
        self.problem.clone().map(|problem| {
            div()
                .id("problem")
                .role(Role::Alert)
                .aria_label(problem.clone())
                .mt(px(12.0))
                .max_w(px(560.0))
                .text_size(px(15.0))
                .line_height(px(22.0))
                .text_color(self.theme.active)
                .child(SharedString::from(problem))
        })
    }

    fn render_choosing(&self, cx: &mut Context<Self>) -> Div {
        let knows_own = matches!(self.own, Own::Known | Own::Open);
        let knows_here = self.homes.iter().any(|home| home.address == HERE);
        div()
            .when(self.own == Own::New, |page| {
                page.child(self.render_start(cx))
                    .child(self.heading("I already have a Paper Aero"))
            })
            .child(self.words("Type its address, or paste the link it gives you."))
            .child(self.render_box(cx))
            .children(self.render_problem())
            .when(
                !knows_here && self.own == Own::Missing && !cfg!(target_os = "ios"),
                |page| {
                    page.child(
                        div().mt(px(8.0)).flex().child(
                            self.button("here", "Use the one on this computer")
                                .on_click(
                                    cx.listener(|welcome, _, _, cx| welcome.look(HERE.into(), cx)),
                                ),
                        ),
                    )
                },
            )
            .when(!self.homes.is_empty() || knows_own, |page| {
                page.child(self.heading("Homes you know"))
                    .when(knows_own, |page| page.child(self.render_own(cx)))
                    .children(self.homes.iter().map(|home| self.render_home(home, cx)))
            })
    }

    /// The way in for someone who has none yet.
    fn render_start(&self, cx: &mut Context<Self>) -> Div {
        let here = this_computer();
        div()
            .child(self.words(format!(
                "Paper Aero runs in this app, and what you say is kept on {here}. Next you pick a \
                 model to answer you, which can run here too."
            )))
            .child(
                div().mt(px(8.0)).flex().child(
                    self.button("start-here", format!("Start here on {here}"))
                        .text_size(px(17.0))
                        .text_color(self.theme.accent)
                        .on_click(cx.listener(|_, _, _, cx| cx.emit(StartHere))),
                ),
            )
    }

    fn render_own(&self, cx: &mut Context<Self>) -> AnyElement {
        let name = this_computer();
        let row = self.render_named(name.into(), "Runs in this app".into());
        match self.own {
            Own::Open => row.child(self.render_open_now()),
            _ => row.child(
                self.button("open own", "Open")
                    .aria_label(SharedString::from(format!("Open {name}")))
                    .text_color(self.theme.accent)
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(StartHere))),
            ),
        }
        .into_any_element()
    }

    fn render_open_now(&self) -> Div {
        div()
            .text_size(px(13.0))
            .text_color(self.theme.ink_3)
            .child("Open now")
    }

    /// A row for a home, to put buttons at the end of.
    fn render_named(&self, name: SharedString, about: SharedString) -> Div {
        div()
            .max_w(px(560.0))
            .py(px(6.0))
            .flex()
            .items_center()
            .gap(px(24.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().text_size(px(17.0)).line_height(px(24.0)).child(name))
                    .child(
                        div()
                            .text_size(px(13.0))
                            .line_height(px(18.0))
                            .text_color(self.theme.ink_3)
                            .child(about),
                    ),
            )
    }

    fn render_home(&self, home: &Home, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let is_open = self.open.as_ref() == Some(&home.address);
        let (chosen, forgotten) = (home.clone(), home.clone());
        let name = home.name();
        self.render_named(name.clone().into(), home.address.clone().into())
            .child(match is_open {
                true => self.render_open_now().into_any_element(),
                false => self
                    .button(format!("open {}", home.address), "Open")
                    .aria_label(SharedString::from(format!("Open {name}")))
                    .text_color(theme.accent)
                    .on_click(cx.listener(move |_, _, _, cx| cx.emit(Chosen(chosen.clone(), None))))
                    .into_any_element(),
            })
            .child(
                self.button(format!("forget {}", home.address), "Forget")
                    .aria_label(SharedString::from(format!("Forget {name}")))
                    .on_click(
                        cx.listener(move |_, _, _, cx| cx.emit(Forgotten(forgotten.clone()))),
                    ),
            )
            .into_any_element()
    }

    fn render_locked(&self, home: &Home, cx: &mut Context<Self>) -> Div {
        div()
            .child(self.words(format!(
                "{} lets this {DEVICE} in with a link. Open Paper Aero there or on another device \
                 that’s signed in, go to Devices, choose Connect a device, and paste the link here.",
                home.name()
            )))
            .child(self.render_box(cx))
            .children(self.render_problem())
            .child(self.render_cancel(cx))
    }

    fn render_approving(&self, approval: &Approval<Key>, cx: &mut Context<Self>) -> Div {
        let (again, copied) = (approval.page.clone(), approval.page.clone());
        div()
            .child(self.words(format!(
                "Your browser has opened a page at {}. Sign in there and let this {DEVICE} in. \
                 Paper Aero carries on by itself.",
                approval.place()
            )))
            .child(
                div()
                    .mt(px(20.0))
                    .flex()
                    .gap(px(28.0))
                    .child(
                        self.button("open-page", "Open the page again")
                            .on_click(move |_, _, cx| cx.open_url(&again)),
                    )
                    .child(self.button("copy-page", "Copy its address").on_click(
                        move |_, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(copied.clone()))
                        },
                    ))
                    .child(self.render_cancel(cx)),
            )
    }

    fn render_cancel(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        div().flex().child(
            self.button("cancel", "Cancel")
                .on_click(cx.listener(|welcome, _, _, cx| welcome.back(None, cx))),
        )
    }
}

impl Render for Welcome {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let title = match &self.doing {
            Doing::Approving(_) => "Say yes in your browser",
            Doing::Locked(_) => "Paste a link",
            _ if self.own == Own::New && self.homes.is_empty() => "Welcome to Paper Aero",
            _ => "Where is your Paper Aero?",
        };
        let body = match &self.doing {
            Doing::Choosing => self.render_choosing(cx),
            Doing::Looking => div()
                .child(self.words("Looking…"))
                .child(self.render_cancel(cx)),
            Doing::Locked(home) => self.render_locked(&home.clone(), cx),
            Doing::Approving(approval) => self.render_approving(&approval.clone(), cx),
        };
        let theme = &self.theme;
        div()
            .size_full()
            .track_focus(&self.focus)
            .bg(theme.base)
            .text_color(theme.ink)
            .font_family(SANS)
            .child(match self.open {
                Some(_) => sheet(theme, Some(title.into()), body, cx),
                None => column(Some(title.into()), body, None).into_any_element(),
            })
    }
}
