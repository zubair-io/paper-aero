//! The window: the conversation at one home, and the way to another.
use crate::access::{Access, Key};
use crate::chat::{Chat, Homeward};
use crate::homes::{self, Home, Homes};
use crate::lending::Program;
use crate::pages::{self, Go};
use crate::select::ring;
use crate::sign_in;
use crate::theme::{SANS, Theme};
use crate::welcome::{Chosen, Forgotten, Welcome};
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
    welcome: Option<(Entity<Welcome>, [Subscription; 3])>,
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
        match home {
            _ if already_open => {}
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

    /// Asks where Paper Aero is, or signs in to `home` again.
    fn welcome(&mut self, home: Option<Home>, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.address(cx);
        let homes = self.homes.all.clone();
        let welcome = cx.new(|cx| Welcome::new(homes, open, window, cx));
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
                (None, None) => shell,
            })
    }
}
