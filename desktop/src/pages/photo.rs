//! One photo from an answer as large as it goes, with the others below it.
use super::Go;
use crate::exchange::Exchange;
use crate::home::{Picture, PictureSize};
use crate::photos::{describe, describe_where, photo};
use crate::select::ring;
use crate::theme::Theme;
use crate::when::day_taken;
use gpui::{
    AnyElement, Context, Div, Entity, EventEmitter, FocusHandle, Focusable, FontWeight, Hsla,
    ObjectFit, Role, ScrollHandle, SharedString, Stateful, Window, actions, div, prelude::*, px,
    rgb,
};

actions!(photo, [Previous, Next]);

/// A photo is judged on dark, whatever is around it.
const GROUND: u32 = 0x141210;
const BUTTON: u32 = 0x43403c;
const SMALL: f32 = 56.0;

pub struct PhotoPage {
    theme: Theme,
    focus: FocusHandle,
    pictures: Vec<Picture>,
    at: usize,
    exchange: Entity<Exchange>,
    strip: ScrollHandle,
}

impl EventEmitter<Go> for PhotoPage {}

impl Focusable for PhotoPage {
    fn focus_handle(&self, _: &gpui::App) -> FocusHandle {
        self.focus.clone()
    }
}

impl PhotoPage {
    pub fn new(
        of: &str,
        id: &str,
        exchange: Entity<Exchange>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let pictures = exchange.read(cx).conversation.read(cx).pictures(of);
        let at = pictures.iter().position(|picture| picture.id == id);
        let mut page = Self {
            theme: Theme::dark(),
            focus,
            pictures,
            at: 0,
            exchange,
            strip: ScrollHandle::new(),
        };
        page.show(at.unwrap_or(0), cx);
        page
    }

    fn show(&mut self, at: usize, cx: &mut Context<Self>) {
        let Some(picture) = self.pictures.get(at) else {
            return;
        };
        let album = self.exchange.read(cx).album.clone();
        album.update(cx, |album, _| album.retry(&picture.id));
        self.at = at;
        self.strip.scroll_to_item(at);
        cx.notify();
    }

    fn step(&mut self, back: bool, cx: &mut Context<Self>) {
        let to = if back {
            self.at.checked_sub(1)
        } else {
            Some(self.at + 1)
        };
        if let Some(to) = to {
            self.show(to, cx);
        }
    }

    fn button(&self, id: &'static str) -> Stateful<Div> {
        let ink = self.theme.ink;
        ring(div().id(id), &self.theme)
            .role(Role::Button)
            .tab_index(0)
            .flex_none()
            .h(px(44.0))
            .min_w(px(44.0))
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .bg(rgb(BUTTON))
            .text_color(ink)
            .hover(|button| button.opacity(0.85))
    }

