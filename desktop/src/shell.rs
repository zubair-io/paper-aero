//! The window: the conversation at one home, and the way to another.
use crate::OpenInBrowser;
use crate::access::{Access, Key};
use crate::chat::{Chat, Homeward};
use crate::here::{self, Here, State};
use crate::home::Client;
use crate::homes::{self, Home, Homes};
use crate::lending::Program;
use crate::pages::{self, Go, Page, button, column, quiet};
use crate::select::ring;
use crate::sign_in;
use crate::starter::{self, Next, Starter};
use crate::theme::{SANS, Theme};
use crate::welcome::{Chosen, Forgotten, Own, StartHere, Welcome};
use futures::StreamExt;
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use gpui::{
    AnyElement, App, Context, Entity, FontWeight, Render, Role, Subscription, Window, div,
    prelude::*, px,
};
use std::collections::HashMap;
use std::fs::File;
use std::path::PathBuf;
use std::sync::Arc;

const NO_KEYCHAIN: &str = "There is nowhere safe to keep your sign-in, so you’ll sign in \
                           again the next time you open Paper Aero.";
const NOT_OPENED: &str = "Paper Aero couldn’t open your browser. Try once more.";
const NOT_KEPT: &str = "Paper Aero couldn’t save which home to open next time.";

/// A home's key to keep in the system's keychain, by the name it is filed under, or none to take
/// it out.
type Keeping = UnboundedSender<(String, Option<String>)>;

pub struct Shell {
    theme: Theme,
    /// Where the homes are kept. Without it, as with `--home`, nothing is.
    folder: Option<PathBuf>,
    homes: Homes,
    chat: Option<(Entity<Chat>, [Subscription; 1])>,
    welcome: Option<(Entity<Welcome>, [Subscription; 4])>,
    /// The Paper Aero inside this app, once it was started. It goes on while another home is open.
    here: Option<(Entity<Here>, [Subscription; 1])>,
    /// Its first start, until it has a model.
    starter: Option<(Entity<Starter>, [Subscription; 1])>,
    /// The ways in that are in use. One home has one, because its key changes as it is used.
    ways: HashMap<String, Arc<Access>>,
    keeping: Keeping,
    notice: Option<&'static str>,
    already_open: bool,
    /// Held while the app is open. A second copy would use up the first one's key.
    _lock: Option<File>,
}

impl Shell {
    /// `opened` has the links the system hands to this app.
    pub fn new(
        address: Option<String>,
        mut opened: UnboundedReceiver<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        cx.spawn_in(window, async move |shell, cx| {
            while let Some(link) = opened.next().await {
                let read =
                    shell.update_in(cx, |shell, window, cx| shell.read_link(link, window, cx));
                if read.is_err() {
                    return;
                }
            }
        })
        .detach();
        let folder = homes::folder().filter(|_| address.is_none());
        let (lock, already_open) = match &folder {
            Some(folder) => match lock(folder) {
                Ok(file) => (Some(file), false),
                Err(taken) => (None, taken),
            },
            None => (None, false),
        };
        let homes = folder.as_deref().map(Homes::load).unwrap_or_default();
        let mut shell = Self {
            theme: Theme::dark(),
            keeping: Self::keep_keys(cx),
            chat: None,
            welcome: None,
            here: None,
            starter: None,
            ways: HashMap::new(),
            notice: None,
            _lock: lock,
            already_open,
            folder,
            homes,
        };
        let home = address
            .map(|address| Home::at(&address))
            .or_else(|| shell.homes.current().cloned());
        let shown = cx.weak_entity();
        App::on_action(cx, move |_: &OpenInBrowser, cx| {
            let _ = shown.update(cx, |shell, cx| shell.open_in_browser(cx));
        });
        match home {
            _ if already_open => {}
            None if shell.homes.is_own() && shell.server().is_some() => {
                shell.start_here(window, cx)
            }
            Some(home) => shell.unlock(home, window, cx),
            None => shell.welcome(None, window, cx),
        }
        shell
    }

