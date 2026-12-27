//! All the photos under one answer, by day.
use super::{Go, close_button};
use crate::chat::photos_beside;
use crate::exchange::{Exchange, column_in};
use crate::home::Picture;
use crate::photos::Shown;
use crate::theme::{LIGHT, Theme};
use crate::when::day_taken;
use gpui::{
    Context, Entity, EventEmitter, FocusHandle, Focusable, FontWeight, Role, SharedString, Window,
    div, prelude::*, px,
};

const COUNTS: [&str; 11] = [
    "No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
];
const MOST_PLACES: usize = 2;

struct Day {
    name: String,
    places: Vec<String>,
    pictures: Vec<Picture>,
}

fn by_day(pictures: Vec<Picture>) -> Vec<Day> {
    let mut days: Vec<Day> = Vec::new();
    for picture in pictures {
        let name = picture.taken.as_deref().and_then(day_taken);
        let name = name.unwrap_or("Day not known".into());
        let at = days.iter().position(|day| day.name == name);
        let at = at.unwrap_or_else(|| {
            days.push(Day {
                name,
                places: Vec::new(),
                pictures: Vec::new(),
            });
            days.len() - 1
        });
        let day = &mut days[at];
        let new = picture.place.iter().filter(|it| !day.places.contains(it));
        let new: Vec<String> = new.cloned().collect();
        day.places.extend(new);
        day.places.truncate(MOST_PLACES);
        day.pictures.push(picture);
    }
    days
}

fn title(count: usize) -> String {
    let number = COUNTS.get(count).map(|word| word.to_string());
    let photos = if count == 1 { "photo" } else { "photos" };
    format!("{} {photos}", number.unwrap_or(count.to_string()))
}

pub struct PhotosPage {
    theme: Theme,
    focus: FocusHandle,
    of: String,
    title: SharedString,
    days: Vec<Day>,
    exchange: Entity<Exchange>,
}

impl EventEmitter<Go> for PhotosPage {}

impl Focusable for PhotosPage {
    fn focus_handle(&self, _: &gpui::App) -> FocusHandle {
        self.focus.clone()
    }
}

impl PhotosPage {
    pub fn new(
        of: String,
        exchange: Entity<Exchange>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let pictures = exchange.read(cx).conversation.read(cx).pictures(&of);
        Self {
            theme: Theme::dark(),
            focus,
            of,
            title: title(pictures.len()).into(),
            days: by_day(pictures),
            exchange,
        }
    }
}

impl Render for PhotosPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let width = column_in(photos_beside(window));
        let theme = &self.theme;
        let days = self.days.iter().map(|day| {
            let shown = Shown {
                exchange: &self.exchange,
                theme,
                of: &self.of,
                pictures: &day.pictures,
                cx,
            };
            div()
                .mt(px(28.0))
                .child(
                    div()
                        .id(SharedString::from(day.name.clone()))
                        .role(Role::Heading)
                        .aria_level(2)
                        .mb(px(10.0))
                        .flex()
                        .gap(px(6.0))
                        .text_size(px(13.0))
                        .line_height(px(16.0))
                        .text_color(theme.ink_2)
                        .child(div().font_weight(FontWeight::BOLD).child(day.name.clone()))
                        .child(div().text_color(theme.ink_3).child(day.places.join(", "))),
                )
                .child(shown.rows(&day.pictures, width))
        });
        let body = div()
            .w(px(width))
            .child(
                div()
                    .id("page-title")
                    .role(Role::Heading)
                    .aria_level(1)
                    .mr(px(40.0))
                    .font_family(LIGHT)
                    .text_size(px(40.0))
                    .line_height(px(44.0))
                    .child(self.title.clone()),
            )
            .children(days);
        div()
            .size_full()
            .relative()
            .track_focus(&self.focus)
            .child(
                div()
                    .id("photos")
                    .size_full()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .items_center()
                    .pt(px(36.0))
                    .pb(px(48.0))
                    .child(body),
            )
            .child(close_button(theme, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn photos_stand_under_their_day() {
        let taken = |day: &str, place: &str| Picture {
            taken: Some(format!("{day}T10:00")),
            place: Some(place.into()),
            ..Picture::default()
        };
        let days = by_day(vec![
            taken("2024-10-08", "Harbour"),
            taken("2024-10-08", "Hill"),
            taken("2024-10-09", "Hill"),
            Picture::default(),
        ]);
        let shape: Vec<_> = days
            .iter()
            .map(|day| (day.name.as_str(), day.pictures.len(), day.places.len()))
            .collect();
        assert_eq!(
            shape,
            [
                ("Tuesday, October 8, 2024", 2, 2),
                ("Wednesday, October 9, 2024", 1, 1),
                ("Day not known", 1, 0)
            ]
        );
        assert_eq!(title(9), "Nine photos");
        assert_eq!(title(1), "One photo");
        assert_eq!(title(24), "24 photos");
    }
}
