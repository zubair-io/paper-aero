//! Choosing one of a few, as a web page's select does: a button that opens a list under itself.
use crate::theme::Theme;
use gpui::{
    Anchor, AnyElement, App, Bounds, Context, EventEmitter, FocusHandle, Focusable, FontWeight,
    Hsla, KeyBinding, MouseButton, PathBuilder, Pixels, Role, ScrollHandle, SharedString,
    Subscription, Window, actions, anchored, canvas, deferred, div, point, prelude::*, px,
};
use std::cell::Cell;
use std::rc::Rc;

actions!(select, [Up, Down, First, Last, Pick, Dismiss]);

const CLOSED: &str = "Select";
const OPEN: &str = "OpenSelect";
const ROW: f32 = 40.0;

pub fn bind_keys(cx: &mut App) {
    let open = Some(OPEN);
    cx.bind_keys([
        KeyBinding::new("up", Up, Some(CLOSED)),
        KeyBinding::new("down", Down, Some(CLOSED)),
        KeyBinding::new("up", Up, open),
        KeyBinding::new("down", Down, open),
        KeyBinding::new("home", First, open),
        KeyBinding::new("end", Last, open),
        KeyBinding::new("enter", Pick, open),
        KeyBinding::new("space", Pick, open),
        KeyBinding::new("escape", Dismiss, open),
    ]);
}

#[derive(Clone, Debug, PartialEq)]
pub struct Choice {
    pub value: SharedString,
    pub name: SharedString,
}

/// Someone picked this value. The holder decides, and calls `set` or `choose` to show it.
pub struct Picked(pub SharedString);

#[derive(Clone, Copy, PartialEq)]
pub enum Look {
    /// Words with an arrow, for the header.
    Plain,
    /// A field in a form.
    Field,
}

pub struct Select {
    theme: Theme,
    label: SharedString,
    look: Look,
    choices: Vec<Choice>,
    chosen: Option<usize>,
    /// The row the arrows are on. The list is open when there is one.
    lit: Option<usize>,
    focus: FocusHandle,
    bounds: Rc<Cell<Bounds<Pixels>>>,
    scroll: ScrollHandle,
    _blurred: Subscription,
}

impl EventEmitter<Picked> for Select {}

impl Select {
    pub fn new(
        label: impl Into<SharedString>,
        look: Look,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus = cx.focus_handle().tab_stop(true);
        let blurred = cx.on_blur(&focus, window, |select, _, cx| select.close(cx));
        Self {
            theme: Theme::dark(),
            label: label.into(),
            look,
            choices: Vec::new(),
            chosen: None,
            lit: None,
            focus,
            bounds: Rc::default(),
            scroll: ScrollHandle::new(),
            _blurred: blurred,
        }
    }

    pub fn set(&mut self, choices: Vec<Choice>, chosen: Option<&str>, cx: &mut Context<Self>) {
        let chosen = choices
            .iter()
            .position(|choice| Some(choice.value.as_ref()) == chosen);
        if choices == self.choices && chosen == self.chosen {
            return;
        }
        self.lit = self
            .lit
            .filter(|_| !choices.is_empty())
            .map(|lit| lit.min(choices.len() - 1));
        self.choices = choices;
        self.chosen = chosen;
        cx.notify();
    }

    pub fn choose(&mut self, value: &str, cx: &mut Context<Self>) {
        self.set(self.choices.clone(), Some(value), cx);
    }

    pub fn chosen(&self) -> Option<&str> {
        Some(self.choices.get(self.chosen?)?.value.as_ref())
    }

    fn open(&mut self, cx: &mut Context<Self>) {
        if !self.choices.is_empty() {
            self.light(self.chosen.unwrap_or(0), cx);
        }
    }

    fn close(&mut self, cx: &mut Context<Self>) {
        if self.lit.take().is_some() {
            cx.notify();
        }
    }

    fn light(&mut self, row: usize, cx: &mut Context<Self>) {
        self.lit = Some(row);
        self.scroll.scroll_to_item(row);
        cx.notify();
    }

