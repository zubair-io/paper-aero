//! Photos that Chat shows: fetched when they come into view, and laid out whole in rows.
use crate::exchange::Exchange;
use crate::home::{Client, Picture, PictureSize};
use crate::pages::{Go, Page};
use crate::select::ring;
use crate::theme::Theme;
use crate::when::{day_taken, time_taken};
use gpui::{
    AnyElement, App, Context, Entity, FontWeight, Image, ImageFormat, ObjectFit, Role,
    SharedString, canvas, div, img, prelude::*, px,
};
use std::collections::HashMap;
use std::sync::Arc;

const GAP: f32 = 4.0;
const MOST_IN_ANSWER: usize = 6;
/// How tall a photo gets when it's the only one.
const TALLEST: f32 = 300.0;
const SQUARISH: f32 = 4.0 / 3.0;
/// A last row that comes this close to the edge goes all the way.
const NEARLY_FULL: f32 = 0.8;

type Key = (String, PictureSize);

enum Held {
    Asked,
    Here(Arc<Image>),
    Missing(String),
}

/// The photos this window has fetched. Older ones go again, since each takes megabytes once drawn.
pub struct Album {
    client: Client,
    held: HashMap<Key, Held>,
    /// The oldest first.
    here: Vec<Key>,
}

impl Album {
    pub fn new(client: Client) -> Self {
        Self {
            client,
            held: HashMap::new(),
            here: Vec::new(),
        }
    }

    fn photo(&self, id: &str, size: PictureSize) -> Option<Arc<Image>> {
        match self.held.get(&(id.to_string(), size)) {
            Some(Held::Here(photo)) => Some(photo.clone()),
            _ => None,
        }
    }

    /// Why a photo isn't here, once that is known.
    pub fn problem(&self, id: &str, size: PictureSize) -> Option<&str> {
        match self.held.get(&(id.to_string(), size)) {
            Some(Held::Missing(why)) => Some(why),
            _ => None,
        }
    }

    /// Lets a photo that didn't come be asked for again.
    pub fn retry(&mut self, id: &str) {
        self.held
            .retain(|(held, _), what| held != id || !matches!(what, Held::Missing(_)));
    }

    fn want(&mut self, key: Key, cx: &mut Context<Self>) {
        if self.held.contains_key(&key) {
            return;
        }
        self.held.insert(key.clone(), Held::Asked);
        let client = self.client.clone();
        let (id, size) = key.clone();
        let fetching = cx
            .background_executor()
            .spawn(async move { client.picture(&id, size) });
        cx.spawn(async move |album, cx| {
            let answer = fetching.await;
            let _ = album.update(cx, |album, cx| album.keep(key, answer, cx));
        })
        .detach();
    }

    fn keep(
        &mut self,
        key: Key,
        answer: Result<(String, Vec<u8>), String>,
        cx: &mut Context<Self>,
    ) {
        let photo = answer.and_then(|(kind, bytes)| {
            let format = ImageFormat::from_mime_type(&kind)
                .filter(|format| *format != ImageFormat::Svg)
                .ok_or("That photo can’t be shown here.")?;
            Ok(Arc::new(Image::from_bytes(format, bytes)))
        });
        let held = match photo {
            Ok(photo) => {
                self.here.push(key.clone());
                Held::Here(photo)
            }
            Err(why) => Held::Missing(why),
        };
        let size = key.1;
        self.held.insert(key, held);
        self.let_go(size, cx);
        cx.notify();
    }

    fn let_go(&mut self, size: PictureSize, cx: &mut Context<Self>) {
        let most = match size {
            PictureSize::Small => 200,
            PictureSize::Large => 8,
        };
        let count = self.here.iter().filter(|(_, held)| *held == size).count();
        if count <= most {
            return;
        }
        let Some(oldest) = self.here.iter().position(|(_, held)| *held == size) else {
            return;
        };
        if let Some(Held::Here(photo)) = self.held.remove(&self.here.remove(oldest)) {
            photo.remove_asset(cx);
        }
    }
}

