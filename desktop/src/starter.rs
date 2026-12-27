//! The first start of a Paper Aero on this computer: a model to answer with, one that is here
//! already or one to download.
use crate::access::Access;
use crate::home::Client;
use crate::homes::this_computer;
use crate::pages::{self, button, column, quiet, step};
use crate::theme::{LIGHT, SANS, Theme};
use gpui::{
    App, Context, Div, EventEmitter, FocusHandle, Focusable, Role, SharedString, Task, Window, div,
    prelude::*, px, relative,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

const LOOK_AGAIN: Duration = Duration::from_secs(1);
/// How far back the speed of a download is measured.
const RECENT: usize = 30;

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Standing {
    /// There is a model to answer with.
    pub ready: bool,
    /// This computer's memory in GB.
    memory: u64,
    found: Vec<Found>,
    offer: Option<Offer>,
    download: Download,
}

/// A program that runs models here already.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Found {
    from: String,
    name: String,
    models: Vec<String>,
    is_off: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
struct Offer {
    name: String,
    bytes: u64,
    fits: Fits,
    /// The memory in GB it's known to work well with.
    memory: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Fits {
    Well,
    Maybe,
    No,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
struct Download {
    state: State,
    done: u64,
    why: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum State {
    None,
    Going,
    Checking,
    /// It tries again by itself.
    Waiting,
    Paused,
    /// It needs something put right first.
    Stopped,
    Here,
}

/// Where the person goes from here.
pub enum Next {
    Talk,
    /// To connect a model themselves.
    Models,
    /// To another Paper Aero.
    Elsewhere,
}

pub struct Starter {
    theme: Theme,
    focus: FocusHandle,
    way: Arc<Access>,
    standing: Standing,
    problem: Option<String>,
    /// How much was here at which moment.
    recent: VecDeque<(Instant, u64)>,
    /// How often something was asked. An answer from before the last one says how it was, not is.
    asked: usize,
    _looking: Task<()>,
}

impl EventEmitter<Next> for Starter {}

impl Focusable for Starter {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

pub fn look(way: &Arc<Access>) -> Result<Standing, String> {
    Client::new(way.clone()).read("/starter", "Paper Aero didn’t answer")
}

impl Starter {
    pub fn new(
        way: Arc<Access>,
        standing: Standing,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let asks = way.clone();
        let looking = cx.spawn(async move |starter, cx| {
            loop {
                cx.background_executor().timer(LOOK_AGAIN).await;
                let Ok(asked) = starter.read_with(cx, |starter, _| starter.asked) else {
                    return;
                };
                let way = asks.clone();
                let looked = cx.background_spawn(async move { look(&way) }).await;
                let _ = starter.update(cx, |starter, cx| {
                    if starter.asked == asked
                        && let Ok(standing) = looked
                    {
                        starter.stand(standing, cx);
                    }
                });
            }
        });
        Self {
            theme: Theme::dark(),
            focus,
            way,
            standing,
            problem: None,
            recent: VecDeque::new(),
            asked: 0,
            _looking: looking,
        }
    }

    fn stand(&mut self, standing: Standing, cx: &mut Context<Self>) {
        if standing.ready {
            return cx.emit(Next::Talk);
        }
        match standing.download.state {
            State::Going => {
                self.recent
                    .push_back((Instant::now(), standing.download.done));
                if self.recent.len() > RECENT {
                    self.recent.pop_front();
                }
            }
            _ => self.recent.clear(),
        }
        if self.standing != standing {
            self.standing = standing;
            cx.notify();
        }
    }

    fn ask(&mut self, path: &'static str, body: Value, cx: &mut Context<Self>) {
        self.asked += 1;
        self.problem = None;
        let (asked, client) = (self.asked, Client::new(self.way.clone()));
        cx.spawn(async move |starter, cx| {
            let answer = cx
                .background_spawn(async move {
                    client.ask::<Standing>(
                        "POST",
                        path,
                        Some(&body),
                        "That didn’t work. Try again.",
                    )
                })
                .await;
            let _ = starter.update(cx, |starter, cx| {
                match answer {
                    Ok(standing) if starter.asked == asked => starter.stand(standing, cx),
                    Ok(_) => {}
                    Err(problem) => starter.problem = Some(problem),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

/// Drawing.
impl Starter {
    fn heading(&self, words: impl Into<SharedString>) -> impl IntoElement {
        div()
            .id("heading")
            .role(Role::Heading)
            .aria_level(2)
            .mt(px(44.0))
            .mb(px(6.0))
            .font_family(LIGHT)
            .text_size(px(28.0))
            .line_height(px(34.0))
            .child(words.into())
    }

    fn words(&self, words: impl Into<SharedString>) -> Div {
        quiet(&self.theme, words)
            .max_w(px(560.0))
            .text_color(self.theme.ink_2)
    }

    fn alert(&self, words: impl Into<SharedString>) -> impl IntoElement {
        div()
            .id("problem")
            .role(Role::Alert)
            .mt(px(12.0))
            .max_w(px(560.0))
            .text_size(px(15.0))
            .line_height(px(22.0))
            .text_color(self.theme.active)
            .child(words.into())
    }

    fn render_found(&self, found: &Found, cx: &mut Context<Self>) -> Div {
        let theme = &self.theme;
        if found.is_off {
            return div().py(px(8.0)).child(self.words(off(&found.name)));
        }
        div().children(found.models.iter().map(|model| {
            let (from, chosen) = (found.from.clone(), model.clone());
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
                        .child(
                            div()
                                .text_size(px(17.0))
                                .line_height(px(24.0))
                                .child(SharedString::from(model.clone())),
                        )
                        .child(
                            div()
                                .text_size(px(13.0))
                                .line_height(px(18.0))
                                .text_color(theme.ink_3)
                                .child(SharedString::from(format!("In {}", found.name))),
                        ),
                )
                .child(
                    button(theme, format!("use {model}"), "Use")
                        .aria_label(SharedString::from(format!("Use {model}")))
                        .text_color(theme.accent)
                        .on_click(cx.listener(move |starter, _, _, cx| {
                            starter.ask(
                                "/starter/use",
                                json!({ "from": from, "model": chosen }),
                                cx,
                            )
                        })),
                )
        }))
    }

    fn render_offer(&self, offer: &Offer, cx: &mut Context<Self>) -> Div {
        let page = div()
            .child(self.heading(offer.name.clone()))
            .child(self.words(about(offer, self.standing.memory)));
        let (words, asks) = match self.standing.download.state {
            _ if offer.fits == Fits::No => return page,
            State::Going | State::Checking | State::Waiting | State::Here => ("Pause", "pause"),
            State::Paused => ("Go on", "download"),
            State::Stopped => ("Try again", "download"),
            State::None => ("Download", "download"),
        };
        let state = self.standing.download.state;
        page.when(state != State::None, |page| {
            page.child(self.render_progress(offer))
        })
        .when(!matches!(state, State::Checking | State::Here), |page| {
            page.child(
                div().mt(px(8.0)).flex().child(
                    // One name for all of them, so the keyboard stays on it.
                    button(&self.theme, "download".into(), words)
                        .text_color(self.theme.accent)
                        .on_click(cx.listener(move |starter, _, _, cx| {
                            let path = match asks {
                                "pause" => "/starter/pause",
                                _ => "/starter/download",
                            };
                            starter.ask(path, json!({}), cx)
                        })),
                ),
            )
        })
    }

    fn render_progress(&self, offer: &Offer) -> Div {
        let theme = &self.theme;
        let Download { state, done, why } = &self.standing.download;
        let share = (*done as f32 / offer.bytes as f32).clamp(0.0, 1.0);
        let below = match state {
            State::Going => left(&self.recent, offer.bytes).unwrap_or_else(|| "Downloading".into()),
            State::Checking | State::Here => "All here. Checking it.".into(),
            State::Paused => "Paused".into(),
            _ => why.clone().unwrap_or_default(),
        };
        div()
            .mt(px(24.0))
            .max_w(px(560.0))
            .child(
                div()
                    .font_family(LIGHT)
                    .text_size(px(40.0))
                    .line_height(px(46.0))
                    .child(SharedString::from(format!(
                        "{} of {}",
                        gigabytes(*done).trim_end_matches(" GB"),
                        gigabytes(offer.bytes)
                    ))),
            )
            .child(
                div()
                    .id("progress")
                    .role(Role::ProgressIndicator)
                    .aria_label(SharedString::from(format!(
                        "{:.0} % is here",
                        share * 100.0
                    )))
                    .mt(px(12.0))
                    .h(px(4.0))
                    .rounded(px(2.0))
                    .bg(theme.yours)
                    .child(
                        div()
                            .h_full()
                            .w(relative(share))
                            .rounded(px(2.0))
                            .bg(theme.accent_fill),
                    ),
            )
            .child(match state {
                State::Stopped => self.alert(below).into_any_element(),
                _ => quiet(theme, below).mt(px(10.0)).into_any_element(),
            })
    }
}

/// What to do about a program that is here and doesn't answer.
fn off(name: &str) -> String {
    let how = match name {
        "LM Studio" => "Open it and start its server",
        _ => "Open it",
    };
    format!(
        "{name} is on {} but isn’t running. {how}, and its models show up here.",
        this_computer()
    )
}

fn about(offer: &Offer, memory: u64) -> String {
    let Offer {
        name,
        bytes,
        memory: good,
        ..
    } = offer;
    let here = this_computer();
    match offer.fits {
        Fits::Well => format!(
            "A free model for talking and for longer work. It’s a {} download, and it runs on {here} without the internet.",
            gigabytes(*bytes)
        ),
        Fits::Maybe => format!(
            "A free model for talking and for longer work, a {} download. We know it works well with {good} GB of memory. {} has {memory} GB, so it may be slow.",
            gigabytes(*bytes),
            capital(here)
        ),
        Fits::No => format!(
            "{name} is the model we’d pick, but it needs more memory than the {memory} GB in {here}. Pick a smaller one in Ollama or LM Studio, or connect a provider."
        ),
    }
}

fn capital(words: &str) -> String {
    let mut letters = words.chars();
    letters.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(letters).collect()
    })
}

fn gigabytes(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9)
}

/// How long it still takes at the speed of the last half minute.
fn left(recent: &VecDeque<(Instant, u64)>, all: u64) -> Option<String> {
    let ((began, before), (now, done)) = (recent.front()?, recent.back()?);
    let took = now.duration_since(*began).as_secs_f64();
    let came = done.checked_sub(*before).filter(|came| *came > 0)?;
    if took < 5.0 {
        return None;
    }
    let minutes = (all.saturating_sub(*done) as f64 / (came as f64 / took) / 60.0).ceil() as u64;
    Some(match minutes {
        0..=1 => "About a minute left".into(),
        2..=90 => format!("About {minutes} minutes left"),
        _ => format!("About {} hours left", (minutes + 30) / 60),
    })
}

impl Render for Starter {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let here = this_computer();
        let Standing {
            found,
            offer,
            download,
            ..
        } = self.standing.clone();
        let is_busy = !matches!(download.state, State::None | State::Stopped);
        let body = div()
            .child(self.words(format!(
                "Paper Aero needs a model to answer you. One that runs on {here} is free and keeps what you say here."
            )))
            .children(self.problem.clone().map(|problem| self.alert(problem)))
            // What is under way comes first.
            .when(is_busy, |page| {
                page.children(offer.as_ref().map(|offer| self.render_offer(offer, cx)))
            })
            .when(!found.is_empty(), |page| {
                page.child(self.heading(format!("Already on {here}")))
                    .children(found.iter().map(|each| self.render_found(each, cx)))
            })
            .when(!is_busy, |page| {
                page.children(offer.as_ref().map(|offer| self.render_offer(offer, cx)))
            })
            .child(
                div()
                    .mt(px(44.0))
                    .flex()
                    .flex_wrap()
                    .gap_x(px(28.0))
                    .child(
                        button(&self.theme, "models".into(), "Connect a provider")
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(Next::Models))),
                    )
                    .child(
                        button(&self.theme, "elsewhere".into(), "Open another Paper Aero")
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(Next::Elsewhere))),
                    ),
            );
        div()
            .size_full()
            .key_context("Chat")
            .track_focus(&self.focus)
            .on_action(cx.listener(|starter, _: &pages::NextStop, window, cx| {
                step(&starter.focus, false, window, cx)
            }))
            .on_action(cx.listener(|starter, _: &pages::PreviousStop, window, cx| {
                step(&starter.focus, true, window, cx)
            }))
            .bg(self.theme.base)
            .text_color(self.theme.ink)
            .font_family(SANS)
            .child(column(Some("Pick a model".into()), body, None))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_the_server_says() {
        let said = r#"{"ready":false,"memory":128,"found":[{"from":"ollama","name":"Ollama","models":["muse:30b"],"isOff":false}],"offer":{"model":"m","name":"Muse","bytes":19300096979,"fits":"well","memory":48},"download":{"state":"waiting","done":5,"why":"Trying again."}}"#;
        let standing: Standing = serde_json::from_str(said).unwrap();
        assert_eq!(standing.download.state, State::Waiting);
        assert!(about(&standing.offer.unwrap(), 128).contains("19.3 GB"));
    }

    #[test]
    fn says_how_long_a_download_still_takes() {
        let now = Instant::now();
        let after = |seconds, done| (now + Duration::from_secs(seconds), done);
        let went = |to| left(&VecDeque::from([after(0, 100), to]), 10_000);
        assert_eq!(went(after(1, 200)), None);
        assert_eq!(went(after(10, 100)), None);
        assert_eq!(
            went(after(10, 200)).as_deref(),
            Some("About 17 minutes left")
        );
        assert_eq!(
            went(after(10, 9_900)).as_deref(),
            Some("About a minute left")
        );
        assert_eq!(
            went(after(1_000, 200)).as_deref(),
            Some("About 27 hours left")
        );
    }
}
