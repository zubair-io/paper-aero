//! Everything the home is connected to: computers, the projects on them, and data.
use super::add_folder::{AddFolder, Closed, Look, Taker};
use super::{Go, Page, sheet};
use crate::conversation::{Conversation, News};
use crate::home::Client;
use crate::lending::{Folder, Lending, State};
use crate::sign_in::{self, Place as Typed};
use crate::theme::{LIGHT, Theme};
use crate::when::describe_time;
use gpui::{
    AnyElement, App, Context, Div, Entity, EventEmitter, FocusHandle, Focusable, PathPromptOptions,
    Role, SharedString, Stateful, Subscription, Window, div, prelude::*, px,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

const NOT_READ: &str = "This home couldn’t say what it’s connected to.";
const TOO_OLD: &str =
    "This home can’t show what’s in a folder yet. Update Paper Aero there, and then add it.";
const NOT_CHANGED: &str = "That didn’t work. Try once more.";

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Connected {
    /// Whether this device may add projects and take them off.
    may_add: bool,
    /// Whether it may say yes to a computer that asks. Homes from before this was there left it out.
    may_let_in: Option<bool>,
    computers: Vec<Computer>,
    projects: Vec<Project>,
    data: Vec<Data>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Computer {
    id: String,
    name: String,
    is_home: bool,
    on: bool,
    /// When it was last on, in milliseconds since 1970.
    seen: Option<i64>,
    /// Why it can't do work, when it can't.
    why: Option<String>,
    /// The projects it offers, while it waits for a yes.
    asks: Option<Vec<Offer>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
struct Offer {
    name: String,
    #[serde(default)]
    folder: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
struct Project {
    id: String,
    name: String,
    places: Vec<Place>,
}

/// A project's folder on one computer.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Place {
    computer: String,
    #[serde(default)]
    folder: String,
    why: Option<String>,
    /// It is listed in the home's settings, so it can only be taken off there.
    from_settings: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
struct Data {
    id: String,
    name: String,
    #[serde(default)]
    about: String,
    #[serde(rename = "where", default)]
    place: String,
    problem: Option<String>,
    /// The page to change it on.
    page: Option<String>,
}

/// Projects on the home that could be added.
#[derive(Debug, Deserialize)]
struct Around {
    /// Whether the home's settings name folders to look in.
    within: bool,
    found: Vec<Found>,
}

#[derive(Clone, Debug, Deserialize)]
struct Found {
    folder: String,
    name: String,
}

impl Connected {
    fn may_let_in(&self) -> bool {
        self.may_let_in.unwrap_or(self.may_add)
    }

    fn computer(&self, id: &str) -> &str {
        self.computers
            .iter()
            .find(|computer| computer.id == id)
            .map_or("Another computer", |computer| &computer.name)
    }

    /// Another computer decides itself which folders it offers.
    fn is_home(&self, id: &str) -> bool {
        self.computers
            .iter()
            .any(|computer| computer.id == id && computer.is_home)
    }
}

impl Computer {
    fn standing(&self) -> String {
        let on = match (self.on, self.seen) {
            (true, _) => "On now".into(),
            (false, Some(seen)) => format!("Off. Last seen {}", describe_time(seen)),
            (false, None) => "Off".to_string(),
        };
        match self.is_home {
            true => format!("{on}. Paper Aero runs here"),
            false => on,
        }
    }
}

/// Which place in the home's list is a folder that this computer lends. The home may also still
/// list this computer as it was before, with the same folders.
fn lent_at<'a>(
    place: &Place,
    connected: &Connected,
    folders: &'a [Folder],
    known_as: Option<&str>,
) -> Option<&'a Folder> {
    let is_this = match known_as {
        Some(id) => place.computer == id,
        None => (connected.computers.iter())
            .any(|computer| computer.id == place.computer && computer.on && !computer.is_home),
    };
    (folders.iter()).find(|lent| is_this && lent.folder == place.folder)
}

struct Adding {
    view: Entity<AddFolder>,
    _closing: Subscription,
}

/// The home, for a folder on the computer it runs on.
struct AtHome(Client);

impl Taker for AtHome {
    fn look(&self, folder: &str, bring: &[String]) -> Result<Look, String> {
        let body = json!({ "folder": folder, "bring": bring });
        self.0
            .ask("POST", "/projects/look", Some(&body), NOT_CHANGED)
            // What a home from before this was there says.
            .map_err(|problem| match problem.as_str() {
                "There is nothing here." => TOO_OLD.into(),
                _ => problem,
            })
    }

    fn add(&self, folder: &str, bring: &[String]) -> Result<(), String> {
        let body = json!({ "folder": folder, "bring": bring });
        self.0
            .ask::<serde_json::Value>("POST", "/projects", Some(&body), NOT_CHANGED)
            .map(|_| ())
    }
}

pub struct ConnectionsPage {
    theme: Theme,
    focus: FocusHandle,
    client: Client,
    /// The home is this computer, so a folder picked here is a folder there.
    home_is_here: bool,
    lending: Entity<Lending>,
    connected: Option<Connected>,
    around: Option<Around>,
    /// How often the home was asked. An older answer that comes in later is dropped.
    asked: usize,
    problem: Option<String>,
    /// A folder that was picked, until it's added.
    adding: Option<Adding>,
    _watching: [Subscription; 2],
}

impl EventEmitter<Go> for ConnectionsPage {}

impl Focusable for ConnectionsPage {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl ConnectionsPage {
    pub fn new(
        client: Client,
        conversation: Entity<Conversation>,
        lending: Entity<Lending>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let news = cx.subscribe(&conversation, |page, _, news, cx| {
            if matches!(news, News::ConnectionsChanged) {
                page.read(cx);
            }
        });
        let lent = cx.observe(&lending, |_, _, cx| cx.notify());
        let mut page = Self {
            theme: Theme::dark(),
            focus,
            home_is_here: client.home().is_here(),
            lending,
            client,
            connected: None,
            around: None,
            asked: 0,
            problem: None,
            adding: None,
            _watching: [news, lent],
        };
        page.read(cx);
        page
    }

    fn read(&mut self, cx: &mut Context<Self>) {
        self.ask("GET", "/connected".into(), None, NOT_READ, cx);
    }

    /// Each of these answers with how things stand after it.
    fn ask(
        &mut self,
        method: &'static str,
        path: String,
        body: Option<serde_json::Value>,
        otherwise: &'static str,
        cx: &mut Context<Self>,
    ) {
        self.asked += 1;
        let asked = self.asked;
        let answer = self.answer(method, path, body, otherwise, cx);
        cx.spawn(async move |page, cx| {
            let answer = answer.await;
            let _ = page.update(cx, |page, cx| {
                if asked != page.asked {
                    return;
                }
                match answer {
                    Ok(connected) => page.take(connected, cx),
                    Err(problem) => page.problem = Some(problem),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn answer<T: serde::de::DeserializeOwned + Send + 'static>(
        &self,
        method: &'static str,
        path: String,
        body: Option<impl Serialize + Send + 'static>,
        otherwise: &'static str,
        cx: &mut Context<Self>,
    ) -> gpui::Task<Result<T, String>> {
        let client = self.client.clone();
        cx.background_spawn(async move { client.ask(method, &path, body.as_ref(), otherwise) })
    }

    fn take(&mut self, connected: Connected, cx: &mut Context<Self>) {
        let look = connected.may_add && !self.home_is_here;
        self.connected = Some(connected);
        self.problem = None;
        if !look {
            return;
        }
        let around =
            self.answer::<Around>("GET", "/projects/found".into(), None::<()>, NOT_READ, cx);
        cx.spawn(async move |page, cx| {
            let around = around.await.ok();
            let _ = page.update(cx, |page, cx| {
                page.around = around;
                cx.notify();
            });
        })
        .detach();
    }

    /// Lets someone pick a project's folder on this computer. A folder that needs a closer look
    /// shows what workers would get of it first.
    fn pick(&mut self, lent: bool, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Choose".into()),
        });
        cx.spawn(async move |page, cx| {
            let Ok(Ok(Some(folders))) = picked.await else {
                return;
            };
            let Some(folder) = folders.into_iter().next() else {
                return;
            };
            let _ = page.update(cx, |page, cx| match folder.to_str() {
                Some(folder) => page.show(folder, lent, cx),
                None => {
                    page.problem = Some("That folder’s name can’t be used.".into());
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn show(&mut self, folder: &str, lent: bool, cx: &mut Context<Self>) {
        let taker: Arc<dyn Taker> = match self.lending.read(cx).program() {
            Some(program) if lent => Arc::new(program),
            _ => Arc::new(AtHome(self.client.clone())),
        };
        let view = cx.new(|cx| AddFolder::new(folder.into(), taker, cx));
        let closing = cx.subscribe(&view, move |page, _, Closed(added), cx| {
            page.adding = None;
            match (*added, lent) {
                (true, true) => page
                    .lending
                    .update(cx, |lending, cx| lending.look_again(cx)),
                (true, false) => page.read(cx),
                (false, _) => {}
            }
            cx.notify();
        });
        self.adding = Some(Adding {
            view,
            _closing: closing,
        });
        cx.notify();
    }

    fn add(&mut self, folder: &str, cx: &mut Context<Self>) {
        let body = json!({ "folder": folder });
        self.ask("POST", "/projects".into(), Some(body), NOT_CHANGED, cx);
    }

    fn take_off(&mut self, project: &str, computer: &str, cx: &mut Context<Self>) {
        let path = format!("/projects/{project}/places/{computer}");
        self.ask("DELETE", path, None, NOT_CHANGED, cx);
    }
}

/// This computer, and the others.
impl ConnectionsPage {
    fn let_in(&mut self, computer: &str, cx: &mut Context<Self>) {
        let path = format!("/computers/{computer}/let-in");
        self.ask("POST", path, None, NOT_CHANGED, cx);
    }

    fn remove(&mut self, computer: &str, cx: &mut Context<Self>) {
        let path = format!("/computers/{computer}");
        self.ask("DELETE", path, None, NOT_CHANGED, cx);
    }

    /// Lets the home use this computer. A home without a page to say yes on makes a link instead,
    /// which someone copies.
    fn lend(&mut self, cx: &mut Context<Self>) {
        let home = self.client.home().clone();
        if home.paths.connect.is_some() {
            return self
                .lending
                .update(cx, |lending, cx| lending.approve(&home, cx));
        }
        let copied = cx.read_from_clipboard().and_then(|copied| copied.text());
        let link = copied.filter(|copied| matches!(sign_in::place(copied), Ok(Typed::Link { .. })));
        match link {
            Some(link) => self
                .lending
                .update(cx, |lending, cx| lending.use_link(link, cx)),
            None => self.problem = Some("Copy a link from the home first.".into()),
        }
        cx.notify();
    }
}

/// Drawing.
impl ConnectionsPage {
    fn section(&self, name: &'static str) -> Div {
        div().mb(px(44.0)).child(
            div()
                .id(name)
                .role(Role::Heading)
                .aria_level(2)
                .mb(px(6.0))
                .font_family(LIGHT)
                .text_size(px(28.0))
                .line_height(px(34.0))
                .child(name),
        )
    }

    fn quiet(&self, words: impl Into<SharedString>) -> Div {
        super::quiet(&self.theme, words)
    }

    fn wrong(&self, words: &str) -> Div {
        self.quiet(words.to_string()).text_color(self.theme.ink_2)
    }

    /// A name with lines under it and maybe something to press beside it.
    fn row(&self, name: &str, under: Vec<Div>, press: Option<AnyElement>) -> Div {
        div()
            .py(px(10.0))
            .flex()
            .gap(px(24.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .when(!name.is_empty(), |row| {
                        row.child(SharedString::from(name.to_string()))
                    })
                    .children(under),
            )
            .children(press)
    }

    fn button(&self, id: String, words: impl Into<SharedString>) -> Stateful<Div> {
        super::button(&self.theme, id, words)
    }

    fn render_computer(
        &self,
        computer: &Computer,
        connected: &Connected,
        cx: &mut Context<Self>,
    ) -> Div {
        let may = connected.may_add;
        let may_let_in = connected.may_let_in();
        let mut under = vec![self.quiet(computer.standing())];
        under.extend(computer.why.as_deref().map(|why| self.wrong(why)));
        if let Some(offers) = &computer.asks {
            under.push(self.wrong(
                "It wants to be used for your projects. Workers could then work on these \
                 there, each in a copy. What they make comes to you as a pull request, or is saved \
                 with your yes.",
            ));
            if offers.is_empty() {
                under.push(self.quiet("No project on it was added yet."));
            }
            under.extend(offers.iter().map(|offer| {
                self.quiet(match offer.folder.is_empty() {
                    true => offer.name.clone(),
                    false => format!("{}, in {}", offer.name, offer.folder),
                })
            }));
            if may {
                if !may_let_in {
                    under.push(self.quiet(
                        "To use it, connect it again from the app on that computer, and say yes there.",
                    ));
                }
                under.push(self.render_answers(computer, may_let_in, cx));
            }
        }
        let press = (may && !computer.is_home && computer.asks.is_none()).then(|| {
            let id = computer.id.clone();
            self.button(format!("remove-{id}"), "Remove")
                .aria_label(SharedString::from(format!("Remove {}", computer.name)))
                .on_click(cx.listener(move |page, _, _, cx| page.remove(&id, cx)))
                .into_any_element()
        });
        self.row(&computer.name, under, press)
    }

    /// The yes and the no for a computer that asks.
    fn render_answers(&self, computer: &Computer, may_let_in: bool, cx: &mut Context<Self>) -> Div {
        let (yes, no) = (computer.id.clone(), computer.id.clone());
        div()
            .flex()
            .gap(px(28.0))
            .children(may_let_in.then(|| {
                self.button(format!("use-{yes}"), format!("Use {}", computer.name))
                    .text_color(self.theme.accent)
                    .on_click(cx.listener(move |page, _, _, cx| page.let_in(&yes, cx)))
            }))
            .child(
                self.button(format!("refuse-{no}"), "Don’t")
                    .aria_label(SharedString::from(format!("Don’t use {}", computer.name)))
                    .on_click(cx.listener(move |page, _, _, cx| page.remove(&no, cx))),
            )
    }

    /// What this computer lends to the home.
    fn render_lending(&self, cx: &mut Context<Self>) -> Option<Div> {
        let lending = self.lending.read(cx);
        if !lending.can() {
            return None;
        }
        let home = self.client.home().name();
        let mut section = self.section("This computer").children(
            lending
                .problem
                .iter()
                .map(|problem| self.wrong(problem).text_color(self.theme.active)),
        );
        if lending.is_approving() {
            return Some(
                section
                    .child(self.quiet(format!("Say yes in your browser, at {home}.")))
                    .child(
                        div()
                            .flex()
                            .child(self.button("stop-asking".into(), "Cancel").on_click(
                                cx.listener(|page, _, _, cx| {
                                    page.lending.update(cx, |lending, cx| lending.cancel(cx))
                                }),
                            )),
                    ),
            );
        }
        let begin = |words: &'static str| {
            self.button("lend".into(), words)
                .text_color(self.theme.accent)
                .on_click(cx.listener(|page, _, _, cx| page.lend(cx)))
        };
        let by_link = self.client.home().paths.connect.is_none();
        let how = "Make a link under Devices in the web app and copy it first.";
        let Some(at) = &lending.lent.home else {
            section = section
                .children(
                    lending
                        .left
                        .as_deref()
                        .map(|left| self.quiet(left.trim().to_string())),
                )
                .child(self.quiet(
                    "Paper Aero can work on projects on this computer too, while this app is open. \
                     You pick which ones. Workers change them in a copy. What they make comes \
                     to you as a pull request, opened with your sign-in here, or is saved with \
                     your yes.",
                ))
                .children(by_link.then(|| self.quiet(how)));
            return Some(section.child(div().flex().child(begin("Use this computer"))));
        };
        let at = at.split("://").last().unwrap_or(at);
        let state = lending.standing.as_ref().map(|standing| standing.state);
        let ended = state == Some(State::Ended);
        section = section.child(self.quiet(match state {
            None => "Starting".to_string(),
            Some(State::Asking) => {
                format!("Waiting for your yes, on the Connections page at {at}.")
            }
            Some(State::In) => format!("{at} can use this computer while this app is open."),
            Some(State::Away) => format!("{at} can’t be reached. Trying again."),
            Some(State::Ended) => format!("{at} can’t use this computer any more."),
        }));
        let why = lending.standing.as_ref().and_then(|now| now.why.as_deref());
        section = section
            .children(why.map(|why| self.wrong(why)))
            .children((ended && by_link).then(|| self.quiet(how)))
            .children(ended.then(|| div().flex().child(begin("Connect again"))));
        if lending.lent.folders.is_empty() {
            section = section
                .child(self.wrong("It has no project to work on yet. Add one under Projects."));
        }
        let stop = self
            .button("stop-lending".into(), "Stop using this computer")
            .on_click(cx.listener(|page, _, _, cx| {
                page.lending
                    .update(cx, |lending, cx| lending.disconnect(cx))
            }));
        Some(section.child(div().flex().child(stop)))
    }

    /// Takes a project on this computer back from the home.
    fn render_take_back(&self, lent: &Folder, cx: &mut Context<Self>) -> AnyElement {
        let folder = lent.folder.clone();
        self.button(format!("take-back-{folder}"), "Remove")
            .aria_label(SharedString::from(format!("Remove {}", lent.name)))
            .on_click(cx.listener(move |page, _, _, cx| {
                let folder = folder.clone();
                page.lending
                    .update(cx, |lending, cx| lending.remove(folder, cx))
            }))
            .into_any_element()
    }

    /// The projects on this computer that the home doesn't list yet, or can't while it waits for a yes.
    fn render_lent(&self, connected: &Connected, cx: &mut Context<Self>) -> Vec<Div> {
        let lending = self.lending.read(cx);
        let folders = &lending.lent.folders;
        let listed: Vec<&Folder> = (connected.projects.iter())
            .flat_map(|project| &project.places)
            .filter_map(|place| lent_at(place, connected, folders, lending.known_as()))
            .collect();
        let others: Vec<Folder> = (folders.iter())
            .filter(|lent| !listed.contains(lent))
            .cloned()
            .collect();
        (others.iter())
            .map(|lent| {
                let mut under = vec![self.quiet(format!("On this computer, in {}", lent.folder))];
                under.extend(lent.why.as_deref().map(|why| self.wrong(why)));
                self.row(&lent.name, under, Some(self.render_take_back(lent, cx)))
            })
            .collect()
    }

    fn render_project(
        &self,
        connected: &Connected,
        project: &Project,
        cx: &mut Context<Self>,
    ) -> Div {
        div().children(project.places.iter().enumerate().map(|(at, place)| {
            let on = connected.computer(&place.computer);
            let mut under = vec![self.quiet(match place.folder.is_empty() {
                true => format!("On {on}"),
                false => format!("On {on}, in {}", place.folder),
            })];
            under.extend(place.why.as_deref().map(|why| self.wrong(why)));
            if place.from_settings && connected.may_add {
                under.push(self.quiet("Listed in the home’s settings"));
            }
            let (id, computer) = (project.id.clone(), place.computer.clone());
            let lending = self.lending.read(cx);
            let lent =
                lent_at(place, connected, &lending.lent.folders, lending.known_as()).cloned();
            let take_back = lent.map(|lent| self.render_take_back(&lent, cx));
            let press = (connected.may_add
                && !place.from_settings
                && connected.is_home(&place.computer))
            .then(|| {
                self.button(format!("take-off-{id}-{computer}"), "Remove")
                    .aria_label(SharedString::from(format!(
                        "Remove {} from {on}",
                        project.name
                    )))
                    .on_click(cx.listener(move |page, _, _, cx| page.take_off(&id, &computer, cx)))
                    .into_any_element()
            });
            let name = if at == 0 { &project.name } else { "" };
            self.row(name, under, take_back.or(press))
        }))
    }

    /// Adds a project from this computer, whether the home is here or elsewhere.
    fn render_picking(&self, may_add: bool, cx: &mut Context<Self>) -> Option<Div> {
        let lent = !self.home_is_here;
        let may = match lent {
            true => self.lending.read(cx).is_on(),
            false => may_add,
        };
        may.then(|| {
            let pick = self
                .button("pick".into(), "Add a project")
                .text_color(self.theme.accent)
                .on_click(cx.listener(move |page, _, _, cx| page.pick(lent, cx)));
            div()
                .children(self.adding.as_ref().map(|adding| adding.view.clone()))
                .child(div().flex().child(pick))
        })
    }

    /// The projects on the home that can be added from here, when it runs on another computer.
    fn render_around(&self, cx: &mut Context<Self>) -> Option<Div> {
        let around = self.around.as_ref()?;
        if !around.within {
            if self.lending.read(cx).is_on() {
                return None;
            }
            return Some(self.quiet(
                "To add projects from here, name the folder they’re in in the home’s settings.",
            ));
        }
        let found = around.found.iter().map(|found| {
            let folder = found.folder.clone();
            let add = self
                .button(format!("add-{folder}"), "Add")
                .aria_label(SharedString::from(format!("Add {}", found.name)))
                .text_color(self.theme.accent)
                .on_click(cx.listener(move |page, _, _, cx| page.add(&folder, cx)));
            let under = vec![self.quiet(found.folder.clone())];
            self.row(&found.name, under, Some(add.into_any_element()))
        });
        (!around.found.is_empty()).then(|| {
            div()
                .mt(px(16.0))
                .child(self.quiet("Also on the home"))
                .children(found)
        })
    }

    fn render_data(&self, data: &Data, cx: &mut Context<Self>) -> Div {
        let mut under = Vec::new();
        for words in [&data.about, &data.place] {
            if !words.is_empty() {
                under.push(self.quiet(words.clone()));
            }
        }
        under.extend(data.problem.as_deref().map(|problem| self.wrong(problem)));
        let press = match data.page.as_deref() {
            Some("models") => Some(
                self.button(format!("change-{}", data.id), "Change")
                    .aria_label(SharedString::from(format!("Change {}", data.name)))
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Go::Page(Page::Models))))
                    .into_any_element(),
            ),
            Some(_) => {
                under.push(self.quiet("You can change it in the web app"));
                None
            }
            None => None,
        };
        self.row(&data.name, under, press)
    }

    fn render_connected(&self, connected: &Connected, cx: &mut Context<Self>) -> Div {
        let mut projects = self.section("Projects");
        let lent = self.render_lent(connected, cx);
        if connected.projects.is_empty() && lent.is_empty() {
            projects = projects.child(self.quiet(
                "None yet. Workers can change the projects you add, each in a copy. What they \
                 make comes to you as a pull request, or is saved with your yes.",
            ));
        }
        let mut data = self.section("Data");
        if connected.data.is_empty() {
            data = data.child(self.quiet("None yet. You connect data in the web app."));
        }
        let picking = self.render_picking(connected.may_add, cx);
        let around = connected.may_add.then(|| self.render_around(cx)).flatten();
        div()
            .child(
                self.section("Computers").children(
                    connected
                        .computers
                        .iter()
                        .map(|computer| self.render_computer(computer, connected, cx)),
                ),
            )
            .children(self.render_lending(cx))
            .child(
                projects
                    .children(
                        connected
                            .projects
                            .iter()
                            .map(|project| self.render_project(connected, project, cx)),
                    )
                    .children(lent)
                    .children(picking)
                    .children(around),
            )
            .child(data.children(connected.data.iter().map(|data| self.render_data(data, cx))))
    }
}

impl Render for ConnectionsPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let body = div()
            .text_size(px(17.0))
            .line_height(px(26.0))
            .children(self.problem.clone().map(|problem| {
                div()
                    .id("problem")
                    .role(Role::Alert)
                    .mb(px(20.0))
                    .text_color(self.theme.active)
                    .child(SharedString::from(problem))
            }))
            .children(
                self.connected
                    .as_ref()
                    .map(|connected| self.render_connected(connected, cx)),
            );
        div().size_full().track_focus(&self.focus).child(sheet(
            &self.theme,
            Some("Connections".into()),
            body,
            cx,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_the_home_is_connected_to() {
        let connected: Connected = serde_json::from_value(json!({
            "mayAdd": true,
            "computers": [
                { "id": "home", "name": "Studio", "system": "mac", "isHome": true, "on": true,
                  "seen": null, "works": true, "why": null },
                { "id": "b", "name": "Laptop", "system": "linux", "isHome": false, "on": false,
                  "seen": null, "works": false, "why": "It’s asleep.",
                  "asks": [{ "name": "greeter", "folder": "/g", "remote": null }] },
            ],
            "projects": [{ "id": "p", "name": "greeter", "remote": null, "places": [
                { "computer": "home", "folder": "/greeter", "works": true, "why": null, "fromSettings": true },
            ] }],
            "data": [{ "id": "d", "name": "Calendar", "about": "Your events", "where": "On the home",
                "problem": null, "page": "plugins" }],
        }))
        .unwrap();
        let [home, laptop] = &connected.computers[..] else {
            panic!("there are two")
        };
        assert!(connected.may_let_in());
        assert_eq!(home.standing(), "On now. Paper Aero runs here");
        assert_eq!(laptop.standing(), "Off");
        assert!(home.asks.is_none());
        assert_eq!(laptop.asks.as_ref().unwrap()[0].name, "greeter");
        assert!(connected.is_home("home") && !connected.is_home("b"));
        assert_eq!(connected.computer("home"), "Studio");
        assert_eq!(connected.computer("gone"), "Another computer");
        assert!(connected.projects[0].places[0].from_settings);
        assert_eq!(connected.data[0].place, "On the home");
    }

    #[test]
    fn a_project_lent_from_here_isnt_the_one_from_an_earlier_connection() {
        let connected: Connected = serde_json::from_value(json!({
            "mayAdd": true,
            "computers": [
                { "id": "old", "name": "Laptop", "isHome": false, "on": false, "seen": null, "why": null },
                { "id": "new", "name": "Laptop", "isHome": false, "on": true, "seen": null, "why": null },
            ],
            "projects": [{ "id": "p", "name": "greeter", "places": [
                { "computer": "old", "folder": "/greeter", "why": null, "fromSettings": false },
                { "computer": "new", "folder": "/greeter", "why": null, "fromSettings": false },
            ] }],
            "data": [],
        }))
        .unwrap();
        let folders = [Folder {
            folder: "/greeter".into(),
            name: "greeter".into(),
            why: None,
        }];
        let [old, new] = &connected.projects[0].places[..] else {
            panic!("there are two")
        };
        for known_as in [Some("new"), None] {
            assert!(lent_at(old, &connected, &folders, known_as).is_none());
            assert!(lent_at(new, &connected, &folders, known_as).is_some());
            assert!(lent_at(new, &connected, &[], known_as).is_none());
        }
    }
}
