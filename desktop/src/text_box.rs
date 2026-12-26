//! Words you can edit: one line or many, with the keys each system expects, the mouse, the clipboard
//! and input methods. The message box, search and the pages' fields are all made of this.
use crate::editing::Editing;
use crate::theme::Theme;
use gpui::{
    App, Autocapitalize, Bounds, ClipboardItem, Context, CursorStyle, Element, ElementId,
    ElementInputHandler, Entity, EntityInputHandler, EventEmitter, FocusHandle, Focusable,
    GlobalElementId, KeyBinding, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent, Pixels,
    Point, Role, SharedString, Style, TextAlign, TextInputConfiguration, TextRun, UTF16Selection,
    Window, WrappedLine, actions, div, fill, point, prelude::*, px, relative, size,
};
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;

actions!(
    text_box,
    [
        Backspace,
        Delete,
        DeleteWordBack,
        Left,
        Right,
        SelectLeft,
        SelectRight,
        WordLeft,
        WordRight,
        SelectWordLeft,
        SelectWordRight,
        Up,
        Down,
        SelectUp,
        SelectDown,
        LineStart,
        LineEnd,
        SelectLineStart,
        SelectLineEnd,
        SelectAll,
        Copy,
        Cut,
        Paste,
        Undo,
        Redo,
        Submit,
        Newline,
    ]
);

pub const CONTEXT: &str = "TextBox";
pub const SIZE: f32 = 17.0;
pub const LINE: f32 = 26.0;
/// What a hidden box shows for each character.
const DOT: &str = "•";
/// An iPhone draws its own caret and selection over the words, with handles.
const SYSTEM_DRAWS_SELECTION: bool = cfg!(target_os = "ios");

pub fn bind_keys(cx: &mut App) {
    let context = Some(CONTEXT);
    let mac = cfg!(target_vendor = "apple");
    let word = |on_mac: &'static str, elsewhere: &'static str| if mac { on_mac } else { elsewhere };
    let mut keys = vec![
        KeyBinding::new("backspace", Backspace, context),
        KeyBinding::new("delete", Delete, context),
        KeyBinding::new(
            word("alt-backspace", "ctrl-backspace"),
            DeleteWordBack,
            context,
        ),
        KeyBinding::new("left", Left, context),
        KeyBinding::new("right", Right, context),
        KeyBinding::new("shift-left", SelectLeft, context),
        KeyBinding::new("shift-right", SelectRight, context),
        KeyBinding::new(word("alt-left", "ctrl-left"), WordLeft, context),
        KeyBinding::new(word("alt-right", "ctrl-right"), WordRight, context),
        KeyBinding::new(
            word("alt-shift-left", "ctrl-shift-left"),
            SelectWordLeft,
            context,
        ),
        KeyBinding::new(
            word("alt-shift-right", "ctrl-shift-right"),
            SelectWordRight,
            context,
        ),
        KeyBinding::new("up", Up, context),
        KeyBinding::new("down", Down, context),
        KeyBinding::new("shift-up", SelectUp, context),
        KeyBinding::new("shift-down", SelectDown, context),
        KeyBinding::new("home", LineStart, context),
        KeyBinding::new("end", LineEnd, context),
        KeyBinding::new("shift-home", SelectLineStart, context),
        KeyBinding::new("shift-end", SelectLineEnd, context),
        KeyBinding::new("enter", Submit, context),
        KeyBinding::new("shift-enter", Newline, context),
    ];
    if !mac {
        keys.extend([
            KeyBinding::new("ctrl-a", SelectAll, context),
            KeyBinding::new("ctrl-c", Copy, context),
            KeyBinding::new("ctrl-x", Cut, context),
            KeyBinding::new("ctrl-v", Paste, context),
            KeyBinding::new("ctrl-z", Undo, context),
            KeyBinding::new("ctrl-shift-z", Redo, context),
        ]);
    } else {
        keys.extend([
            KeyBinding::new("cmd-left", LineStart, context),
            KeyBinding::new("cmd-right", LineEnd, context),
            KeyBinding::new("cmd-shift-left", SelectLineStart, context),
            KeyBinding::new("cmd-shift-right", SelectLineEnd, context),
            KeyBinding::new("cmd-a", SelectAll, context),
            KeyBinding::new("cmd-c", Copy, context),
            KeyBinding::new("cmd-x", Cut, context),
            KeyBinding::new("cmd-v", Paste, context),
            KeyBinding::new("cmd-z", Undo, context),
            KeyBinding::new("cmd-shift-z", Redo, context),
        ]);
    }
    cx.bind_keys(keys);
}

