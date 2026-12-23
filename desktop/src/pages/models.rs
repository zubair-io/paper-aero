//! Which models you've connected, how clever each one is, and how much of each plan is left.
use super::{Go, NextStop, PreviousStop, scrolled_sheet, step};
use crate::model_picker::choices;
use crate::models::{
    self, Connection, ModelChoices, ModelInfo, Models, NewConnection, Period, PlanChange,
    Role as ModelRole, short_name,
};
use crate::select::{Choice, Look, Picked, Select, arrow, ring, tick};
use crate::text_box::{LINE, TextBox, TextBoxEvent};
use crate::theme::{LIGHT, Theme};
use gpui::{
    AnyElement, App, Bounds, Context, Div, Entity, EventEmitter, FocusHandle, Focusable,
    FontWeight, KeyDownEvent, MouseButton, Pixels, Role, ScrollHandle, SharedString, Stateful,
    Subscription, Task, Toggled, Window, canvas, div, point, prelude::*, px,
};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

struct Provider {
    name: &'static str,
    url: &'static str,
    key: bool,
}

const fn provider(name: &'static str, url: &'static str, key: bool) -> Provider {
    Provider { name, url, key }
}

const ELSE: &str = "Something else";
const PROVIDERS: [Provider; 6] = [
    provider("Ollama", "http://localhost:11434/v1", false),
    provider("OpenAI", "https://api.openai.com/v1", true),
    provider("Anthropic", "https://api.anthropic.com/v1", true),
    provider(
        "Google",
        "https://generativelanguage.googleapis.com/v1beta/openai",
        true,
    ),
    provider("OpenRouter", "https://openrouter.ai/api/v1", true),
    provider(ELSE, "", true),
];

/// What each rating from 1 to 5 means.
const RATINGS: [&str; 5] = [
    "quick and cheap",
    "light work",
    "most work",
    "hard work",
    "the cleverest, costs the most",
];

/// With less than this many tokens, a few pages of reading don't fit any more.
const ROOMY: u64 = 16_000;
/// Kept free above and below whatever the keyboard moves to.
const MARGIN: f32 = 72.0;

/// The part of the page something went wrong in, so the words about it stand there.
#[derive(Clone, Debug, PartialEq)]
enum Part {
    Top,
    Connection(String),
    New,
}

struct Problem {
    part: Part,
    words: String,
    /// Which act failed. Only a later one that works takes the words away.
    act: u64,
}

/// A connection's fields, while they are unfolded.
struct PlanForm {
    name: Entity<TextBox>,
    millions: Entity<TextBox>,
    period: Entity<Select>,
    slots: Entity<TextBox>,
    _listening: Vec<Subscription>,
}

struct NewForm {
    provider: usize,
    name: Entity<TextBox>,
    url: Entity<TextBox>,
    key: Entity<TextBox>,
    model: Entity<TextBox>,
    _listening: [Subscription; 4],
}

/// Where everything the keyboard can reach was drawn, to scroll to it.
type Places = Rc<RefCell<Vec<(FocusHandle, Bounds<Pixels>)>>>;

pub struct ModelsPage {
    theme: Theme,
    focus: FocusHandle,
    scroll: ScrollHandle,
    places: Places,
    models: Entity<ModelChoices>,
    chat: Entity<Select>,
    worker: Entity<Select>,
    /// Connections whose unused models are shown.
    unfolded: HashSet<String>,
    plans: HashMap<String, PlanForm>,
    new: Option<NewForm>,
    /// The connection that is about to be removed, until you say yes or no.
    leaving: Option<String>,
    stay: FocusHandle,
    connecting: bool,
    problem: Option<Problem>,
    acts: u64,
    _listening: [Subscription; 4],
}

impl EventEmitter<Go> for ModelsPage {}

impl gpui::Focusable for ModelsPage {
    fn focus_handle(&self, _: &gpui::App) -> FocusHandle {
        self.focus.clone()
    }
}