    fn step(&mut self, by: isize, cx: &mut Context<Self>) {
        match self.lit {
            None => self.open(cx),
            Some(lit) => self.light(stepped(lit, by, self.choices.len()), cx),
        }
    }

    fn pick(&mut self, row: usize, cx: &mut Context<Self>) {
        self.close(cx);
        if let Some(choice) = self.choices.get(row)
            && self.chosen != Some(row)
        {
            cx.emit(Picked(choice.value.clone()));
        }
    }

    fn render_button(&self) -> AnyElement {
        let theme = &self.theme;
        let bounds = self.bounds.clone();
        let name = self
            .chosen
            .and_then(|row| self.choices.get(row))
            .map(|choice| choice.name.clone())
            .unwrap_or_default();
        div()
            .relative()
            .flex()
            .items_center()
            .gap(px(6.0))
            .when(self.look == Look::Field, |field| {
                field
                    .h(px(44.0))
                    .px(px(12.0))
                    .justify_between()
                    .text_size(px(17.0))
            })
            .child(
                div()
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .child(name),
            )
            .child(arrow(theme.ink_3, false))
            .child(
                canvas(move |at, _, _| bounds.set(at), |_, _, _, _| {})
                    .absolute()
                    .inset_0(),
            )
            .into_any_element()
    }

    fn render_list(&self, lit: usize, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let theme = &self.theme;
        let under = self.bounds.get();
        let list = div()
            .id("choices")
            .role(Role::ListBox)
            .aria_label(self.label.clone())
            .occlude()
            .track_scroll(&self.scroll)
            .overflow_y_scroll()
            .max_h(px(ROW * 8.5))
            .min_w(under.size.width.max(px(180.0)))
            .max_w(px(440.0))
            .p(px(6.0))
            .rounded(px(12.0))
            .border_1()
            .border_color(theme.line)
            .bg(theme.raised)
            .shadow_lg()
            .text_size(px(15.0))
            .font_weight(FontWeight::NORMAL)
            .text_color(theme.ink)
            .children(
                self.choices
                    .iter()
                    .enumerate()
                    .map(|(row, choice)| self.render_choice(row, choice, row == lit, cx)),
            );
        let everywhere = div()
            .id("outside")
            .size_full()
            .occlude()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|select, _, _, cx| {
                    select.close(cx);
                    cx.stop_propagation();
                }),
            )
            .w(window.viewport_size().width)
            .h(window.viewport_size().height);
        div()
            .absolute()
            .child(
                deferred(
                    anchored()
                        .position(point(px(0.0), px(0.0)))
                        .child(everywhere),
                )
                .priority(1),
            )
            .child(
                deferred(
                    anchored()
                        .attach(under, Anchor::BottomLeft)
                        .offset(point(px(0.0), px(6.0)))
                        .child(list),
                )
                .priority(2),
            )
            .into_any_element()
    }

    fn render_choice(
        &self,
        row: usize,
        choice: &Choice,
        lit: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let theme = &self.theme;
        let chosen = self.chosen == Some(row);
        div()
            .id(("choice", row))
            .role(Role::ListBoxOption)
            .aria_label(choice.name.clone())
            .aria_selected(chosen)
            .aria_position_in_set(row + 1)
            .aria_size_of_set(self.choices.len())
            .when(lit, |row| row.aria_active_descendant().bg(theme.yours))
            .flex()
            .flex_none()
            .items_center()
            .justify_between()
            .gap(px(16.0))
            .h(px(ROW))
            .px(px(12.0))
            .rounded(px(8.0))
            .cursor_pointer()
            .child(
                div()
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .child(choice.name.clone()),
            )
            .children(chosen.then(|| tick(theme.accent)))
            .on_mouse_move(cx.listener(move |select, _, _, cx| {
                if select.lit != Some(row) {
                    select.lit = Some(row);
                    cx.notify();
                }
            }))
            .on_click(cx.listener(move |select, _, _, cx| select.pick(row, cx)))
    }
}