/// What happened in the box, for whoever holds it.
#[derive(Clone, Debug, PartialEq)]
pub enum TextBoxEvent {
    /// The words are different now.
    Changed,
    /// Enter, outside an input method.
    Submitted,
    /// A paste, before it goes in. Only sent when the box was made with `holding_pastes`; the
    /// holder decides, and calls `insert` for one that belongs in the box.
    Pasted(String),
}

pub struct TextBox {
    theme: Theme,
    focus: FocusHandle,
    editing: Editing,
    placeholder: SharedString,
    many_lines: bool,
    holds_pastes: bool,
    size: f32,
    line: f32,
    name: Option<SharedString>,
    hidden: bool,
    selecting: bool,
    layout: Option<Layout>,
}

impl EventEmitter<TextBoxEvent> for TextBox {}

/// The box's words as last drawn, for the mouse, the arrow keys and input methods.
struct Layout {
    lines: Vec<(usize, WrappedLine)>,
    bounds: Bounds<Pixels>,
    line_height: Pixels,
    dots: Option<Dots>,
}

/// Where each character of a hidden text starts, and last where the text ends. The dots on screen
/// have other byte offsets than the text they stand for.
struct Dots(Vec<usize>);

impl Dots {
    fn standing_for(text: &str) -> Self {
        let starts = text.grapheme_indices(true).map(|(at, _)| at);
        Self(starts.chain([text.len()]).collect())
    }

    fn shown(&self) -> String {
        DOT.repeat(self.0.len() - 1)
    }

    fn on_screen(&self, offset: usize) -> usize {
        self.0.partition_point(|start| *start < offset) * DOT.len()
    }

    fn in_text(&self, on_screen: usize) -> usize {
        self.0[(on_screen / DOT.len()).min(self.0.len() - 1)]
    }
}

impl Layout {
    fn position(&self, offset: usize) -> Point<Pixels> {
        let line_height = self.line_height;
        let offset = self
            .dots
            .as_ref()
            .map_or(offset, |dots| dots.on_screen(offset));
        let mut top = px(0.0);
        for (start, line) in &self.lines {
            let end = start + line.len();
            if offset <= end {
                let at = line
                    .position_for_index(offset - start, line_height)
                    .unwrap_or_default();
                return self.bounds.origin + point(at.x, top + at.y);
            }
            top += line.size(line_height).height;
        }
        self.bounds.origin
    }

    /// Where a range of the words lies, a rectangle for each line on screen.
    fn rows(&self, range: Range<usize>) -> Vec<Bounds<Pixels>> {
        let (start, end) = (self.position(range.start), self.position(range.end));
        let mut rows = Vec::new();
        let mut top = start.y;
        while top <= end.y {
            let left = if top == start.y {
                start.x
            } else {
                self.bounds.left()
            };
            let right = if top == end.y {
                end.x
            } else {
                self.bounds.right()
            };
            rows.push(Bounds::from_corners(
                point(left, top),
                point(right, top + self.line_height),
            ));
            top += self.line_height;
        }
        rows
    }

    fn offset(&self, position: Point<Pixels>) -> usize {
        let on_screen = self.offset_on_screen(position);
        self.dots
            .as_ref()
            .map_or(on_screen, |dots| dots.in_text(on_screen))
    }

    fn offset_on_screen(&self, position: Point<Pixels>) -> usize {
        let line_height = self.line_height;
        let local = position - self.bounds.origin;
        let mut top = px(0.0);
        for (index, (start, line)) in self.lines.iter().enumerate() {
            let height = line.size(line_height).height;
            if local.y < top + height || index + 1 == self.lines.len() {
                let inside = point(local.x, (local.y - top).max(px(0.0)).min(height - px(1.0)));
                let found = line
                    .closest_index_for_position(inside, line_height)
                    .unwrap_or_else(|nearest| nearest);
                return start + found;
            }
            top += height;
        }
        0
    }
}

impl TextBox {
    /// A box for one line. `placeholder` is also its name for screen readers.
    pub fn new(placeholder: impl Into<SharedString>, cx: &mut Context<Self>) -> Self {
        Self {
            theme: Theme::dark(),
            focus: cx.focus_handle().tab_stop(true),
            editing: Editing::default(),
            placeholder: placeholder.into(),
            many_lines: false,
            holds_pastes: false,
            size: SIZE,
            line: LINE,
            name: None,
            hidden: false,
            selecting: false,
            layout: None,
        }
    }