impl ModelsPage {
    pub fn new(models: Entity<ModelChoices>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let chat = cx.new(|cx| Select::new("You talk to", Look::Field, window, cx));
        let worker = cx.new(|cx| {
            let label = "Workers use this when no rating fits";
            Select::new(label, Look::Field, window, cx)
        });
        let listening = [
            cx.observe(&models, |page, _, cx| page.changed(cx)),
            cx.subscribe(&chat, |page, _, Picked(model), cx| {
                page.set_default(ModelRole::Chat, model, cx)
            }),
            cx.subscribe(&worker, |page, _, Picked(model), cx| {
                page.set_default(ModelRole::Worker, model, cx)
            }),
            // What had the keyboard can go away, and Escape needs somewhere to start from.
            cx.on_focus_lost(window, |page, window, cx| window.focus(&page.focus, cx)),
        ];
        let mut page = Self {
            theme: Theme::dark(),
            focus,
            scroll: ScrollHandle::new(),
            places: Rc::default(),
            models,
            chat,
            worker,
            unfolded: HashSet::new(),
            plans: HashMap::new(),
            new: None,
            leaving: None,
            stay: cx.focus_handle().tab_stop(true),
            connecting: false,
            problem: None,
            acts: 0,
            _listening: listening,
        };
        page.changed(cx);
        let loaded = page.models.update(cx, |models, cx| models.load(cx));
        page.act(Part::Top, loaded, cx, |_, _, _| {});
        page
    }

