//! Everything the home is connected to: computers, the projects on them, and data.
use super::{Go, Page, sheet};
use crate::conversation::{Conversation, News};
use crate::home::Client;
use crate::select::ring;
use crate::theme::{LIGHT, Theme};
use crate::when::describe_time;
use gpui::{
    AnyElement, App, Context, Div, Entity, EventEmitter, FocusHandle, Focusable, FontWeight,
    PathPromptOptions, Role, SharedString, Stateful, Subscription, Window, div, prelude::*, px,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

const NOT_READ: &str = "This home couldn’t say what it’s connected to.";
const NOT_CHANGED: &str = "That didn’t work. Try once more.";

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Connected {
    /// Whether this device may add projects and take them off.
    may_add: bool,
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
    fn computer(&self, id: &str) -> &str {
        self.computers
            .iter()
            .find(|computer| computer.id == id)
            .map_or("Another computer", |computer| &computer.name)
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

pub struct ConnectionsPage {
    theme: Theme,
    focus: FocusHandle,
    client: Client,
    /// The home is this computer, so a folder picked here is a folder there.
    home_is_here: bool,
    connected: Option<Connected>,
    around: Option<Around>,
    /// How often the home was asked. An older answer that comes in later is dropped.
    asked: usize,
    problem: Option<String>,
    _news: Subscription,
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
        let mut page = Self {
            theme: Theme::dark(),
            focus,
            home_is_here: client.is_here(),
            client,
            connected: None,
            around: None,
            asked: 0,
            problem: None,
            _news: news,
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

    fn pick(&mut self, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Add".into()),
        });
        cx.spawn(async move |page, cx| {
            let Ok(Ok(Some(folders))) = picked.await else {
                return;
            };
            let Some(folder) = folders.into_iter().next() else {
                return;
            };
            let _ = page.update(cx, |page, cx| match folder.to_str() {
                Some(folder) => page.add(folder, cx),
                None => {
                    page.problem = Some("That folder’s name can’t be sent to the home.".into());
                    cx.notify();
                }
            });
        })
        .detach();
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
        div()
            .text_size(px(15.0))
            .line_height(px(21.0))
            .text_color(self.theme.ink_3)
            .child(words.into())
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

    fn button(&self, id: String, words: &'static str) -> Stateful<Div> {
        let ink = self.theme.ink;
        ring(div().id(SharedString::from(id)), &self.theme)
            .role(Role::Button)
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
            .hover(move |button| button.text_color(ink))
            .child(words)
    }

    fn render_computer(&self, computer: &Computer) -> Div {
        let mut under = vec![self.quiet(computer.standing())];
        under.extend(computer.why.as_deref().map(|why| self.wrong(why)));
        self.row(&computer.name, under, None)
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
            let press = (connected.may_add && !place.from_settings).then(|| {
                self.button(format!("take-off-{id}-{computer}"), "Take off")
                    .aria_label(SharedString::from(format!(
                        "Take {} off {on}",
                        project.name
                    )))
                    .on_click(cx.listener(move |page, _, _, cx| page.take_off(&id, &computer, cx)))
                    .into_any_element()
            });
            let name = if at == 0 { &project.name } else { "" };
            self.row(name, under, press)
        }))
    }

    fn render_adding(&self, cx: &mut Context<Self>) -> Option<Div> {
        if self.home_is_here {
            let pick = self
                .button("pick".into(), "Add a project")
                .text_color(self.theme.accent)
                .on_click(cx.listener(|page, _, _, cx| page.pick(cx)));
            return Some(div().flex().child(pick));
        }
        let around = self.around.as_ref()?;
        if !around.within {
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
        if connected.projects.is_empty() {
            projects = projects.child(self.quiet(
                "None yet. Workers can change the projects you add, each in a copy, and nothing \
                 goes in without your yes.",
            ));
        }
        let mut data = self.section("Data");
        if connected.data.is_empty() {
            data = data.child(self.quiet("None yet. You connect data in the web app."));
        }
        let adding = connected.may_add.then(|| self.render_adding(cx)).flatten();
        div()
            .child(
                self.section("Computers").children(
                    connected
                        .computers
                        .iter()
                        .map(|computer| self.render_computer(computer)),
                ),
            )
            .child(
                projects
                    .children(
                        connected
                            .projects
                            .iter()
                            .map(|project| self.render_project(connected, project, cx)),
                    )
                    .children(adding),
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
                  "seen": null, "works": false, "why": "It’s asleep." },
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
        assert_eq!(home.standing(), "On now. Paper Aero runs here");
        assert_eq!(laptop.standing(), "Off");
        assert_eq!(connected.computer("home"), "Studio");
        assert_eq!(connected.computer("gone"), "Another computer");
        assert!(connected.projects[0].places[0].from_settings);
        assert_eq!(connected.data[0].place, "On the home");
    }
}