    /// Shift-Enter starts a new line.
    pub fn many_lines(mut self) -> Self {
        self.many_lines = true;
        self
    }

    /// Starts with these words, and the caret after them.
    pub fn with_text(mut self, text: &str) -> Self {
        self.editing = Editing::with_text(text);
        self
    }

    pub fn holding_pastes(mut self) -> Self {
        self.holds_pastes = true;
        self
    }

    /// Words of another size, on lines of another height.
    pub fn sized(mut self, size: f32, line: f32) -> Self {
        (self.size, self.line) = (size, line);
        self
    }

    /// Its name for screen readers, when the placeholder is only an example.
    pub fn named(mut self, name: impl Into<SharedString>) -> Self {
        self.name = Some(name.into());
        self
    }

    /// For keys and passwords: shows dots, and never gives its words to the clipboard, screen
    /// readers or input methods.
    pub fn hidden(mut self) -> Self {
        self.hidden = true;
        self
    }

    /// Hands over the words and forgets them, with everything undo remembered.
    pub fn take(&mut self, cx: &mut Context<Self>) -> String {
        let text = std::mem::take(&mut self.editing.text);
        self.clear(cx);
        text
    }

    pub fn text(&self) -> &str {
        &self.editing.text
    }

    /// Puts other words in the box without saying they changed.
    pub fn set_text(&mut self, text: &str, cx: &mut Context<Self>) {
        self.editing.set_text(text);
        cx.notify();
    }

    pub fn clear(&mut self, cx: &mut Context<Self>) {
        self.editing.clear();
        cx.notify();
    }

    pub fn insert(&mut self, text: &str, cx: &mut Context<Self>) {
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        let text = if self.many_lines {
            text
        } else {
            text.replace('\n', " ")
        };
        self.edit(cx, |editing| editing.replace_selected(&text));
    }

    fn take_paste(&mut self, item: ClipboardItem, cx: &mut Context<Self>) {
        let Some(text) = item.text() else { return };
        if self.holds_pastes {
            cx.emit(TextBoxEvent::Pasted(text));
        } else {
            self.insert(&text, cx);
        }
    }

    fn submit(&mut self, _: &Submit, _: &mut Window, cx: &mut Context<Self>) {
        if self.editing.marked.is_none() {
            cx.emit(TextBoxEvent::Submitted);
        }
    }

    fn edit(&mut self, cx: &mut Context<Self>, change: impl FnOnce(&mut Editing)) {
        let before = self.editing.text.clone();
        change(&mut self.editing);
        if self.editing.text != before {
            cx.emit(TextBoxEvent::Changed);
        }
        cx.notify();
    }

    /// A step by word. Hidden words step all the way, because stopping would tell where they end.
    fn edit_word(
        &mut self,
        cx: &mut Context<Self>,
        word: impl FnOnce(&mut Editing),
        all: impl FnOnce(&mut Editing),
    ) {
        if self.hidden {
            self.edit(cx, all)
        } else {
            self.edit(cx, word)
        }
    }

    fn copy(&self, cx: &mut Context<Self>) -> bool {
        let copies = !self.hidden && !self.editing.selected.is_empty();
        if copies {
            cx.write_to_clipboard(ClipboardItem::new_string(
                self.editing.selected_text().to_string(),
            ));
        }
        copies
    }

    fn vertical(&mut self, lines: f32, select: bool, cx: &mut Context<Self>) {
        let Some(layout) = &self.layout else { return };
        let here = layout.position(self.editing.caret());
        let target = point(here.x, here.y + px(self.line * lines + self.line / 2.0));
        let to = if target.y < layout.bounds.top() {
            0
        } else if target.y > layout.bounds.bottom() {
            self.editing.text.len()
        } else {
            layout.offset(target)
        };
        self.editing.move_to(to, select);
        cx.notify();
    }

    fn on_mouse_down(
        &mut self,
        event: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        window.focus(&self.focus, cx);
        let Some(layout) = &self.layout else { return };
        let offset = layout.offset(event.position);
        self.selecting = true;
        self.editing.move_to(offset, event.modifiers.shift);
        cx.notify();
    }