    fn all<'a>(&self, cx: &'a App) -> Option<&'a Models> {
        self.models.read(cx).all.as_ref()
    }

    fn connection(&self, id: &str, cx: &App) -> Option<Connection> {
        let all = self.all(cx)?;
        all.connections.iter().find(|each| each.id == id).cloned()
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        let Some(all) = self.all(cx).cloned() else {
            return;
        };
        for (select, chosen) in [
            (&self.chat, &all.defaults.chat),
            (&self.worker, &all.defaults.worker),
        ] {
            select.update(cx, |select, cx| {
                select.set(choices(&all), chosen.as_deref(), cx)
            });
        }
        let gone = |id: &String| !all.connections.iter().any(|each| each.id == *id);
        self.plans.retain(|id, _| !gone(id));
        self.leaving.take_if(|id| gone(id));
        cx.notify();
    }

    /// Waits for a change, keeps what went wrong with it, and then runs `then` with whether it worked.
    fn act(
        &mut self,
        part: Part,
        asked: Task<Result<(), String>>,
        cx: &mut Context<Self>,
        then: impl FnOnce(&mut Self, bool, &mut Context<Self>) + 'static,
    ) {
        self.acts += 1;
        let act = self.acts;
        cx.spawn(async move |page, cx| {
            let answer = asked.await;
            let _ = page.update(cx, |page, cx| {
                let worked = answer.is_ok();
                match answer {
                    Ok(()) => drop(page.problem.take_if(|problem| problem.act < act)),
                    Err(words) => page.problem = Some(Problem { part, words, act }),
                }
                then(page, worked, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn complain(&mut self, part: Part, words: &str, cx: &mut Context<Self>) {
        self.acts += 1;
        self.problem = Some(Problem {
            part,
            words: words.into(),
            act: self.acts,
        });
        cx.notify();
    }

    fn set_default(&mut self, role: ModelRole, model: &str, cx: &mut Context<Self>) {
        let asked = self
            .models
            .update(cx, |models, cx| models.set_default(role, model, cx));
        self.act(Part::Top, asked, cx, |_, _, _| {});
    }

    fn rate(&mut self, model: &ModelInfo, rating: u8, cx: &mut Context<Self>) {
        if rating == model.rating {
            return;
        }
        let asked = self
            .models
            .update(cx, |models, cx| models.rate(&model.id, rating, cx));
        let part = Part::Connection(model.connection.clone());
        self.act(part, asked, cx, |_, _, _| {});
    }

    fn use_model(&mut self, model: &ModelInfo, cx: &mut Context<Self>) {
        let asked = self.models.update(cx, |models, cx| {
            models.use_model(&model.id, !model.in_use, cx)
        });
        let part = Part::Connection(model.connection.clone());
        self.act(part, asked, cx, |_, _, _| {});
    }

    fn look(&mut self, connection: &str, cx: &mut Context<Self>) {
        let asked = self
            .models
            .update(cx, |models, cx| models.look(connection, cx));
        let part = Part::Connection(connection.into());
        self.act(part, asked, cx, |_, _, _| {});
    }

    fn disconnect(&mut self, connection: &str, cx: &mut Context<Self>) {
        self.leaving = None;
        let asked = self
            .models
            .update(cx, |models, cx| models.disconnect(connection, cx));
        let part = Part::Connection(connection.into());
        self.act(part, asked, cx, |_, _, _| {});
    }

    fn fold(&mut self, connection: &str, cx: &mut Context<Self>) {
        if !self.unfolded.remove(connection) {
            self.unfolded.insert(connection.into());
        }
        cx.notify();
    }

    fn fold_plan(&mut self, connection: &Connection, window: &mut Window, cx: &mut Context<Self>) {
        self.leaving = None;
        if self.plans.remove(&connection.id).is_none() {
            let form = self.plan_form(connection, window, cx);
            self.plans.insert(connection.id.clone(), form);
        }
        cx.notify();
    }

    fn plan_form(
        &self,
        connection: &Connection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> PlanForm {
        let name = cx.new(|cx| TextBox::new("What to call it", cx));
        let millions =
            cx.new(|cx| TextBox::new("No limit", cx).named("Limit, in millions of tokens"));
        let slots = cx.new(|cx| TextBox::new("Answers at once", cx));
        let period = cx.new(|cx| Select::new("Every", Look::Field, window, cx));
        let mut listening: Vec<_> = [&name, &millions, &slots]
            .map(|field| {
                let id = connection.id.clone();
                cx.subscribe(field, move |page, _, event, cx| {
                    if *event == TextBoxEvent::Submitted {
                        page.save_plan(&id, cx)
                    }
                })
            })
            .into();
        listening.push(cx.subscribe(&period, |_, select, Picked(period), cx| {
            select.update(cx, |select, cx| select.choose(period, cx))
        }));
        let form = PlanForm {
            name,
            millions,
            period,
            slots,
            _listening: listening,
        };
        form.fill(connection, cx);
        form
    }

    fn save_plan(&mut self, id: &str, cx: &mut Context<Self>) {
        let (Some(form), Some(connection)) = (self.plans.get(id), self.connection(id, cx)) else {
            return;
        };
        let may_connect = self.all(cx).is_some_and(|all| all.may_connect);
        match form.change(&connection, may_connect, cx) {
            Err(words) => self.complain(Part::Connection(id.into()), words, cx),
            Ok(change) => {
                let asked = self
                    .models
                    .update(cx, |models, cx| models.change_plan(id, change, cx));
                let id = id.to_string();
                self.act(
                    Part::Connection(id.clone()),
                    asked,
                    cx,
                    move |page, saved, cx| {
                        let connection = page.connection(&id, cx).filter(|_| saved);
                        if let (Some(form), Some(connection)) = (page.plans.get(&id), connection) {
                            form.fill(&connection, cx);
                        }
                    },
                );
            }
        }
    }

    fn choose_provider(&mut self, chosen: usize, cx: &mut Context<Self>) {
        let provider = &PROVIDERS[chosen];
        let wanted = if provider.name == ELSE {
            ""
        } else {
            provider.name
        };
        let taken = self.all(cx).map_or(&[][..], |all| &all.connections);
        let name = models::free_name(wanted, taken);
        let form = match self.new.take() {
            Some(form) => NewForm {
                provider: chosen,
                ..form
            },
            None => Self::new_form(chosen, cx),
        };
        form.name.update(cx, |field, cx| field.set_text(&name, cx));
        form.url
            .update(cx, |field, cx| field.set_text(provider.url, cx));
        // A key typed for one provider is not for the next.
        form.key.update(cx, |field, cx| field.clear(cx));
        self.new = Some(form);
        cx.notify();
    }

    fn new_form(provider: usize, cx: &mut Context<Self>) -> NewForm {
        let name = cx.new(|cx| TextBox::new("", cx).named("What to call it"));
        let url = cx.new(|cx| TextBox::new("https://", cx).named("Address"));
        let key = cx.new(|cx| TextBox::new("", cx).named("Key").hidden());
        let model = cx.new(|cx| TextBox::new("", cx).named("Model, if you know which one"));
        let listening = [&name, &url, &key, &model].map(|field| {
            cx.subscribe(field, |page, _, event, cx| {
                if *event == TextBoxEvent::Submitted {
                    page.connect(cx)
                }
            })
        });
        NewForm {
            provider,
            name,
            url,
            key,
            model,
            _listening: listening,
        }
    }

    fn connect(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.new.as_ref().filter(|_| !self.connecting) else {
            return;
        };
        let text = |field: &Entity<TextBox>| field.read(cx).text().trim().to_string();
        let (name, url, model) = (text(&form.name), text(&form.url), text(&form.model));
        if name.is_empty() {
            return self.complain(Part::New, "That needs a name.", cx);
        }
        if !url.starts_with("http://") && !url.starts_with("https://") {
            let words = "That address should start with http:// or https://.";
            return self.complain(Part::New, words, cx);
        }
        let key = form.key.update(cx, |field, cx| field.take(cx));
        let new = NewConnection {
            name,
            url,
            key,
            model,
        };
        self.connecting = true;
        let asked = self.models.update(cx, |models, cx| models.connect(new, cx));
        self.act(Part::New, asked, cx, |page, connected, _| {
            page.connecting = false;
            if connected {
                page.new = None;
            }
        });
        cx.notify();
    }

    fn step(&mut self, back: bool, window: &mut Window, cx: &mut Context<Self>) {
        step(&self.focus, back, window, cx);
        let places = self.places.borrow();
        let Some((_, place)) = places.iter().find(|(focus, _)| focus.is_focused(window)) else {
            return;
        };
        let by = scroll_into_view(*place, self.scroll.bounds());
        self.scroll
            .set_offset(self.scroll.offset() + point(px(0.0), by));
        cx.notify();
    }
}

impl PlanForm {
    fn fill(&self, connection: &Connection, cx: &mut App) {
        let texts = [
            (&self.name, connection.name.clone()),
            (&self.millions, models::in_millions(connection.token_limit)),
            (&self.slots, connection.slots.to_string()),
        ];
        for (field, text) in texts {
            field.update(cx, |field, cx| field.set_text(&text, cx));
        }
        let periods = Period::ALL.map(|period| Choice {
            value: period.name().into(),
            name: period.name().into(),
        });
        let chosen = connection.period.unwrap_or(Period::Month).name();
        self.period.update(cx, |select, cx| {
            select.set(periods.into(), Some(chosen), cx)
        });
    }

    fn change(
        &self,
        connection: &Connection,
        may_connect: bool,
        cx: &App,
    ) -> Result<PlanChange, &'static str> {
        let text = |field: &Entity<TextBox>| field.read(cx).text().trim().to_string();
        let name = text(&self.name);
        if may_connect && !connection.from_host && name.is_empty() {
            return Err("That needs a name.");
        }
        let slots = text(&self.slots).parse().ok();
        if may_connect && !slots.is_some_and(|slots: u32| (1..=50).contains(&slots)) {
            return Err("Answers at once is 1 to 50.");
        }
        let token_limit = models::limit_from_millions(&text(&self.millions))
            .map_err(|()| "The limit is a number, in millions of tokens.")?;
        let chosen = self.period.read(cx).chosen();
        Ok(PlanChange {
            name: (may_connect && !connection.from_host).then_some(name),
            slots: slots.filter(|_| may_connect),
            token_limit,
            period: chosen.and_then(Period::named).unwrap_or(Period::Month),
        })
    }
}

/// How far to move the page so that `place` is well inside `view`.
fn scroll_into_view(place: Bounds<Pixels>, view: Bounds<Pixels>) -> Pixels {
    let (top, bottom) = (view.top() + px(MARGIN), view.bottom() - px(MARGIN));
    if place.top() < top {
        top - place.top()
    } else if place.bottom() > bottom {
        bottom - place.bottom()
    } else {
        px(0.0)
    }
}

/// Drawing.
impl ModelsPage {
    /// Notes where something the keyboard can reach is drawn. Its parent must be `relative`.
    fn place(&self, focus: FocusHandle) -> impl IntoElement + use<> {
        let places = self.places.clone();
        canvas(
            move |bounds, _, _| {
                places.borrow_mut().push((focus, bounds));
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0()
    }

    /// Something to press that the keyboard can reach, too.
    fn pressable(
        &self,
        id: impl Into<SharedString>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let id = id.into();
        let focus = window
            .use_keyed_state(id.clone(), cx, |_, cx| cx.focus_handle().tab_stop(true))
            .read(cx)
            .clone();
        self.pressable_at(focus, id)
    }

    fn pressable_at(&self, focus: FocusHandle, id: SharedString) -> Stateful<Div> {
        ring(div().id(id), &self.theme)
            .role(Role::Button)
            .relative()
            .track_focus(&focus)
            .rounded(px(6.0))
            .cursor_pointer()
            .child(self.place(focus))
    }

    fn button(
        &self,
        id: impl Into<SharedString>,
        words: impl Into<SharedString>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        self.worded(self.pressable(id, window, cx), words)
    }

    fn worded(&self, button: Stateful<Div>, words: impl Into<SharedString>) -> Stateful<Div> {
        self.plain(button).child(words.into())
    }

    /// Looks like words alone. The ring has room around them, and they still line up with the page.
    fn plain(&self, button: Stateful<Div>) -> Stateful<Div> {
        let ink = self.theme.ink;
        button
            .min_h(px(44.0))
            .mx(px(-8.0))
            .px(px(6.0))
            .flex()
            .items_center()
            .text_size(px(13.0))
            .font_weight(FontWeight::BOLD)
            .text_color(self.theme.ink_2)
            .hover(|button| button.text_color(ink))
    }

    fn labelled(&self, label: &'static str, field: impl IntoElement) -> Div {
        div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                div()
                    .text_size(px(13.0))
                    .line_height(px(18.0))
                    .text_color(self.theme.ink_2)
                    .child(label),
            )
            .child(field)
    }

    fn text_field(&self, label: &'static str, field: &Entity<TextBox>, cx: &App) -> Div {
        let focus = field.focus_handle(cx);
        let on_press = focus.clone();
        let within = div()
            .relative()
            .min_h(px(48.0))
            .px(px(14.0))
            .py(px((48.0 - LINE) / 2.0))
            .rounded(px(10.0))
            .bg(self.theme.yours)
            .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                window.focus(&on_press, cx)
            })
            .child(self.place(focus))
            .child(field.clone());
        self.labelled(label, within)
    }

    fn select_field(&self, label: &'static str, select: &Entity<Select>, cx: &App) -> Div {
        let within = div()
            .relative()
            .child(self.place(select.focus_handle(cx)))
            .child(select.clone());
        self.labelled(label, within)
    }

    fn quiet(&self, words: impl Into<SharedString>) -> Div {
        div()
            .text_size(px(15.0))
            .line_height(px(21.0))
            .text_color(self.theme.ink_2)
            .child(words.into())
    }

    fn heading(&self, id: String, words: String) -> impl IntoElement {
        div()
            .id(SharedString::from(id))
            .role(Role::Heading)
            .aria_level(2)
            .font_family(LIGHT)
            .text_size(px(28.0))
            .line_height(px(34.0))
            .child(SharedString::from(words))
    }

    fn render_problem(&self, part: &Part) -> Option<impl IntoElement + use<>> {
        let problem = self
            .problem
            .as_ref()
            .filter(|problem| problem.part == *part)?;
        Some(
            div()
                .id("problem")
                .role(Role::Alert)
                .my(px(12.0))
                .text_size(px(15.0))
                .line_height(px(21.0))
                .text_color(self.theme.active)
                .child(SharedString::from(problem.words.clone())),
        )
    }

    fn render_defaults(&self, cx: &App) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .gap(px(20.0))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap(px(20.0))
                    .child(
                        self.select_field("You talk to", &self.chat, cx)
                            .flex_1()
                            .min_w(px(240.0)),
                    )
                    .child(
                        self.select_field("Workers use this when no rating fits", &self.worker, cx)
                            .flex_1()
                            .min_w(px(240.0)),
                    ),
            )
            .child(self.quiet(
                "Each piece of work gets a difficulty from 1 to 5, and goes to the lowest rated model that can handle it and has something left on its plan. Rate them so 1 is quick and cheap, and 5 is the cleverest.",
            ))
            .into_any_element()
    }

    fn render_connection(
        &self,
        connection: &Connection,
        all: &Models,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = &connection.id;
        let (in_use, rest): (Vec<_>, Vec<_>) = all
            .models
            .iter()
            .filter(|model| model.connection == *id)
            .partition(|model| model.in_use);
        let unfolded = self.unfolded.contains(id);
        let rows: Vec<_> = in_use
            .into_iter()
            .map(|model| self.render_model(model, window, cx))
            .collect();
        let fold = (!rest.is_empty()).then(|| {
            let words = if unfolded {
                "Hide the rest".to_string()
            } else {
                format!("{} more you could use", rest.len())
            };
            let folded = id.clone();
            div().flex().child(
                self.button(format!("rest-{id}"), words, window, cx)
                    .aria_expanded(unfolded)
                    .on_click(cx.listener(move |page, _, _, cx| page.fold(&folded, cx))),
            )
        });
        let others: Vec<_> = rest
            .into_iter()
            .filter(|_| unfolded)
            .map(|model| self.render_model(model, window, cx))
            .collect();
        div()
            .mt(px(44.0))
            .flex()
            .flex_col()
            .child(self.heading(format!("connection-{id}"), connection.name.clone()))
            .child(self.render_left(connection))
            .children(self.render_problem(&Part::Connection(id.clone())))
            .children(rows)
            .children(fold)
            .children(others)
            .when(!all.models.is_empty(), |section| {
                section.child(self.render_plan(connection, all.may_connect, window, cx))
            })
            .into_any_element()
    }

    fn render_left(&self, connection: &Connection) -> impl IntoElement + use<> {
        let theme = &self.theme;
        let left = connection.left.clamp(0.0, 1.0);
        let meter = connection.token_limit.map(|_| {
            div()
                .id(SharedString::from(format!("left-{}", connection.id)))
                .role(Role::Meter)
                .aria_label("Left on this plan")
                .aria_min_numeric_value(0.0)
                .aria_max_numeric_value(1.0)
                .aria_numeric_value(left)
                .w(px(120.0))
                .h(px(6.0))
                .rounded(px(3.0))
                .bg(theme.yours)
                .child(
                    div()
                        .h_full()
                        .w(px(120.0 * left as f32))
                        .rounded(px(3.0))
                        .bg(theme.accent_fill),
                )
        });
        self.quiet(models::plan(connection))
            .mt(px(2.0))
            .mb(px(8.0))
            .flex()
            .items_center()
            .gap(px(14.0))
            .children(meter)
    }

    fn render_model(
        &self,
        model: &ModelInfo,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let cramped = model
            .context
            .filter(|room| model.in_use && *room > 0 && *room < ROOMY);
        let rating = model
            .in_use
            .then(|| self.render_rating(model, window, cx).into_any_element());
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .justify_between()
            .min_h(px(52.0))
            .child(self.render_use(model, window, cx))
            .children(rating)
            .children(cramped.map(|room| {
                self.quiet(format!(
                    "This model is loaded with room for only about {} words at a time, so workers read less and get more wrong. Raise its context length in Ollama to 32,000 or more if the computer it runs on has the memory.",
                    models::words_in(room)
                ))
                .w_full()
                .pl(px(34.0))
                .mt(px(4.0))
                .mb(px(12.0))
            }))
            .into_any_element()
    }

    fn render_use(
        &self,
        model: &ModelInfo,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let theme = &self.theme;
        let pressed = model.clone();
        let tick_box = div()
            .flex_none()
            .size(px(20.0))
            .rounded(px(4.0))
            .border_1()
            .flex()
            .items_center()
            .justify_center()
            .map(|square| match model.in_use {
                true => square
                    .border_color(theme.accent_fill)
                    .bg(theme.accent_fill)
                    .child(tick(theme.base)),
                false => square.border_color(theme.ink_3),
            });
        self.pressable(format!("use-{}", model.id), window, cx)
            .role(Role::CheckBox)
            .aria_label(format!("Use {}", model.name))
            .aria_toggled(if model.in_use {
                Toggled::True
            } else {
                Toggled::False
            })
            .min_w_0()
            .min_h(px(44.0))
            .mx(px(-8.0))
            .px(px(6.0))
            .flex()
            .items_center()
            .gap(px(14.0))
            .text_size(px(17.0))
            .child(tick_box)
            .child(
                div()
                    .min_w_0()
                    .child(SharedString::from(short_name(&model.name).to_string())),
            )
            .on_click(cx.listener(move |page, _, _, cx| page.use_model(&pressed, cx)))
    }

    /// One stop for the keyboard, where the arrows change the rating, like radio buttons on a page.
    fn render_rating(
        &self,
        model: &ModelInfo,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let with_keys = model.clone();
        self.pressable(format!("rating-{}", model.id), window, cx)
            .role(Role::RadioGroup)
            .aria_label(format!("How clever {} is", short_name(&model.name)))
            .flex()
            .gap(px(2.0))
            .on_key_down(cx.listener(move |page, event: &KeyDownEvent, _, cx| {
                if let Some(rating) = rating_for_key(&event.keystroke.key, with_keys.rating) {
                    page.rate(&with_keys, rating, cx);
                    cx.stop_propagation();
                }
            }))
            .children((1..=5).map(|rating| self.render_rating_choice(model, rating, cx)))
    }

    fn render_rating_choice(
        &self,
        model: &ModelInfo,
        rating: u8,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let theme = &self.theme;
        let on = rating <= model.rating;
        let chosen = rating == model.rating;
        let pressed = model.clone();
        let means = RATINGS[usize::from(rating) - 1];
        div()
            .id(("rating", usize::from(rating)))
            .role(Role::RadioButton)
            .aria_label(format!("{rating}, {means}"))
            .aria_toggled(if chosen {
                Toggled::True
            } else {
                Toggled::False
            })
            .when(chosen, |choice| choice.aria_active_descendant())
            .tooltip(move |_, cx| cx.new(|_| Hint(means)).into())
            .w(px(40.0))
            .h(px(44.0))
            .flex()
            .items_center()
            .justify_center()
            .border_b_2()
            .text_size(px(13.0))
            .font_weight(FontWeight::BOLD)
            .map(|choice| match on {
                true => choice.border_color(theme.accent).text_color(theme.ink),
                false => choice.border_color(theme.line).text_color(theme.ink_3),
            })
            .child(rating.to_string())
            .on_click(cx.listener(move |page, _, _, cx| page.rate(&pressed, rating, cx)))
    }

    fn render_plan(
        &self,
        connection: &Connection,
        may_connect: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let form = self.plans.get(&connection.id);
        let words = if may_connect {
            "Plan and connection"
        } else {
            "Plan"
        };
        let pressed = connection.clone();
        let summary = self
            .plain(self.pressable(format!("plan-{}", connection.id), window, cx))
            .aria_label(words)
            .aria_expanded(form.is_some())
            .gap(px(6.0))
            .child(arrow(self.theme.ink_2, form.is_none()))
            .child(words)
            .on_click(cx.listener(move |page, _, window, cx| page.fold_plan(&pressed, window, cx)));
        let unfolded =
            form.map(|form| self.render_plan_form(connection, form, may_connect, window, cx));
        div()
            .flex()
            .flex_col()
            .child(div().flex().child(summary))
            .children(unfolded)
            .into_any_element()
    }

    fn render_plan_form(
        &self,
        connection: &Connection,
        form: &PlanForm,
        may_connect: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = &connection.id;
        let yours = may_connect && !connection.from_host;
        let wide = |field: Div| field.flex_1().min_w(px(140.0));
        let saved = id.clone();
        let fields = div()
            .flex()
            .flex_wrap()
            .items_end()
            .gap(px(14.0))
            .when(yours, |row| {
                row.child(wide(self.text_field("What to call it", &form.name, cx)))
            })
            .child(wide(self.text_field(
                "Limit, in millions of tokens",
                &form.millions,
                cx,
            )))
            .child(wide(self.select_field("Every", &form.period, cx)))
            .when(may_connect, |row| {
                row.child(wide(self.text_field("Answers at once", &form.slots, cx)))
            })
            .child(
                self.button(format!("save-{id}"), "Save", window, cx)
                    .min_h(px(48.0))
                    .mx_0()
                    .on_click(cx.listener(move |page, _, _, cx| page.save_plan(&saved, cx))),
            );
        let address = may_connect.then(|| {
            div()
                .mt(px(14.0))
                .text_size(px(13.0))
                .line_height(px(18.0))
                .text_color(self.theme.ink_3)
                .child(SharedString::from(connection.url.clone()))
        });
        let buttons = if self.leaving.as_ref() == Some(id) {
            self.render_leaving(connection, window, cx)
        } else {
            self.render_connection_buttons(id, yours, window, cx)
        };
        div()
            .flex()
            .flex_col()
            .child(fields)
            .children(address)
            .child(buttons)
            .into_any_element()
    }

    fn render_connection_buttons(
        &self,
        id: &str,
        yours: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (looked, left) = (id.to_string(), id.to_string());
        div()
            .flex()
            .flex_wrap()
            .gap_x(px(24.0))
            .child(
                self.button(format!("look-{id}"), "Look for new models", window, cx)
                    .on_click(cx.listener(move |page, _, _, cx| page.look(&looked, cx))),
            )
            .when(yours, |row| {
                row.child(
                    self.button(format!("disconnect-{id}"), "Disconnect", window, cx)
                        .on_click(cx.listener(move |page, _, window, cx| {
                            page.leaving = Some(left.clone());
                            window.focus(&page.stay, cx);
                            cx.notify();
                        })),
                )
            })
            .into_any_element()
    }

    fn render_leaving(
        &self,
        connection: &Connection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = connection.id.clone();
        let words = format!("Disconnect {}? Its models go with it.", connection.name);
        div()
            .id(SharedString::from(format!("leaving-{id}")))
            .role(Role::Group)
            .aria_label(words.clone())
            .mt(px(14.0))
            .flex()
            .flex_wrap()
            .items_center()
            .gap_x(px(24.0))
            .child(self.quiet(words).text_color(self.theme.ink))
            .child(
                self.button(format!("leave-{id}"), "Disconnect", window, cx)
                    .text_color(self.theme.accent)
                    .on_click(cx.listener(move |page, _, _, cx| page.disconnect(&id, cx))),
            )
            .child(
                self.worded(
                    self.pressable_at(self.stay.clone(), "stay".into()),
                    "Keep it",
                )
                .on_click(cx.listener(|page, _, _, cx| {
                    page.leaving = None;
                    cx.notify();
                })),
            )
            .into_any_element()
    }

    fn render_new(
        &self,
        connected: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let words = if connected {
            "Connect another"
        } else {
            "Connect a model"
        };
        let chosen = self.new.as_ref().map(|form| form.provider);
        let providers: Vec<_> = PROVIDERS
            .iter()
            .enumerate()
            .map(|(index, provider)| {
                let on = chosen == Some(index);
                self.button(format!("provider-{index}"), provider.name, window, cx)
                    .aria_toggled(if on { Toggled::True } else { Toggled::False })
                    .when(on, |button| button.text_color(self.theme.accent))
                    .on_click(cx.listener(move |page, _, _, cx| page.choose_provider(index, cx)))
            })
            .collect();
        let form = self
            .new
            .as_ref()
            .map(|form| self.render_new_form(form, window, cx));
        div()
            .mt(px(44.0))
            .flex()
            .flex_col()
            .child(self.heading("connect-heading".into(), words.into()))
            .child(div().flex().flex_wrap().gap_x(px(24.0)).children(providers))
            .children(form)
            .into_any_element()
    }

    fn render_new_form(
        &self,
        form: &NewForm,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = &self.theme;
        let words = if self.connecting {
            "Looking…"
        } else {
            "Connect"
        };
        div()
            .mt(px(12.0))
            .max_w(px(440.0))
            .flex()
            .flex_col()
            .gap(px(16.0))
            .child(self.text_field("What to call it", &form.name, cx))
            .child(self.text_field("Address", &form.url, cx))
            .when(PROVIDERS[form.provider].key, |column| {
                column.child(self.text_field("Key", &form.key, cx))
            })
            .child(self.text_field("Model, if you know which one", &form.model, cx))
            .children(self.render_problem(&Part::New))
            .child(
                self.button("connect", words, window, cx)
                    .min_h(px(48.0))
                    .mx_0()
                    .justify_center()
                    .rounded(px(10.0))
                    .bg(theme.accent_fill)
                    .text_color(theme.ink)
                    .when(self.connecting, |button| button.opacity(0.6))
                    .on_click(cx.listener(|page, _, _, cx| page.connect(cx))),
            )
            .into_any_element()
    }
}

/// What the arrows make of a rating: they stop at both ends.
fn rating_for_key(key: &str, rating: u8) -> Option<u8> {
    match key {
        "left" | "down" => Some(rating.saturating_sub(1).max(1)),
        "right" | "up" => Some((rating + 1).min(5)),
        _ => None,
    }
}

/// What a rating means, when the mouse rests on it.
struct Hint(&'static str);

impl Render for Hint {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::dark();
        div()
            .px(px(10.0))
            .py(px(6.0))
            .rounded(px(6.0))
            .bg(theme.raised)
            .border_1()
            .border_color(theme.line)
            .font_family(crate::theme::SANS)
            .text_size(px(13.0))
            .text_color(theme.ink)
            .child(self.0)
    }
}

impl Render for ModelsPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.places.borrow_mut().clear();
        let all = self.all(cx).cloned();
        let top = self.render_problem(&Part::Top);
        let content = all.map(|all| {
            let defaults = all
                .in_use()
                .next()
                .is_some()
                .then(|| self.render_defaults(cx));
            let connections: Vec<_> = all
                .connections
                .iter()
                .map(|connection| self.render_connection(connection, &all, window, cx))
                .collect();
            let new = all
                .may_connect
                .then(|| self.render_new(!connections.is_empty(), window, cx));
            div()
                .flex()
                .flex_col()
                .children(defaults)
                .children(connections)
                .children(new)
        });
        let body = div().flex().flex_col().children(top).children(content);
        div()
            .size_full()
            .track_focus(&self.focus)
            .on_action(cx.listener(|page, _: &NextStop, window, cx| page.step(false, window, cx)))
            .on_action(
                cx.listener(|page, _: &PreviousStop, window, cx| page.step(true, window, cx)),
            )
            .child(scrolled_sheet(
                &self.theme,
                Some("Models".into()),
                body,
                Some(&self.scroll),
                cx,
            ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::size;

    #[test]
    fn arrows_change_a_rating_between_one_and_five() {
        assert_eq!(rating_for_key("right", 3), Some(4));
        assert_eq!(rating_for_key("up", 5), Some(5));
        assert_eq!(rating_for_key("left", 1), Some(1));
        assert_eq!(rating_for_key("tab", 3), None);
    }

    #[test]
    fn the_page_follows_the_keyboard() {
        let view = Bounds::new(point(px(0.0), px(0.0)), size(px(800.0), px(600.0)));
        let at = |top: f32| Bounds::new(point(px(0.0), px(top)), size(px(100.0), px(44.0)));
        assert_eq!(scroll_into_view(at(300.0), view), px(0.0));
        assert_eq!(scroll_into_view(at(700.0), view), px(-216.0));
        assert_eq!(scroll_into_view(at(-50.0), view), px(122.0));
    }
}