    fn render_bar(&self, picture: &Picture, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let day = picture.taken.as_deref().and_then(day_taken);
        let opens = picture.opens.clone().filter(|it| it.to.starts_with('/'));
        let top = if cfg!(target_os = "macos") {
            36.0
        } else {
            10.0
        };
        div()
            .flex()
            .items_center()
            .gap(px(12.0))
            .pt(px(top))
            .pb(px(10.0))
            .pl(px(24.0))
            .pr(px(14.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(px(13.0))
                    .line_height(px(18.0))
                    .text_color(theme.ink_2)
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .text_color(theme.ink)
                            .child(day.unwrap_or("Photo".into())),
                    )
                    .child(describe_where(picture, self.at, self.pictures.len())),
            )
            .children(opens.map(|opens| {
                let to = self.exchange.read(cx).client.home().url(&opens.to);
                let words = SharedString::from(format!("Open in {}", opens.name));
                self.button("open")
                    .px(px(18.0))
                    .aria_label(words.clone())
                    .text_size(px(13.0))
                    .font_weight(FontWeight::BOLD)
                    .child(words)
                    .on_click(move |_, _, cx| cx.open_url(&to))
            }))
            .child(
                self.button("close")
                    .aria_label("Close")
                    .text_size(px(24.0))
                    .child("×")
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Go::Close))),
            )
            .into_any_element()
    }

    fn render_photo(&self, picture: &Picture, cx: &mut Context<Self>) -> AnyElement {
        let album = &self.exchange.read(cx).album;
        let layer = |size| {
            let whole = photo(album, &picture.id, size, ObjectFit::Contain, cx);
            div().absolute().inset_0().child(whole)
        };
        let problem = album.read(cx).problem(&picture.id, PictureSize::Large);
        let problem = problem.map(|why| SharedString::from(why.to_string()));
        let arrow = |id, name: &'static str, sign: &'static str| {
            self.button(id)
                .aria_label(name)
                .absolute()
                .top_1_2()
                .mt(px(-22.0))
                .text_size(px(24.0))
                .child(sign)
        };
        div()
            .id("large")
            .role(Role::Image)
            .aria_label(describe(picture))
            .relative()
            .flex_1()
            .min_h_0()
            .child(layer(PictureSize::Small))
            .child(layer(PictureSize::Large))
            .children(problem.map(|problem| {
                div()
                    .id("problem")
                    .role(Role::Alert)
                    .aria_label(problem.clone())
                    .absolute()
                    .inset_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_color(self.theme.ink_2)
                    .child(problem)
            }))
            .when(self.at > 0, |place| {
                place.child(
                    arrow("previous", "Previous photo", "‹")
                        .left(px(20.0))
                        .on_click(cx.listener(|page, _, _, cx| page.step(true, cx))),
                )
            })
            .when(self.at + 1 < self.pictures.len(), |place| {
                place.child(
                    arrow("next", "Next photo", "›")
                        .right(px(20.0))
                        .on_click(cx.listener(|page, _, _, cx| page.step(false, cx))),
                )
            })
            .into_any_element()
    }

    fn render_strip(&self, cx: &mut Context<Self>) -> AnyElement {
        let album = &self.exchange.read(cx).album;
        let here = self.theme.accent_fill;
        let all: Vec<AnyElement> = self
            .pictures
            .iter()
            .enumerate()
            .map(|(at, picture)| {
                let on = at == self.at;
                let line: Hsla = if on { here } else { gpui::transparent_black() };
                let small = photo(album, &picture.id, PictureSize::Small, ObjectFit::Cover, cx);
                let accent = self.theme.marker;
                div()
                    .id(("small", at))
                    .focus_visible(move |tile| tile.border_2().border_color(accent))
                    .role(Role::Button)
                    .aria_label(describe(picture))
                    .tab_index(0)
                    .flex_none()
                    .w(px(if on { SMALL * 1.5 } else { SMALL }))
                    .cursor_pointer()
                    .child(div().h(px(SMALL)).overflow_hidden().child(small))
                    .child(div().mt(px(3.0)).h(px(3.0)).bg(line))
                    .on_click(cx.listener(move |page, _, _, cx| page.show(at, cx)))
                    .into_any_element()
            })
            .collect();
        div()
            .flex()
            .justify_center()
            .px(px(12.0))
            .pt(px(12.0))
            .pb(px(14.0))
            .child(
                div()
                    .id("strip")
                    .role(Role::Group)
                    .aria_label("Photos in this answer")
                    .max_w_full()
                    .flex()
                    .gap(px(3.0))
                    .overflow_x_scroll()
                    .track_scroll(&self.strip)
                    .children(all),
            )
            .into_any_element()
    }
}

impl Render for PhotoPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let page = div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(GROUND))
            .text_color(self.theme.ink)
            .key_context("Photo")
            .track_focus(&self.focus)
            .on_action(cx.listener(|page, _: &Previous, _, cx| page.step(true, cx)))
            .on_action(cx.listener(|page, _: &Next, _, cx| page.step(false, cx)));
        let Some(picture) = self.pictures.get(self.at).cloned() else {
            return page;
        };
        page.child(self.render_bar(&picture, cx))
            .child(self.render_photo(&picture, cx))
            .when(self.pictures.len() > 1, |page| {
                page.child(self.render_strip(cx))
            })
    }
}