    fn on_mouse_move(&mut self, event: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        if !self.selecting {
            return;
        }
        if let Some(layout) = &self.layout {
            let offset = layout.offset(event.position);
            self.editing.move_to(offset, true);
            cx.notify();
        }
    }
}

impl Render for TextBox {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &self.theme;
        div()
            .id("text-box")
            .role(match (self.hidden, self.many_lines) {
                (true, _) => Role::PasswordInput,
                (false, true) => Role::MultilineTextInput,
                (false, false) => Role::TextInput,
            })
            .aria_label(self.name.clone().unwrap_or(self.placeholder.clone()))
            .when(!self.hidden, |text_box| {
                text_box.aria_value(self.editing.text.clone())
            })
            .key_context(CONTEXT)
            .track_focus(&self.focus)
            .cursor(CursorStyle::IBeam)
            .on_action(cx.listener(|c, _: &Backspace, _, cx| c.edit(cx, Editing::backspace)))
            .on_action(cx.listener(|c, _: &Delete, _, cx| c.edit(cx, Editing::delete)))
            .on_action(cx.listener(|c, _: &DeleteWordBack, _, cx| {
                c.edit_word(cx, Editing::delete_word_back, |e| {
                    if e.selected.is_empty() {
                        e.line_start(true);
                    }
                    e.replace_selected("");
                })
            }))
            .on_action(cx.listener(|c, _: &Left, _, cx| c.edit(cx, |e| e.left(false))))
            .on_action(cx.listener(|c, _: &Right, _, cx| c.edit(cx, |e| e.right(false))))
            .on_action(cx.listener(|c, _: &SelectLeft, _, cx| c.edit(cx, |e| e.left(true))))
            .on_action(cx.listener(|c, _: &SelectRight, _, cx| c.edit(cx, |e| e.right(true))))
            .on_action(cx.listener(|c, _: &WordLeft, _, cx| {
                c.edit_word(cx, |e| e.word_left(false), |e| e.line_start(false))
            }))
            .on_action(cx.listener(|c, _: &WordRight, _, cx| {
                c.edit_word(cx, |e| e.word_right(false), |e| e.line_end(false))
            }))
            .on_action(cx.listener(|c, _: &SelectWordLeft, _, cx| {
                c.edit_word(cx, |e| e.word_left(true), |e| e.line_start(true))
            }))
            .on_action(cx.listener(|c, _: &SelectWordRight, _, cx| {
                c.edit_word(cx, |e| e.word_right(true), |e| e.line_end(true))
            }))
            .on_action(cx.listener(|c, _: &Up, _, cx| c.vertical(-1.0, false, cx)))
            .on_action(cx.listener(|c, _: &Down, _, cx| c.vertical(1.0, false, cx)))
            .on_action(cx.listener(|c, _: &SelectUp, _, cx| c.vertical(-1.0, true, cx)))
            .on_action(cx.listener(|c, _: &SelectDown, _, cx| c.vertical(1.0, true, cx)))
            .on_action(cx.listener(|c, _: &LineStart, _, cx| c.edit(cx, |e| e.line_start(false))))
            .on_action(cx.listener(|c, _: &LineEnd, _, cx| c.edit(cx, |e| e.line_end(false))))
            .on_action(
                cx.listener(|c, _: &SelectLineStart, _, cx| c.edit(cx, |e| e.line_start(true))),
            )
            .on_action(cx.listener(|c, _: &SelectLineEnd, _, cx| c.edit(cx, |e| e.line_end(true))))
            .on_action(cx.listener(|c, _: &SelectAll, _, cx| c.edit(cx, Editing::select_all)))
            .on_action(cx.listener(|c, _: &Undo, _, cx| c.edit(cx, Editing::undo)))
            .on_action(cx.listener(|c, _: &Redo, _, cx| c.edit(cx, Editing::redo)))
            .on_action(cx.listener(|c, _: &Newline, _, cx| {
                if c.many_lines {
                    c.edit(cx, |e| e.replace_selected("\n"))
                }
            }))
            .on_action(cx.listener(|c, _: &Copy, _, cx| {
                c.copy(cx);
            }))
            .on_action(cx.listener(|c, _: &Cut, _, cx| {
                if c.copy(cx) {
                    c.edit(cx, |e| e.replace_selected(""));
                }
            }))
            .on_action(cx.listener(|c, _: &Paste, _, cx| {
                if let Some(item) = cx.read_from_clipboard() {
                    c.take_paste(item, cx);
                }
            }))
            .on_action(cx.listener(Self::submit))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::on_mouse_down))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|c, _, _, _| c.selecting = false),
            )
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(|c, _, _, _| c.selecting = false),
            )
            .on_mouse_move(cx.listener(Self::on_mouse_move))
            .w_full()
            .max_h(px(self.line * 12.0))
            .overflow_hidden()
            .text_size(px(self.size))
            .line_height(px(self.line))
            .child(BoxText {
                text_box: cx.entity(),
                ink: theme.ink,
                hint: theme.ink_3,
                caret: theme.accent,
                selection: theme.accent_fill.opacity(0.35),
            })
    }
}