    /// Writes keys to the keychain as they change, one after another.
    fn keep_keys(cx: &mut Context<Self>) -> Keeping {
        let (keeping, mut keys) = unbounded::<(String, Option<String>)>();
        cx.spawn(async move |shell, cx| {
            while let Some((name, key)) = keys.next().await {
                let Some(key) = key else {
                    let _ = cx.update(|cx| cx.delete_credentials(&name)).await;
                    continue;
                };
                let written = cx.update(|cx| cx.write_credentials(&name, "me", key.as_bytes()));
                if let Err(error) = written.await {
                    eprintln!("the sign-in could not be kept: {error}");
                    let told = shell.update(cx, |shell, cx| {
                        shell.notice = Some(NO_KEYCHAIN);
                        cx.notify();
                    });
                    if told.is_err() {
                        return;
                    }
                }
            }
        })
        .detach();
        keeping
    }

    /// Opens a home this computer knows, with the key it has for it.
    fn unlock(&mut self, home: Home, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(way) = self.ways.get(&home.address).cloned() {
            return self.open(way, window, cx);
        }
        let reading = self.read_key(&home, cx);
        cx.spawn_in(window, async move |shell, cx| {
            let key = reading.await;
            let _ = shell.update_in(cx, |shell, window, cx| {
                let way = shell.way(home, key);
                shell.open(way, window, cx);
            });
        })
        .detach();
    }

    fn read_key(&self, home: &Home, cx: &App) -> impl Future<Output = Key> + use<> {
        let reading = self
            .folder
            .is_some()
            .then(|| cx.read_credentials(&home.key_name()));
        async move {
            let kept = match reading {
                Some(reading) => reading.await.ok().flatten(),
                None => None,
            };
            kept.and_then(|(_, key)| String::from_utf8(key).ok())
                .map_or(Key::None, |key| Key::from_written(&key))
        }
    }

    fn way(&mut self, home: Home, key: Key) -> Arc<Access> {
        let (keeping, name) = (self.keeping.clone(), home.key_name());
        let address = home.address.clone();
        let way = Arc::new(Access::new(home, key, move |key| {
            let _ = keeping.unbounded_send((name.clone(), key.written()));
        }));
        self.ways.insert(address, way.clone());
        way
    }

    fn open(&mut self, way: Arc<Access>, window: &mut Window, cx: &mut Context<Self>) {
        // The old conversation goes first, so its box has saved its draft.
        self.chat = None;
        self.welcome = None;
        self.starter = None;
        let program = (self.folder.as_ref())
            .filter(|_| !way.home.is_here())
            .and_then(|folder| Program::find(folder, &way.home));
        let chat = cx.new(|cx| Chat::new(way, program, window, cx));
        let going = cx.subscribe_in(&chat, window, |shell, chat, event, window, cx| {
            let home = chat.read(cx).home.clone();
            shell.welcome(
                matches!(event, Homeward::SignIn).then_some(home),
                window,
                cx,
            );
        });
        self.chat = Some((chat, [going]));
        cx.notify();
    }

    /// The server that came with this app. With `--home` it isn't used.
    fn server(&self) -> Option<here::Program> {
        self.folder.as_deref().and_then(here::Program::find)
    }

    /// Opens the Paper Aero inside this app, and starts it if it isn't running.
    fn start_here(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.homes.choose_own();
        self.save();
        self.chat = None;
        self.welcome = None;
        self.starter = None;
        if self.here.is_none() {
            let Some(program) = self.server() else {
                return self.welcome(None, window, cx);
            };
            let here = cx.new(|cx| Here::new(program, cx));
            let changing =
                cx.subscribe_in(&here, window, |shell, _, _: &here::Changed, window, cx| {
                    shell.follow_here(window, cx)
                });
            self.here = Some((here, [changing]));
        }
        self.follow_here(window, cx);
    }

