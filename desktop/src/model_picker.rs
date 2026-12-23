//! Who you're talking to, and the way to talk to someone else.
use crate::home::Client;
use crate::models::{ModelChoices, Models, Role as ModelRole, short_name};
use crate::pages::{Go, Page};
use crate::select::{Choice, Look, Picked, Select, ring};
use crate::theme::Theme;
use gpui::{
    Context, Entity, EventEmitter, FontWeight, Role, SharedString, Subscription, Window, div,
    prelude::*, px,
};

const MORE: &str = "more";
/// The web app names the control only when there is this much room.
const ROOMY: f32 = 900.0;

pub struct ModelPicker {
    theme: Theme,
    pub models: Entity<ModelChoices>,
    select: Entity<Select>,
    problem: bool,
    _listening: [Subscription; 2],
}

impl EventEmitter<Go> for ModelPicker {}

impl ModelPicker {
    pub fn new(client: Client, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let models = cx.new(|_| ModelChoices::new(client));
        let select = cx.new(|cx| Select::new("Model you talk to", Look::Plain, window, cx));
        let changed = cx.observe(&models, |picker, models, cx| {
            let Some(all) = models.read(cx).all.clone() else {
                return;
            };
            picker.select.update(cx, |select, cx| {
                select.set(offered(&all), all.defaults.chat.as_deref(), cx)
            });
            cx.notify();
        });
        let picked = cx.subscribe(&select, |picker, _, Picked(value), cx| {
            picker.pick(value, cx);
        });
        Self {
            theme: Theme::dark(),
            models,
            select,
            problem: false,
            _listening: [changed, picked],
        }
    }

    /// Reads the models again. If it fails, what was there stays.
    pub fn load(&mut self, cx: &mut Context<Self>) {
        self.models
            .update(cx, |models, cx| models.load(cx))
            .detach();
    }

    fn pick(&mut self, value: &str, cx: &mut Context<Self>) {
        self.problem = false;
        cx.notify();
        if value == MORE {
            cx.emit(Go::Page(Page::Models));
            return;
        }
        let changed = self.models.update(cx, |models, cx| {
            models.set_default(ModelRole::Chat, value, cx)
        });
        cx.spawn(async move |picker, cx| {
            let failed = changed.await.is_err();
            let _ = picker.update(cx, |picker, cx| {
                picker.problem = failed;
                cx.notify();
            });
        })
        .detach();
    }
}

fn offered(all: &Models) -> Vec<Choice> {
    let more = Choice {
        value: MORE.into(),
        name: "More models…".into(),
    };
    choices(all).into_iter().chain([more]).collect()
}

/// The models that are in use, to choose from.
pub fn choices(all: &Models) -> Vec<Choice> {
    all.in_use()
        .map(|model| Choice {
            value: model.id.clone().into(),
            name: SharedString::from(short_name(&model.name).to_string()),
        })
        .collect()
}

impl Render for ModelPicker {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &self.theme;
        let in_use = self
            .models
            .read(cx)
            .all
            .as_ref()
            .map(|all| all.in_use().next().is_some());
        let named = window.viewport_size().width >= px(ROOMY);
        div()
            .flex()
            .items_center()
            .text_size(px(13.0))
            .text_color(theme.ink_2)
            .when(in_use == Some(true), |row| {
                row.children(named.then(|| {
                    div()
                        .flex_none()
                        .mr(px(4.0))
                        .text_color(theme.ink_3)
                        .child("Talking to")
                }))
                .child(
                    div()
                        .max_w(px(220.0))
                        .font_weight(FontWeight::BOLD)
                        .child(self.select.clone()),
                )
            })
            .when(in_use == Some(false), |row| {
                row.child(
                    ring(div().id("connect-a-model"), theme)
                        .role(Role::Link)
                        .tab_index(0)
                        .rounded(px(6.0))
                        .cursor_pointer()
                        .font_weight(FontWeight::BOLD)
                        .hover(|link| link.text_color(theme.ink))
                        .child("Connect a model")
                        .on_click(cx.listener(|_, _, _, cx| cx.emit(Go::Page(Page::Models)))),
                )
            })
            .when(self.problem, |row| {
                row.child(
                    div()
                        .id("picker-problem")
                        .role(Role::Alert)
                        .ml(px(8.0))
                        .text_color(theme.active)
                        .child("That didn’t change. Try once more."),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_the_models_in_use_and_a_way_to_the_rest() {
        let all: Models = serde_json::from_str(
            r#"{"connections":[],"models":[
            {"id":"a","connection":"c","name":"muse:latest","inUse":true,"rating":3,"context":null},
            {"id":"b","connection":"c","name":"tiny","inUse":false,"rating":1,"context":null}],
            "defaults":{"chat":"a","worker":"a"},"mayConnect":true}"#,
        )
        .unwrap();
        let names: Vec<_> = offered(&all)
            .into_iter()
            .map(|choice| choice.name)
            .collect();
        assert_eq!(names, ["muse", "More models…"]);
    }
}