/// One photo, filling what it is put in. It is asked for once it can be seen.
pub fn photo(
    album: &Entity<Album>,
    id: &str,
    size: PictureSize,
    fit: ObjectFit,
    cx: &App,
) -> AnyElement {
    let key = (id.to_string(), size);
    let is_held = album.read(cx).held.contains_key(&key);
    let asking = album.clone();
    div()
        .relative()
        .size_full()
        .when(!is_held, |place| {
            place.child(
                canvas(
                    move |bounds, window, cx| {
                        if window.content_mask().bounds.intersects(&bounds) {
                            cx.defer(move |cx| asking.update(cx, |album, cx| album.want(key, cx)));
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full(),
            )
        })
        .children(
            album
                .read(cx)
                .photo(id, size)
                .map(|photo| img(photo).size_full().object_fit(fit)),
        )
        .into_any_element()
}

/// "A hill, Thursday, October 8, San Francisco", for someone who can't see it.
pub fn describe(picture: &Picture) -> SharedString {
    let day = picture.taken.as_deref().and_then(day_taken);
    let about = picture.about.clone().unwrap_or("Photo".into());
    [Some(about), day, picture.place.clone()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(", ")
        .into()
}

/// The time and place, and which one it is of how many.
pub fn describe_where(picture: &Picture, at: usize, all: usize) -> String {
    let time = picture.taken.as_deref().and_then(time_taken);
    let count = (all > 1).then(|| format!("{} of {all}", at + 1));
    [time, picture.place.clone(), count]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ")
}

fn ratio(picture: &Picture) -> f32 {
    match (picture.width, picture.height) {
        (Some(width), Some(height)) if width > 0.0 && height > 0.0 => width / height,
        _ => SQUARISH,
    }
}

#[derive(Debug, PartialEq)]
struct Row {
    /// Each photo's place among all, and its width.
    photos: Vec<(usize, f32)>,
    height: f32,
}

/// Whole photos next to each other: each row ends where filling the width gives it about this
/// height. The same as the web app's `toRows`.
fn rows(ratios: &[f32], width: f32, tall: f32) -> Vec<Row> {
    let mut done: Vec<Vec<usize>> = Vec::new();
    let mut row: Vec<usize> = Vec::new();
    let sum = |row: &[usize]| row.iter().map(|&at| ratios[at]).sum::<f32>();
    for (at, ratio) in ratios.iter().enumerate() {
        let before = width / sum(&row);
        let after = width / (sum(&row) + ratio);
        if after > tall {
            row.push(at);
        } else if !row.is_empty() && before - tall < tall - after {
            done.push(std::mem::replace(&mut row, vec![at]));
        } else {
            row.push(at);
            done.push(std::mem::take(&mut row));
        }
    }
    match (row.as_slice(), done.last_mut()) {
        ([], _) => {}
        (&[only], Some(last)) if ratios[only] * tall < width * NEARLY_FULL => last.push(only),
        _ => done.push(row),
    }
    done.into_iter()
        .map(|row| {
            let filled = sum(&row) * tall;
            let gaps = GAP * (row.len() - 1) as f32;
            let room = if filled > width * NEARLY_FULL {
                width
            } else {
                filled
            };
            let height = (room - gaps) / sum(&row);
            Row {
                photos: row.iter().map(|&at| (at, ratios[at] * height)).collect(),
                height,
            }
        })
        .collect()
}

/// The photos under one answer.
pub struct Shown<'a> {
    pub exchange: &'a Entity<Exchange>,
    pub theme: &'a Theme,
    /// The answer.
    pub of: &'a str,
    pub pictures: &'a [Picture],
    pub cx: &'a App,
}

impl Shown<'_> {
    /// One large, or the first few in rows with the rest a press away.
    pub fn in_answer(&self, width: f32) -> AnyElement {
        let under = div().mt(px(20.0)).flex().flex_col().items_start();
        if let [only] = self.pictures {
            let shape = ratio(only);
            let wide = (TALLEST * shape).min(width);
            let size = PictureSize::Large;
            return under
                .child(self.tile(only, size, wide, wide / shape))
                .into_any_element();
        }
        let all = self.pictures.len();
        let first = &self.pictures[..all.min(MOST_IN_ANSWER)];
        under
            .child(self.rows(first, width))
            .when(all > first.len(), |under| under.child(self.see_all(all)))
            .into_any_element()
    }

    pub fn rows(&self, pictures: &[Picture], width: f32) -> AnyElement {
        let ratios: Vec<f32> = pictures.iter().map(ratio).collect();
        let tall = if width > 600.0 { 210.0 } else { 150.0 };
        div()
            .flex()
            .flex_col()
            .gap(px(GAP))
            .children(rows(&ratios, width, tall).into_iter().map(|row| {
                div()
                    .flex()
                    .gap(px(GAP))
                    .children(row.photos.into_iter().map(|(at, wide)| {
                        self.tile(&pictures[at], PictureSize::Small, wide, row.height)
                    }))
            }))
            .into_any_element()
    }

    fn tile(&self, picture: &Picture, size: PictureSize, width: f32, height: f32) -> AnyElement {
        let album = &self.exchange.read(self.cx).album;
        let id = SharedString::from(format!("{}-photo-{}", self.of, picture.id));
        let page = Page::Photo {
            of: self.of.into(),
            id: picture.id.clone(),
        };
        let accent = self.theme.marker;
        div()
            .id(id)
            .focus_visible(move |tile| tile.border_2().border_color(accent))
            .role(Role::Link)
            .aria_label(describe(picture))
            .tab_index(0)
            .flex_none()
            .w(px(width))
            .h(px(height))
            .overflow_hidden()
            .bg(self.theme.raised)
            .cursor_pointer()
            .hover(|tile| tile.opacity(0.9))
            .child(photo(album, &picture.id, size, ObjectFit::Cover, self.cx))
            .on_click(self.opens(page))
            .into_any_element()
    }

    fn see_all(&self, count: usize) -> AnyElement {
        let theme = self.theme;
        let words = SharedString::from(format!("See all {count} photos"));
        ring(
            div().id(SharedString::from(format!("{}-all", self.of))),
            theme,
        )
        .role(Role::Link)
        .aria_label(words.clone())
        .tab_index(0)
        .mt(px(8.0))
        .ml(px(-2.0))
        .h(px(44.0))
        .flex()
        .items_center()
        .gap(px(8.0))
        .cursor_pointer()
        .text_size(px(13.0))
        .font_weight(FontWeight::BOLD)
        .text_color(theme.ink)
        .hover(|link| link.text_color(theme.ink_2))
        .child(words)
        .child("›")
        .on_click(self.opens(Page::Photos(self.of.into())))
        .into_any_element()
    }

    fn opens(
        &self,
        page: Page,
    ) -> impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut App) + 'static {
        let exchange = self.exchange.clone();
        move |_, _, cx| exchange.update(cx, |_, cx| cx.emit(Go::Page(page.clone())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counts(ratios: &[f32], width: f32, tall: f32) -> Vec<usize> {
        let rows = rows(ratios, width, tall);
        rows.iter().map(|row| row.photos.len()).collect()
    }

    #[test]
    fn rows_end_where_their_height_comes_closest() {
        assert_eq!(
            counts(&[1.5, 0.67, 1.33, 1.78, 1.0, 1.5], 760.0, 210.0),
            [3, 3]
        );
        assert_eq!(counts(&[1.5, 1.5, 0.7], 600.0, 200.0), [3]);
        assert_eq!(counts(&[1.5, 1.5, 3.0], 600.0, 200.0), [2, 1]);
    }

    #[test]
    fn a_full_row_is_as_wide_as_its_place_and_few_photos_do_not_stretch() {
        let full = &rows(&[1.5, 1.0, 1.3], 760.0, 210.0)[0];
        let wide: f32 = full.photos.iter().map(|(_, wide)| wide).sum();
        assert!((wide + 2.0 * GAP - 760.0).abs() < 0.1);
        let few = &rows(&[1.0, 1.0], 1000.0, 200.0)[0];
        assert!((few.height - 198.0).abs() < 0.1);
    }

    #[test]
    fn says_what_and_where() {
        let picture = Picture {
            taken: Some("2025-10-08T14:15".into()),
            place: Some("San Francisco".into()),
            ..Picture::default()
        };
        assert_eq!(
            describe_where(&picture, 4, 9),
            "2:15 PM · San Francisco · 5 of 9"
        );
        assert_eq!(describe_where(&Picture::default(), 0, 1), "");
        assert!(describe(&picture).starts_with("Photo, Wednesday, October 8"));
    }
}