    /// Shows what the Paper Aero inside this app has to show, once it's up. One that comes back at
    /// the same address goes on where it was.
    fn follow_here(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        cx.notify();
        let Some((here, _)) = self.here.as_ref().filter(|_| self.homes.is_own()) else {
            return;
        };
        let (state, key) = (here.read(cx).state.clone(), here.read(cx).key());
        let State::Up(address) = state else {
            return;
        };
        if self.welcome.is_some() || self.address(cx).as_ref() == Some(&address) {
            return;
        }
        let way = match self.ways.get(&address) {
            Some(way) => way.clone(),
            None => self.way(Home::at(&address), key),
        };
        cx.spawn_in(window, async move |shell, cx| {
            let asks = way.clone();
            let looked = cx
                .background_spawn(async move { starter::look(&asks) })
                .await;
            let _ = shell.update_in(cx, |shell, window, cx| {
                if shell.welcome.is_some() || !shell.homes.is_own() {
                    return;
                }
                match looked {
                    Ok(standing) if !standing.ready => shell.pick_model(way, standing, window, cx),
                    // The conversation says it when the server can't be reached.
                    _ => shell.open(way, window, cx),
                }
            });
        })
        .detach();
    }

    fn pick_model(
        &mut self,
        way: Arc<Access>,
        standing: starter::Standing,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let starter = cx.new(|cx| Starter::new(way.clone(), standing, window, cx));
        let going = cx.subscribe_in(
            &starter,
            window,
            move |shell, _, next, window, cx| match next {
                Next::Talk => shell.open(way.clone(), window, cx),
                Next::Elsewhere => shell.welcome(None, window, cx),
                Next::Models => {
                    shell.open(way.clone(), window, cx);
                    if let Some((chat, _)) = &shell.chat {
                        chat.update(cx, |chat, cx| chat.go(Go::Page(Page::Models), window, cx));
                    }
                }
            },
        );
        self.starter = Some((starter, [going]));
        cx.notify();
    }