impl Focusable for TextBox {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl EntityInputHandler for TextBox {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.editing.range_from_utf16(&range);
        let units = self.editing.range_to_utf16(&range);
        adjusted.replace(units.clone());
        if self.hidden {
            return Some(DOT.repeat(units.len()));
        }
        Some(self.editing.text[range].to_string())
    }

    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.editing.range_to_utf16(&self.editing.selected),
            reversed: self.editing.reversed,
        })
    }

    fn set_selected_text_range(
        &mut self,
        range: Range<usize>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.editing.selected = self.editing.range_from_utf16(&range);
        self.editing.reversed = false;
        cx.notify();
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.editing
            .marked
            .as_ref()
            .map(|range| self.editing.range_to_utf16(range))
    }

    fn text_length_utf16(&mut self, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        Some(self.editing.offset_to_utf16(self.editing.text.len()))
    }

    fn text_input_configuration(
        &mut self,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> TextInputConfiguration {
        if !self.many_lines {
            return TextInputConfiguration::default();
        }
        TextInputConfiguration {
            autocorrect: true,
            autocapitalize: Autocapitalize::Sentences,
            suggestions: true,
            ..Default::default()
        }
    }

    fn paste(&mut self, item: ClipboardItem, _: &mut Window, cx: &mut Context<Self>) {
        self.take_paste(item, cx);
    }

    fn selection_bounds_for_range(
        &mut self,
        range: Range<usize>,
        _: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Vec<Bounds<Pixels>> {
        let range = self.editing.range_from_utf16(&range);
        self.layout
            .as_ref()
            .map(|layout| layout.rows(range))
            .unwrap_or_default()
    }

    fn unmark_text(&mut self, _: &mut Window, _: &mut Context<Self>) {
        self.editing.marked = None;
    }

    fn replace_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range
            .map(|range| self.editing.range_from_utf16(&range))
            .or(self.editing.marked.clone())
            .unwrap_or(self.editing.selected.clone());
        self.edit(cx, |editing| editing.replace(range, text));
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        selected: Option<Range<usize>>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range
            .map(|range| self.editing.range_from_utf16(&range))
            .or(self.editing.marked.clone())
            .unwrap_or(self.editing.selected.clone());
        let selected = selected.map(|within| {
            let inserted = Editing::with_text(text);
            inserted.range_from_utf16(&within)
        });
        self.edit(cx, |editing| editing.compose(range, text, selected));
    }

    fn bounds_for_range(
        &mut self,
        range: Range<usize>,
        _: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let layout = self.layout.as_ref()?;
        let range = self.editing.range_from_utf16(&range);
        let start = layout.position(range.start);
        let end = layout.position(range.end);
        Some(Bounds::from_corners(
            start,
            point(end.x.max(start.x + px(1.0)), end.y + layout.line_height),
        ))
    }

    fn character_index_for_point(
        &mut self,
        position: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        let layout = self.layout.as_ref()?;
        Some(self.editing.offset_to_utf16(layout.offset(position)))
    }
}

/// Draws the box's words, caret and selection, wrapped to the box's width.
struct BoxText {
    text_box: Entity<TextBox>,
    ink: gpui::Hsla,
    hint: gpui::Hsla,
    caret: gpui::Hsla,
    selection: gpui::Hsla,
}

struct Drawn {
    lines: Vec<(usize, WrappedLine)>,
}

