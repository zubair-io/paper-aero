//! A folder that was picked to be a project. A git repository goes in at once. For anything else,
//! it first shows what workers would get.
use super::{button, quiet};
use crate::select::ring;
use crate::theme::Theme;
use gpui::{
    Context, Div, EventEmitter, Role, SharedString, Stateful, Toggled, Window, div, prelude::*, px,
};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// What a home, or this computer's program, says of a folder.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Look {
    /// What would be added. A folder in a repository means the repository.
    pub folder: String,
    pub name: String,
    pub repository: Option<Repository>,
    pub files: usize,
    pub bytes: u64,
    #[serde(rename = "leftOut")]
    pub left_out: Vec<LeftOut>,
    /// How many more are left out than are listed.
    pub more: usize,
    /// Repositories in it, which are projects of their own.
    pub inside: Vec<Repository>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Repository {
    pub folder: String,
    pub name: String,
    pub branch: String,
    /// How many commits it lacks of `than`.
    pub behind: usize,
    pub than: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct LeftOut {
    pub path: String,
    pub why: String,
    /// Whether it may be brought along anyway.
    pub may: bool,
}

/// Where the folder goes. Both of these can take a while.
pub trait Taker: Send + Sync {
    fn look(&self, folder: &str, bring: &[String]) -> Result<Look, String>;
    fn add(&self, folder: &str, bring: &[String]) -> Result<(), String>;
}

/// Whether anything was added.
pub struct Closed(pub bool);

pub struct AddFolder {
    theme: Theme,
    taker: Arc<dyn Taker>,
    folder: String,
    look: Option<Look>,
    /// What was left out and is to come along after all, with why it was left out.
    bring: BTreeMap<String, String>,
    /// The projects in the folder that were picked.
    projects: BTreeSet<String>,
    /// The folder's own files, when it also holds projects.
    own: bool,
    problem: Option<String>,
    adding: bool,
    /// Whether something went in before something else failed.
    added: bool,
    /// How often it was looked at. Only the last answer counts.
    asked: usize,
}

impl EventEmitter<Closed> for AddFolder {}

impl Look {
    /// It's just the repository that was picked, so there is nothing to choose.
    fn is_plain(&self, picked: &str) -> bool {
        self.repository.is_some() && self.folder == picked.trim_end_matches('/')
    }
}

impl Repository {
    /// Where workers begin. Their copy never has what isn't committed.
    fn beginning(&self) -> String {
        match self.than.is_empty() {
            true => "Workers start from its last commit.".into(),
            false => format!(
                "Workers start from the newest {} when their work becomes a pull request, and \
                 from your last commit when it doesn’t.",
                self.than
            ),
        }
    }

    fn standing(&self) -> String {
        let on = match self.branch.is_empty() {
            true => "On no branch".to_string(),
            false => format!("On {}", self.branch),
        };
        match self.behind {
            0 => on,
            1 => format!("{on}, 1 commit behind {}", self.than),
            behind => format!("{on}, {behind} commits behind {}", self.than),
        }
    }
}

fn size(bytes: u64) -> String {
    match bytes {
        0..1_000_000 => format!("{} KB", bytes.div_ceil(1_000)),
        _ => format!("{} MB", (bytes + 500_000) / 1_000_000),
    }
}

fn files(count: usize) -> String {
    match count {
        1 => "1 file".into(),
        count => format!("{count} files"),
    }
}

impl AddFolder {
    pub fn new(folder: String, taker: Arc<dyn Taker>, cx: &mut Context<Self>) -> Self {
        let mut adding = Self {
            theme: Theme::dark(),
            taker,
            folder,
            look: None,
            bring: BTreeMap::new(),
            projects: BTreeSet::new(),
            own: false,
            problem: None,
            adding: false,
            added: false,
            asked: 0,
        };
        adding.look(cx);
        adding
    }

    fn look(&mut self, cx: &mut Context<Self>) {
        self.asked += 1;
        let asked = self.asked;
        let (taker, folder) = (self.taker.clone(), self.folder.clone());
        let bring: Vec<String> = self.bring.keys().cloned().collect();
        cx.spawn(async move |adding, cx| {
            let look = cx
                .background_spawn(async move { taker.look(&folder, &bring) })
                .await;
            let _ = adding.update(cx, |adding, cx| {
                if asked != adding.asked {
                    return;
                }
                match look {
                    Ok(look) => {
                        adding.own |= look.inside.is_empty();
                        let at_once = look.is_plain(&adding.folder);
                        adding.look = Some(look);
                        adding.problem = None;
                        if at_once {
                            adding.add(cx);
                        }
                    }
                    Err(problem) => adding.problem = Some(problem),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Looks again, because a backup that comes along can hold keys, and those are asked about too.
    fn bring(&mut self, path: &str, why: &str, cx: &mut Context<Self>) {
        if self.bring.remove(path).is_none() {
            self.bring.insert(path.into(), why.into());
        }
        // What was in a backup that stays behind stays behind too.
        let bring = std::mem::take(&mut self.bring);
        self.bring = bring
            .into_iter()
            .filter(|(each, _)| path == each || !(path.ends_with('/') && each.starts_with(path)))
            .collect();
        self.look(cx);
        cx.notify();
    }

    /// The folders to add, each with what comes along.
    fn picked(&self) -> Vec<(String, Vec<String>)> {
        let Some(look) = &self.look else {
            return Vec::new();
        };
        let own = self
            .own
            .then(|| (look.folder.clone(), self.bring.keys().cloned().collect()));
        let projects = self.projects.iter().map(|each| (each.clone(), Vec::new()));
        own.into_iter().chain(projects).collect()
    }

    fn add(&mut self, cx: &mut Context<Self>) {
        let picked = self.picked();
        if self.adding || picked.is_empty() {
            return;
        }
        self.adding = true;
        self.problem = None;
        let taker = self.taker.clone();
        cx.spawn(async move |adding, cx| {
            let wrong = cx
                .background_spawn(async move {
                    let count = picked.len();
                    let wrong: Vec<String> = picked
                        .iter()
                        .filter_map(|(folder, bring)| taker.add(folder, bring).err())
                        .collect();
                    (wrong.len() < count, wrong.into_iter().next())
                })
                .await;
            let _ = adding.update(cx, |adding, cx| {
                adding.adding = false;
                adding.added |= wrong.0;
                adding.problem = wrong.1;
                if adding.problem.is_none() {
                    cx.emit(Closed(true));
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Something to pick, with a line under it.
    fn choice(&self, id: String, name: &str, under: String, on: bool) -> Stateful<Div> {
        let theme = &self.theme;
        ring(div().id(SharedString::from(id)), theme)
            .role(Role::CheckBox)
            .aria_label(SharedString::from(format!("{name}, {under}")))
            .aria_toggled(if on { Toggled::True } else { Toggled::False })
            .tab_index(0)
            .mx(px(-8.0))
            .px(px(6.0))
            .py(px(8.0))
            .min_h(px(44.0))
            .rounded(px(6.0))
            .flex()
            .gap(px(14.0))
            .cursor_pointer()
            .child(
                div()
                    .flex_none()
                    .size(px(18.0))
                    .mt(px(4.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(if on { theme.accent } else { theme.ink_3 })
                    .when(on, |mark| mark.bg(theme.accent)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(SharedString::from(name.to_string()))
                    .child(quiet(theme, under)),
            )
    }

    fn render_projects(&self, look: &Look, cx: &mut Context<Self>) -> Div {
        let own = (look.files > 0).then(|| {
            self.choice(
                "own-files".into(),
                &format!("The other files in {}", look.name),
                files(look.files),
                self.own,
            )
            .on_click(cx.listener(|adding, _, _, cx| {
                adding.own = !adding.own;
                cx.notify();
            }))
        });
        let projects = look.inside.iter().map(|project| {
            let folder = project.folder.clone();
            let on = self.projects.contains(&folder);
            self.choice(
                format!("project-{folder}"),
                &project.name,
                project.standing(),
                on,
            )
            .on_click(cx.listener(move |adding, _, _, cx| {
                if !adding.projects.remove(&folder) {
                    adding.projects.insert(folder.clone());
                }
                cx.notify();
            }))
        });
        div()
            .child(quiet(
                &self.theme,
                "These projects are in it. Tick the ones workers may change.",
            ))
            .children(projects.collect::<Vec<_>>())
            .children(own)
    }

    /// The files of a folder that isn't in git.
    fn render_files(&self, look: &Look, cx: &mut Context<Self>) -> Div {
        let mut choices: BTreeMap<&str, (&str, bool)> = look
            .left_out
            .iter()
            .filter(|left| left.may)
            .map(|left| (left.path.as_str(), (left.why.as_str(), false)))
            .collect();
        choices.extend(
            self.bring
                .iter()
                .map(|(path, why)| (path.as_str(), (why.as_str(), true))),
        );
        let any = !choices.is_empty();
        let choices: Vec<_> = choices
            .into_iter()
            .map(|(path, (why, on))| {
                let (given, because) = (path.to_string(), why.to_string());
                self.choice(format!("bring-{path}"), path, sentence(why), on)
                    .on_click(
                        cx.listener(move |adding, _, _, cx| adding.bring(&given, &because, cx)),
                    )
            })
            .collect();
        let inside = |path: &str| {
            look.inside.iter().any(|project| {
                project
                    .folder
                    .ends_with(&format!("/{}", path.trim_end_matches('/')))
            })
        };
        let never = look
            .left_out
            .iter()
            .filter(|left| !left.may && !inside(&left.path))
            .map(|left| {
                quiet(
                    &self.theme,
                    format!("{} {}, so it stays out.", left.path, left.why),
                )
            });
        div()
            .child(quiet(
                &self.theme,
                format!(
                    "Workers get a copy of {}, {}. {} isn’t in git, so Paper Aero keeps its own \
                     record of these files, outside your folder.",
                    files(look.files),
                    size(look.bytes),
                    look.name
                ),
            ))
            .when(any, |list| {
                list.child(div().mt(px(20.0)).child("Left out, unless you tick it"))
                    .child(quiet(
                        &self.theme,
                        "Keys are found by their names and by what’s in the files, so one can be \
                         missed.",
                    ))
            })
            .children(choices)
            .children(never.collect::<Vec<_>>())
            .children(
                (look.more > 0)
                    .then(|| quiet(&self.theme, format!("{} more are left out too.", look.more))),
            )
    }
}

fn sentence(words: &str) -> String {
    let mut letters = words.chars();
    match letters.next() {
        Some(first) => first.to_uppercase().chain(letters).collect(),
        None => String::new(),
    }
}

impl Render for AddFolder {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &self.theme;
        let mut body = div()
            .my(px(12.0))
            .pl(px(20.0))
            .border_l_1()
            .border_color(theme.line);
        body = body.children(self.problem.clone().map(|problem| {
            div()
                .id("adding-problem")
                .role(Role::Alert)
                .text_color(theme.active)
                .child(SharedString::from(problem))
        }));
        if let Some(look) = &self.look {
            body = body.child(SharedString::from(look.name.clone()));
            if self.adding {
                return body.child(quiet(theme, "Adding it"));
            }
            body = body.child(quiet(theme, "Not added yet").text_color(theme.active));
            if look.folder != self.folder {
                let why = format!("{} is a part of this repository.", self.folder);
                body = body.child(quiet(theme, why));
            }
            body = match &look.repository {
                Some(repository) => body.child(quiet(theme, repository.beginning())),
                None => body
                    .when(!look.inside.is_empty(), |body| {
                        body.child(self.render_projects(look, cx))
                    })
                    .when(self.own, |body| body.child(self.render_files(look, cx))),
            };
        } else if self.problem.is_none() {
            body = body.child(quiet(theme, "Looking at what’s in it"));
        }
        let ready = !self.picked().is_empty();
        let add = self.look.is_some().then(|| {
            button(theme, "add-picked".into(), "Add")
                .text_color(if ready { theme.accent } else { theme.ink_4 })
                .on_click(cx.listener(|adding, _, _, cx| adding.add(cx)))
        });
        let close = button(theme, "close-adding".into(), "Cancel")
            .on_click(cx.listener(|adding, _, _, cx| cx.emit(Closed(adding.added))));
        body.child(
            div()
                .mt(px(8.0))
                .flex()
                .gap(px(28.0))
                .children(add)
                .child(close),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_what_a_folder_holds() {
        let look: Look = serde_json::from_value(json!({
            "folder": "/work", "name": "work", "repository": null, "files": 2, "bytes": 1_200_000,
            "leftOut": [{ "path": ".env", "why": "looks like a key", "may": true }], "more": 0,
            "inside": [{ "folder": "/work/a", "name": "a", "branch": "zoom", "behind": 634, "than": "main" }],
        }))
        .unwrap();
        assert_eq!(
            look.inside[0].standing(),
            "On zoom, 634 commits behind main"
        );
        assert_eq!(
            (files(1), size(1), size(look.bytes)),
            ("1 file".into(), "1 KB".into(), "1 MB".into())
        );
        assert_eq!(sentence(&look.left_out[0].why), "Looks like a key");
        assert!(!look.is_plain("/work"));
        let [project] = &look.inside[..] else {
            panic!("there is one")
        };
        let repository = Look {
            repository: Some(project.clone()),
            ..look.clone()
        };
        assert!(repository.is_plain("/work/"));
        // It adds more than what was picked.
        assert!(!repository.is_plain("/work/src"));
        assert!(project.beginning().contains("the newest main"));
    }
}