    /// The same Paper Aero in the browser, which has plug-ins and talking out loud as well.
    fn open_in_browser(&mut self, cx: &mut Context<Self>) {
        let Some((chat, _)) = &self.chat else {
            return;
        };
        let home = chat.read(cx).home.clone();
        let own = (self.here.as_ref())
            .is_some_and(|(here, _)| here.read(cx).state == State::Up(home.address.clone()));
        let Some(way) = self.ways.get(&home.address).filter(|_| own) else {
            return cx.open_url(&home.url(&home.paths.page));
        };
        let client = Client::new(way.clone());
        cx.spawn(async move |shell, cx| {
            #[derive(serde::Deserialize)]
            struct Link {
                link: String,
            }
            let asked = cx
                .background_spawn(async move {
                    client.ask::<Link>("POST", "/browser", None::<&()>, "It didn’t answer.")
                })
                .await;
            let _ = shell.update(cx, |shell, cx| match asked {
                Ok(Link { link }) if link.starts_with(&home.url("/")) => cx.open_url(&link),
                _ => {
                    shell.notice = Some(NOT_OPENED);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// How the Paper Aero inside this app stands, for the page that lists homes.
    fn own(&self) -> Own {
        match () {
            _ if self.server().is_none() => Own::Missing,
            _ if self.homes.is_own() && self.chat.is_some() => Own::Open,
            _ if self.homes.own => Own::Known,
            _ => Own::New,
        }
    }

    /// Asks where Paper Aero is, or signs in to `home` again.
    fn welcome(&mut self, home: Option<Home>, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.address(cx);
        let homes = self.homes.all.clone();
        let own = self.own();
        self.starter = None;
        let welcome = cx.new(|cx| Welcome::new(homes, open, own, window, cx));
        let listening = [
            cx.subscribe_in(&welcome, window, |shell, _, chosen: &Chosen, window, cx| {
                shell.choose(chosen, window, cx)
            }),
            cx.subscribe(&welcome, |shell, welcome, Forgotten(home), cx| {
                shell.forget(home, cx);
                let homes = shell.homes.all.clone();
                let open = shell.address(cx);
                welcome.update(cx, |welcome, cx| welcome.know(homes, open, cx));
            }),
            cx.subscribe_in(&welcome, window, |shell, _, _: &StartHere, window, cx| {
                shell.start_here(window, cx)
            }),
            cx.subscribe_in(&welcome, window, |shell, _, _: &Go, window, cx| {
                shell.close_welcome(window, cx)
            }),
        ];
        if let Some(home) = home {
            welcome.update(cx, |welcome, cx| welcome.sign_in(home, cx));
        }
        self.welcome = Some((welcome, listening));
        cx.notify();
    }

    /// A link the system opened: a home's answer, or the way in to one.
    fn read_link(&mut self, link: String, window: &mut Window, cx: &mut Context<Self>) {
        if !link.starts_with(sign_in::LINK) || self.already_open {
            return;
        }
        if self.welcome.is_none() {
            self.welcome(None, window, cx);
        }
        if let Some((welcome, _)) = &self.welcome {
            welcome.update(cx, |welcome, cx| welcome.read_link(link, cx));
        }
    }

    /// Where the conversation that is open is.
    fn address(&self, cx: &App) -> Option<String> {
        let (chat, _) = self.chat.as_ref()?;
        Some(chat.read(cx).home.address.clone())
    }

    fn close_welcome(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.welcome = None;
        if let Some((chat, _)) = &self.chat {
            chat.update(cx, |chat, cx| chat.take_keyboard(window, cx));
        }
        cx.notify();
    }

    fn choose(&mut self, chosen: &Chosen, window: &mut Window, cx: &mut Context<Self>) {
        let Chosen(home, key) = chosen;
        self.homes.choose(home.clone());
        self.save();
        let Some(key) = key.clone() else {
            return self.unlock(home.clone(), window, cx);
        };
        let _ = self
            .keeping
            .unbounded_send((home.key_name(), key.written()));
        let way = self.way(home.clone(), key);
        self.open(way, window, cx);
    }

    fn forget(&mut self, home: &Home, cx: &mut Context<Self>) {
        if self.address(cx).as_ref() == Some(&home.address) {
            self.chat = None;
        }
        self.homes.forget(&home.address);
        self.save();
        let lent = (self.folder.as_ref()).and_then(|folder| Program::find(folder, home));
        let way = self.ways.remove(&home.address);
        let (reading, home) = (self.read_key(home, cx), home.clone());
        let (keeping, name) = (self.keeping.clone(), home.key_name());
        cx.spawn(async move |_, cx| {
            let way = match way {
                Some(way) => way,
                None => Arc::new(Access::new(home, reading.await, |_| {})),
            };
            let left = cx
                .background_spawn(async move {
                    // What this computer lent has a sign-in of its own.
                    if let Some(program) = lent
                        && let Err(error) = program.disconnect()
                    {
                        eprintln!("this computer could not be taken off the home: {error}");
                    }
                    way.leave()
                })
                .await;
            if let Err(trouble) = left {
                eprintln!("the home could not be told that this computer left: {trouble:?}");
            }
            let _ = keeping.unbounded_send((name, None));
        })
        .detach();
    }

    fn save(&mut self) {
        let saved = self
            .folder
            .as_ref()
            .map_or(Ok(()), |folder| self.homes.save(folder));
        if let Err(error) = saved {
            eprintln!("the homes could not be saved: {error}");
            self.notice = Some(NOT_KEPT);
        }
    }

    /// While the Paper Aero inside this app isn't up.
    fn render_here(&self, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let Some((here, _)) = &self.here else {
            return div().into_any_element();
        };
        let here = here.read(cx);
        let State::Down(why) = &here.state else {
            return div()
                .size_full()
                .flex()
                .items_center()
                .justify_center()
                .child(quiet(theme, "Starting Paper Aero…"))
                .into_any_element();
        };
        let log = here.log().display();
        let body = div()
            .child(
                div()
                    .id("why")
                    .role(Role::Alert)
                    .child(quiet(theme, format!("{why} What it said is in {log}."))),
            )
            .child(
                div()
                    .mt(px(12.0))
                    .flex()
                    .gap(px(28.0))
                    .child(
                        button(theme, "try-again".into(), "Try again")
                            .text_color(theme.accent)
                            .on_click(cx.listener(|shell, _, _, cx| {
                                if let Some((here, _)) = &shell.here {
                                    here.update(cx, |here, cx| here.try_again(cx));
                                }
                            })),
                    )
                    .child(
                        button(theme, "elsewhere".into(), "Open another Paper Aero").on_click(
                            cx.listener(|shell, _, window, cx| shell.welcome(None, window, cx)),
                        ),
                    ),
            );
        column(Some("Paper Aero didn’t start".into()), body, None).into_any_element()
    }

    fn render_notice(&self, words: &'static str, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        div()
            .id("notice")
            .role(Role::Status)
            .aria_label(words)
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .gap(px(20.0))
            .px(px(24.0))
            .py(px(6.0))
            .bg(theme.raised)
            .text_size(px(13.0))
            .line_height(px(18.0))
            .text_color(theme.ink_2)
            .child(div().min_w_0().child(words))
            .child(
                ring(div().id("notice-ok"), theme)
                    .role(Role::Button)
                    .tab_index(0)
                    .flex_none()
                    .rounded(px(6.0))
                    .p(px(6.0))
                    .cursor_pointer()
                    .font_weight(FontWeight::BOLD)
                    .text_color(theme.accent)
                    .child("OK")
                    .on_click(cx.listener(|shell, _, _, cx| {
                        shell.notice = None;
                        cx.notify();
                    })),
            )
            .into_any_element()
    }
}

/// Fails with whether another copy of the app holds the lock.
fn lock(folder: &std::path::Path) -> Result<File, bool> {
    std::fs::create_dir_all(folder).map_err(|_| false)?;
    let file = File::create(folder.join("open.lock")).map_err(|_| false)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(error) => Err(matches!(error, std::fs::TryLockError::WouldBlock)),
    }
}

impl Render for Shell {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &self.theme;
        // What a phone's status bar, home indicator and keyboard cover.
        let covered = window.insets().effective();
        div()
            .size_full()
            .pt(covered.top)
            .pr(covered.right)
            .pb(covered.bottom)
            .pl(covered.left)
            .flex()
            .flex_col()
            .bg(theme.base)
            .text_color(theme.ink)
            .font_family(SANS)
            .children(self.notice.map(|words| self.render_notice(words, cx)))
            .when(self.already_open, |shell| {
                shell.items_center().justify_center().child(
                    div()
                        .id("already-open")
                        .role(Role::Alert)
                        .text_size(px(17.0))
                        .child("Paper Aero is already open in another window."),
                )
            })
            .map(|shell| match (&self.welcome, &self.chat) {
                (Some((welcome, _)), _) => {
                    let (leaving, next, previous) =
                        (welcome.clone(), welcome.clone(), welcome.clone());
                    shell.child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .key_context("Chat")
                            .on_action(move |_: &pages::Close, _, cx| {
                                leaving.update(cx, |welcome, cx| welcome.leave(cx))
                            })
                            .on_action(move |_: &pages::NextStop, window, cx| {
                                next.update(cx, |welcome, cx| welcome.step(false, window, cx))
                            })
                            .on_action(move |_: &pages::PreviousStop, window, cx| {
                                previous.update(cx, |welcome, cx| welcome.step(true, window, cx))
                            })
                            .child(welcome.clone()),
                    )
                }
                (None, Some((chat, _))) => {
                    shell.child(div().flex_1().min_h_0().child(chat.clone()))
                }
                (None, None) => shell.child(div().flex_1().min_h_0().child(match &self.starter {
                    Some((starter, _)) => starter.clone().into_any_element(),
                    None => self.render_here(cx),
                })),
            })
    }
}