impl Render for Select {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &self.theme;
        let chosen = self.chosen.and_then(|row| self.choices.get(row));
        let field = self.look == Look::Field;
        div()
            .id("select")
            .role(Role::ComboBox)
            .aria_label(self.label.clone())
            .aria_expanded(self.lit.is_some())
            .when_some(chosen, |select, chosen| {
                select.aria_value(chosen.name.clone())
            })
            .key_context(if self.lit.is_some() { OPEN } else { CLOSED })
            .track_focus(&self.focus)
            .on_action(cx.listener(|select, _: &Up, _, cx| select.step(-1, cx)))
            .on_action(cx.listener(|select, _: &Down, _, cx| select.step(1, cx)))
            .on_action(cx.listener(|select, _: &First, _, cx| select.light(0, cx)))
            .on_action(cx.listener(|select, _: &Last, _, cx| {
                select.light(select.choices.len().saturating_sub(1), cx)
            }))
            .on_action(cx.listener(|select, _: &Pick, _, cx| {
                if let Some(lit) = select.lit {
                    select.pick(lit, cx)
                }
            }))
            .on_action(cx.listener(|select, _: &Dismiss, _, cx| select.close(cx)))
            .on_click(cx.listener(|select, _, window, cx| {
                window.focus(&select.focus, cx);
                select.open(cx)
            }))
            .min_w_0()
            .cursor_pointer()
            .rounded(px(if field { 10.0 } else { 6.0 }))
            .map(|select| match field {
                true => select.w_full().bg(theme.yours),
                false => select.px(px(6.0)).py(px(4.0)),
            })
            .hover(|select| select.text_color(theme.ink))
            .map(|select| ring(select, theme))
            .child(self.render_button())
            .children(self.lit.map(|lit| self.render_list(lit, window, cx)))
    }
}

impl Focusable for Select {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

/// The next row for the arrows, stopping at both ends.
fn stepped(from: usize, by: isize, count: usize) -> usize {
    from.saturating_add_signed(by).min(count.saturating_sub(1))
}

/// Shows where the keyboard is. The border is always there, so nothing moves when it lights up.
pub fn ring<E: InteractiveElement + Styled>(element: E, theme: &Theme) -> E {
    let accent = theme.accent;
    element
        .border_2()
        .border_color(gpui::transparent_black())
        .focus_visible(move |focused| focused.border_color(accent))
}

pub fn tick(colour: Hsla) -> impl IntoElement {
    drawn(12.0, colour, &[(1.5, 6.5), (4.5, 9.5), (10.5, 2.5)])
}

/// Points down, or to the right for something folded.
pub fn arrow(colour: Hsla, folded: bool) -> impl IntoElement {
    let points = if folded {
        [(4.5, 3.0), (7.5, 6.0), (4.5, 9.0)]
    } else {
        [(3.0, 4.5), (6.0, 7.5), (9.0, 4.5)]
    };
    drawn(12.0, colour, &points)
}

/// A line through these points, in a square this large.
pub fn drawn(size: f32, colour: Hsla, points: &[(f32, f32)]) -> impl IntoElement + use<> {
    let points = points.to_vec();
    canvas(
        |_, _, _| {},
        move |bounds, _, window, _| {
            let mut line = PathBuilder::stroke(px(1.5));
            for (index, (x, y)) in points.iter().enumerate() {
                let to = bounds.origin + point(px(*x), px(*y));
                if index == 0 {
                    line.move_to(to)
                } else {
                    line.line_to(to)
                }
            }
            if let Ok(line) = line.build() {
                window.paint_path(line, colour);
            }
        },
    )
    .flex_none()
    .size(px(size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arrows_stop_at_both_ends() {
        assert_eq!(stepped(0, -1, 3), 0);
        assert_eq!(stepped(1, 1, 3), 2);
        assert_eq!(stepped(2, 1, 3), 2);
        assert_eq!(stepped(0, 1, 0), 0);
    }
}