impl BoxText {
    fn shape(&self, width: Pixels, window: &mut Window, cx: &App) -> Vec<(usize, WrappedLine)> {
        let text_box = self.text_box.read(cx);
        let empty = text_box.editing.text.is_empty();
        let text: SharedString = if empty {
            text_box.placeholder.clone()
        } else if text_box.hidden {
            Dots::standing_for(&text_box.editing.text).shown().into()
        } else {
            text_box.editing.text.clone().into()
        };
        let style = window.text_style();
        let run = TextRun {
            len: text.len(),
            font: style.font(),
            color: if empty { self.hint } else { self.ink },
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        let marked = text_box.editing.marked.as_ref();
        let runs = match (marked.filter(|_| !text_box.hidden), empty) {
            (Some(marked), false) => vec![
                TextRun {
                    len: marked.start,
                    ..run.clone()
                },
                TextRun {
                    len: marked.len(),
                    underline: Some(gpui::UnderlineStyle {
                        color: Some(self.ink),
                        thickness: px(1.0),
                        wavy: false,
                    }),
                    ..run.clone()
                },
                TextRun {
                    len: text.len() - marked.end,
                    ..run
                },
            ],
            _ => vec![run],
        };
        let lines = window
            .text_system()
            .shape_text(text.clone(), px(text_box.size), &runs, Some(width), None)
            .unwrap_or_default();
        let mut start = 0;
        lines
            .into_iter()
            .map(|line| {
                let at = start;
                start += line.len() + 1;
                (if empty { 0 } else { at }, line)
            })
            .collect()
    }
}

impl Element for BoxText {
    type RequestLayoutState = ();
    type PrepaintState = Drawn;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        let line_height = px(self.text_box.read(cx).line);
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        let measure = BoxText {
            text_box: self.text_box.clone(),
            ink: self.ink,
            hint: self.hint,
            caret: self.caret,
            selection: self.selection,
        };
        let layout = window.request_measured_layout(style, move |known, available, window, cx| {
            let width = known.width.unwrap_or(match available.width {
                gpui::AvailableSpace::Definite(width) => width,
                _ => px(600.0),
            });
            let lines = measure.shape(width, window, cx);
            let height = lines
                .iter()
                .map(|(_, line)| line.size(line_height).height)
                .fold(px(0.0), |sum, height| sum + height)
                .max(line_height);
            size(width, height)
        });
        (layout, ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Drawn {
        Drawn {
            lines: self.shape(bounds.size.width, window, cx),
        }
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        drawn: &mut Drawn,
        window: &mut Window,
        cx: &mut App,
    ) {
        let text_box = self.text_box.read(cx);
        let focus = text_box.focus.clone();
        let selected = text_box.editing.selected.clone();
        let caret = text_box.editing.caret();
        let empty = text_box.editing.text.is_empty();
        let line_height = px(text_box.line);
        window.handle_input(
            &focus,
            ElementInputHandler::new(bounds, self.text_box.clone()),
            cx,
        );
        let layout = Layout {
            lines: std::mem::take(&mut drawn.lines),
            bounds,
            line_height,
            dots: text_box
                .hidden
                .then(|| Dots::standing_for(&text_box.editing.text)),
        };
        if !SYSTEM_DRAWS_SELECTION && !selected.is_empty() && !empty {
            for row in layout.rows(selected) {
                window.paint_quad(fill(row, self.selection));
            }
        }
        let mut top = bounds.top();
        for (_, line) in &layout.lines {
            let _ = line.paint(
                point(bounds.left(), top),
                line_height,
                TextAlign::Left,
                Some(bounds),
                window,
                cx,
            );
            top += line.size(line_height).height;
        }
        if !SYSTEM_DRAWS_SELECTION && focus.is_focused(window) {
            let at = if empty {
                bounds.origin
            } else {
                layout.position(caret)
            };
            window.paint_quad(fill(
                Bounds::new(
                    point(at.x, at.y + px(3.0)),
                    size(px(2.0), line_height - px(6.0)),
                ),
                self.caret,
            ));
        }
        self.text_box
            .update(cx, |text_box, _| text_box.layout = Some(layout));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dots_stand_for_characters_of_any_length() {
        let dots = Dots::standing_for("aé👍🏽b");
        assert_eq!(dots.shown(), "••••");
        assert_eq!(dots.on_screen(0), 0);
        assert_eq!(dots.on_screen(3), 2 * DOT.len());
        assert_eq!(dots.in_text(3 * DOT.len()), 11);
        assert_eq!(dots.in_text(400), 12);
    }

    #[test]
    fn an_empty_hidden_box_has_one_place_for_the_caret() {
        let dots = Dots::standing_for("");
        assert_eq!(dots.shown(), "");
        assert_eq!((dots.on_screen(0), dots.in_text(9)), (0, 0));
    }
}
