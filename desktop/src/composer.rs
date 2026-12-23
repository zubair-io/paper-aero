//! The message box: words you type, paste or attach, sent with Enter and kept as a draft on the home.
use crate::editing::Editing;
use crate::home::{Client, DraftSave, FileInfo, MAIN, Said};
use crate::theme::Theme;
use gpui::{
    App, Bounds, ClipboardItem, Context, CursorStyle, Element, ElementId, ElementInputHandler,
    Entity, EntityInputHandler, FocusHandle, Focusable, GlobalElementId, KeyBinding, LayoutId,
    MouseButton, MouseDownEvent, MouseMoveEvent, PathPromptOptions, Pixels, Point, Role,
    SharedString, Style, Task, TextAlign, TextRun, UTF16Selection, Window, WrappedLine, actions,
    div, fill, point, prelude::*, px, relative, size,
};
use std::ops::Range;
use std::time::Duration;

actions!(
    composer,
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
        Send,
        Newline,
        Attach,
    ]
);

const CONTEXT: &str = "Composer";
const SIZE: f32 = 17.0;
const LINE: f32 = 26.0;
/// Pastes longer than this become a document, as in the web app.
const DOCUMENT_CHARACTERS: usize = 2_000;
const DOCUMENT_LINES: usize = 25;
const SAVE_AFTER: Duration = Duration::from_millis(800);

pub fn bind_keys(cx: &mut App) {
    let context = Some(CONTEXT);
    let mac = cfg!(target_os = "macos");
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
        KeyBinding::new("enter", Send, context),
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
            KeyBinding::new("ctrl-o", Attach, context),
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
            KeyBinding::new("cmd-o", Attach, context),
        ]);
    }
    cx.bind_keys(keys);
}

/// A file on its way to the home, or there.
#[derive(Clone, Debug)]
struct Attached {
    id: String,
    name: String,
    arrived: bool,
}

pub struct Composer {
    theme: Theme,
    focus: FocusHandle,
    editing: Editing,
    files: Vec<Attached>,
    place: String,
    placeholder: SharedString,
    problem: Option<String>,
    client: Client,
    /// Names this window to the home, so its own draft updates come back as already known.
    window_id: String,
    rev: i64,
    saving: Option<Task<()>>,
    selecting: bool,
    layout: Option<Layout>,
}

/// The box's words as last drawn, for the mouse, the arrow keys and input methods.
struct Layout {
    lines: Vec<(usize, WrappedLine)>,
    bounds: Bounds<Pixels>,
}

impl Layout {
    fn position(&self, offset: usize) -> Point<Pixels> {
        let line_height = px(LINE);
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

    fn offset(&self, position: Point<Pixels>) -> usize {
        let line_height = px(LINE);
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

impl Composer {
    pub fn new(client: Client, window_id: String, cx: &mut Context<Self>) -> Self {
        Self {
            theme: Theme::dark(),
            focus: cx.focus_handle(),
            editing: Editing::default(),
            files: Vec::new(),
            place: MAIN.into(),
            placeholder: "Message Paper Aero".into(),
            problem: None,
            client,
            window_id,
            rev: 0,
            saving: None,
            selecting: false,
            layout: None,
        }
    }

    /// The home's draft, when it opens or when another device changes it.
    pub fn take_draft(
        &mut self,
        text: &str,
        files: &[FileInfo],
        rev: i64,
        from: &str,
        cx: &mut Context<Self>,
    ) {
        if from == self.window_id || rev < self.rev {
            return;
        }
        self.rev = rev;
        self.editing.set_text(text);
        self.files = files
            .iter()
            .map(|file| Attached {
                id: file.id.clone(),
                name: file.name.clone(),
                arrived: true,
            })
            .collect();
        cx.notify();
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.problem = None;
        cx.notify();
        let draft = DraftSave {
            text: self.editing.text.clone(),
            files: self
                .files
                .iter()
                .filter(|f| f.arrived)
                .map(|f| f.id.clone())
                .collect(),
            place: self.place.clone(),
            from: self.window_id.clone(),
        };
        let client = self.client.clone();
        self.saving = Some(cx.spawn(async move |composer, cx| {
            cx.background_executor().timer(SAVE_AFTER).await;
            let saved = cx
                .background_executor()
                .spawn(async move { client.save_draft(&draft) })
                .await;
            if saved.is_err() {
                let _ = composer.update(cx, |composer, cx| {
                    composer.problem = Some("The draft is only on this computer for now.".into());
                    cx.notify();
                });
            }
        }));
    }

    fn send(&mut self, _: &Send, window: &mut Window, cx: &mut Context<Self>) {
        if self.editing.marked.is_some() {
            return;
        }
        if self.files.iter().any(|f| !f.arrived) {
            self.problem = Some("Wait for the files to finish adding.".into());
            cx.notify();
            return;
        }
        let text = self.editing.text.trim().to_string();
        if text.is_empty() && self.files.is_empty() {
            return;
        }
        let files = std::mem::take(&mut self.files);
        let said = Said {
            id: uuid::Uuid::new_v4().to_string(),
            place: self.place.clone(),
            text: text.clone(),
            files: files.iter().map(|f| f.id.clone()).collect(),
            tz: iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into()),
        };
        self.editing.clear();
        self.saving = None;
        self.problem = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn_in(window, async move |composer, cx| {
            let sent = cx
                .background_executor()
                .spawn(async move { client.say(&said) })
                .await;
            if let Err(problem) = sent {
                let _ = composer.update(cx, |composer, cx| {
                    composer.editing.set_text(&text);
                    composer.files = files;
                    composer.problem = Some(problem);
                    cx.notify();
                });
            } else {
                let _ = composer.update(cx, |composer, cx| composer.changed(cx));
            }
        })
        .detach();
    }

    /// Says `words` to a worker straight away, as a short reply does.
    pub fn reply(&mut self, worker: &str, words: &str, cx: &mut Context<Self>) {
        let said = Said {
            id: uuid::Uuid::new_v4().to_string(),
            place: worker.to_string(),
            text: words.to_string(),
            files: Vec::new(),
            tz: iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into()),
        };
        let client = self.client.clone();
        cx.spawn(async move |composer, cx| {
            let sent = cx
                .background_executor()
                .spawn(async move { client.say(&said) })
                .await;
            if let Err(problem) = sent {
                let _ = composer.update(cx, |composer, cx| {
                    composer.problem = Some(problem);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn edit(&mut self, cx: &mut Context<Self>, change: impl FnOnce(&mut Editing)) {
        let before = self.editing.text.clone();
        change(&mut self.editing);
        if self.editing.text != before {
            self.changed(cx);
        } else {
            cx.notify();
        }
    }

    fn insert(&mut self, text: &str, cx: &mut Context<Self>) {
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        if text.chars().count() > DOCUMENT_CHARACTERS || text.lines().count() > DOCUMENT_LINES {
            self.attach_text(text, cx);
            return;
        }
        self.edit(cx, |editing| editing.replace_selected(&text));
    }

    fn attach_text(&mut self, text: String, cx: &mut Context<Self>) {
        let name = document_name(&text);
        self.add_file(name, "text/markdown".into(), text.into_bytes(), cx);
    }

    fn add_file(&mut self, name: String, mime: String, bytes: Vec<u8>, cx: &mut Context<Self>) {
        let id = uuid::Uuid::new_v4().to_string();
        self.files.push(Attached {
            id: id.clone(),
            name: name.clone(),
            arrived: false,
        });
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |composer, cx| {
            let upload_id = id.clone();
            let added = cx
                .background_executor()
                .spawn(async move { client.upload(&upload_id, &name, &mime, &bytes) })
                .await;
            let _ = composer.update(cx, |composer, cx| {
                match added {
                    Ok(info) => {
                        if let Some(file) = composer.files.iter_mut().find(|f| f.id == id) {
                            file.name = info.name;
                            file.arrived = true;
                        }
                    }
                    Err(problem) => {
                        composer.files.retain(|f| f.id != id);
                        composer.problem = Some(problem);
                    }
                }
                composer.changed(cx);
            });
        })
        .detach();
    }

    fn attach(&mut self, _: &Attach, window: &mut Window, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Add".into()),
        });
        cx.spawn_in(window, async move |composer, cx| {
            let Ok(Ok(Some(paths))) = picked.await else {
                return;
            };
            for path in paths {
                let name = path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "Untitled".into());
                let read = std::fs::read(&path);
                let _ = composer.update(cx, |composer, cx| match read {
                    Ok(bytes) => composer.add_file(name.clone(), mime_for(&name).into(), bytes, cx),
                    Err(error) => {
                        composer.problem = Some(format!("{name} couldn't be read: {error}"));
                        cx.notify();
                    }
                });
            }
        })
        .detach();
    }

    fn remove(&mut self, id: &str, cx: &mut Context<Self>) {
        self.files.retain(|f| f.id != id);
        self.changed(cx);
    }

    fn vertical(&mut self, lines: f32, select: bool, cx: &mut Context<Self>) {
        let Some(layout) = &self.layout else { return };
        let here = layout.position(self.editing.caret());
        let target = point(here.x, here.y + px(LINE * lines + LINE / 2.0));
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

    fn render_files(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .flex()
            .flex_wrap()
            .gap(px(8.0))
            .children(self.files.iter().map(|file| {
                let id = file.id.clone();
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .px(px(10.0))
                    .py(px(6.0))
                    .rounded(px(8.0))
                    .bg(theme.raised)
                    .text_size(px(13.0))
                    .text_color(if file.arrived { theme.ink } else { theme.ink_3 })
                    .child(SharedString::from(file.name.clone()))
                    .child(
                        div()
                            .id(SharedString::from(format!("remove-{id}")))
                            .role(Role::Button)
                            .aria_label(SharedString::from(format!("Remove {}", file.name)))
                            .cursor_pointer()
                            .text_color(theme.ink_3)
                            .hover(|remove| remove.text_color(theme.ink))
                            .child("×")
                            .on_click(
                                cx.listener(move |composer, _, _, cx| composer.remove(&id, cx)),
                            ),
                    )
            }))
    }
}

impl Render for Composer {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &self.theme;
        let ready = !self.editing.text.trim().is_empty() || !self.files.is_empty();
        div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                div()
                    .id("composer")
                    .role(Role::TextInput)
                    .aria_label(self.placeholder.clone())
                    .key_context(CONTEXT)
                    .track_focus(&self.focus)
                    .cursor(CursorStyle::IBeam)
                    .on_action(
                        cx.listener(|c, _: &Backspace, _, cx| c.edit(cx, Editing::backspace)),
                    )
                    .on_action(cx.listener(|c, _: &Delete, _, cx| c.edit(cx, Editing::delete)))
                    .on_action(cx.listener(|c, _: &DeleteWordBack, _, cx| {
                        c.edit(cx, Editing::delete_word_back)
                    }))
                    .on_action(cx.listener(|c, _: &Left, _, cx| c.edit(cx, |e| e.left(false))))
                    .on_action(cx.listener(|c, _: &Right, _, cx| c.edit(cx, |e| e.right(false))))
                    .on_action(cx.listener(|c, _: &SelectLeft, _, cx| c.edit(cx, |e| e.left(true))))
                    .on_action(
                        cx.listener(|c, _: &SelectRight, _, cx| c.edit(cx, |e| e.right(true))),
                    )
                    .on_action(
                        cx.listener(|c, _: &WordLeft, _, cx| c.edit(cx, |e| e.word_left(false))),
                    )
                    .on_action(
                        cx.listener(|c, _: &WordRight, _, cx| c.edit(cx, |e| e.word_right(false))),
                    )
                    .on_action(
                        cx.listener(|c, _: &SelectWordLeft, _, cx| {
                            c.edit(cx, |e| e.word_left(true))
                        }),
                    )
                    .on_action(cx.listener(|c, _: &SelectWordRight, _, cx| {
                        c.edit(cx, |e| e.word_right(true))
                    }))
                    .on_action(cx.listener(|c, _: &Up, _, cx| c.vertical(-1.0, false, cx)))
                    .on_action(cx.listener(|c, _: &Down, _, cx| c.vertical(1.0, false, cx)))
                    .on_action(cx.listener(|c, _: &SelectUp, _, cx| c.vertical(-1.0, true, cx)))
                    .on_action(cx.listener(|c, _: &SelectDown, _, cx| c.vertical(1.0, true, cx)))
                    .on_action(
                        cx.listener(|c, _: &LineStart, _, cx| c.edit(cx, |e| e.line_start(false))),
                    )
                    .on_action(
                        cx.listener(|c, _: &LineEnd, _, cx| c.edit(cx, |e| e.line_end(false))),
                    )
                    .on_action(cx.listener(|c, _: &SelectLineStart, _, cx| {
                        c.edit(cx, |e| e.line_start(true))
                    }))
                    .on_action(
                        cx.listener(|c, _: &SelectLineEnd, _, cx| c.edit(cx, |e| e.line_end(true))),
                    )
                    .on_action(
                        cx.listener(|c, _: &SelectAll, _, cx| c.edit(cx, Editing::select_all)),
                    )
                    .on_action(cx.listener(|c, _: &Undo, _, cx| c.edit(cx, Editing::undo)))
                    .on_action(cx.listener(|c, _: &Redo, _, cx| c.edit(cx, Editing::redo)))
                    .on_action(
                        cx.listener(|c, _: &Newline, _, cx| {
                            c.edit(cx, |e| e.replace_selected("\n"))
                        }),
                    )
                    .on_action(cx.listener(|c, _: &Copy, _, cx| {
                        if !c.editing.selected.is_empty() {
                            cx.write_to_clipboard(ClipboardItem::new_string(
                                c.editing.selected_text().to_string(),
                            ));
                        }
                    }))
                    .on_action(cx.listener(|c, _: &Cut, _, cx| {
                        if !c.editing.selected.is_empty() {
                            cx.write_to_clipboard(ClipboardItem::new_string(
                                c.editing.selected_text().to_string(),
                            ));
                            c.edit(cx, |e| e.replace_selected(""));
                        }
                    }))
                    .on_action(cx.listener(|c, _: &Paste, _, cx| {
                        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                            c.insert(&text, cx);
                        }
                    }))
                    .on_action(cx.listener(Self::send))
                    .on_action(cx.listener(Self::attach))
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
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .bg(theme.yours)
                    .rounded(px(16.0))
                    .px(px(18.0))
                    .py(px(14.0))
                    .when(!self.files.is_empty(), |field| {
                        field.child(self.render_files(theme, cx))
                    })
                    .child(
                        div()
                            .flex()
                            .items_end()
                            .gap(px(12.0))
                            .child(
                                div()
                                    .flex_1()
                                    .max_h(px(LINE * 12.0))
                                    .overflow_hidden()
                                    .text_size(px(SIZE))
                                    .line_height(px(LINE))
                                    .child(ComposerText {
                                        composer: cx.entity(),
                                        ink: theme.ink,
                                        hint: theme.ink_3,
                                        caret: theme.accent,
                                        selection: theme.accent_fill.opacity(0.35),
                                    }),
                            )
                            .child(
                                div()
                                    .id("attach")
                                    .role(Role::Button)
                                    .aria_label("Add a file")
                                    .cursor_pointer()
                                    .text_size(px(20.0))
                                    .line_height(px(LINE))
                                    .text_color(theme.ink_3)
                                    .hover(|add| add.text_color(theme.ink))
                                    .child("+")
                                    .on_click(cx.listener(|c, _, window, cx| {
                                        c.attach(&Attach, window, cx)
                                    })),
                            )
                            .when(ready, |row| {
                                row.child(
                                    div()
                                        .id("send")
                                        .role(Role::Button)
                                        .aria_label("Send")
                                        .cursor_pointer()
                                        .size(px(32.0))
                                        .rounded_full()
                                        .bg(theme.accent_fill)
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .text_color(theme.ink)
                                        .child("↑")
                                        .on_click(cx.listener(|c, _, window, cx| {
                                            c.send(&Send, window, cx)
                                        })),
                                )
                            }),
                    ),
            )
            .when_some(self.problem.clone(), |column, problem| {
                column.child(
                    div()
                        .id("composer-problem")
                        .role(Role::Status)
                        .px(px(18.0))
                        .text_size(px(13.0))
                        .text_color(theme.active)
                        .child(problem),
                )
            })
    }
}

impl Focusable for Composer {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl EntityInputHandler for Composer {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.editing.range_from_utf16(&range);
        adjusted.replace(self.editing.range_to_utf16(&range));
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
            point(end.x.max(start.x + px(1.0)), end.y + px(LINE)),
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
struct ComposerText {
    composer: Entity<Composer>,
    ink: gpui::Hsla,
    hint: gpui::Hsla,
    caret: gpui::Hsla,
    selection: gpui::Hsla,
}

struct Drawn {
    lines: Vec<(usize, WrappedLine)>,
}

impl ComposerText {
    fn shape(&self, width: Pixels, window: &mut Window, cx: &App) -> Vec<(usize, WrappedLine)> {
        let composer = self.composer.read(cx);
        let empty = composer.editing.text.is_empty();
        let text: SharedString = if empty {
            composer.placeholder.clone()
        } else {
            composer.editing.text.clone().into()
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
        let runs = match (&composer.editing.marked, empty) {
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
            .shape_text(text.clone(), px(SIZE), &runs, Some(width), None)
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

impl Element for ComposerText {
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
        _: &mut App,
    ) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        let measure = ComposerText {
            composer: self.composer.clone(),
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
                .map(|(_, line)| line.size(px(LINE)).height)
                .fold(px(0.0), |sum, height| sum + height)
                .max(px(LINE));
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
        let composer = self.composer.read(cx);
        let focus = composer.focus.clone();
        let selected = composer.editing.selected.clone();
        let caret = composer.editing.caret();
        let empty = composer.editing.text.is_empty();
        window.handle_input(
            &focus,
            ElementInputHandler::new(bounds, self.composer.clone()),
            cx,
        );
        let layout = Layout {
            lines: std::mem::take(&mut drawn.lines),
            bounds,
        };
        if !selected.is_empty() && !empty {
            let start = layout.position(selected.start);
            let end = layout.position(selected.end);
            let row = px(LINE);
            let mut top = start.y;
            while top <= end.y {
                let left = if top == start.y {
                    start.x
                } else {
                    bounds.left()
                };
                let right = if top == end.y { end.x } else { bounds.right() };
                window.paint_quad(fill(
                    Bounds::from_corners(point(left, top), point(right, top + row)),
                    self.selection,
                ));
                top += row;
            }
        }
        let mut top = bounds.top();
        for (_, line) in &layout.lines {
            let _ = line.paint(
                point(bounds.left(), top),
                px(LINE),
                TextAlign::Left,
                Some(bounds),
                window,
                cx,
            );
            top += line.size(px(LINE)).height;
        }
        if focus.is_focused(window) {
            let at = if empty {
                bounds.origin
            } else {
                layout.position(caret)
            };
            window.paint_quad(fill(
                Bounds::new(point(at.x, at.y + px(3.0)), size(px(2.0), px(LINE - 6.0))),
                self.caret,
            ));
        }
        self.composer
            .update(cx, |composer, _| composer.layout = Some(layout));
    }
}

/// A pasted document's name: its first heading, else its first line. Same as the web app.
fn document_name(text: &str) -> String {
    let heading = text.lines().find_map(|line| {
        let hashes = line.chars().take_while(|c| *c == '#').count();
        (1..=3)
            .contains(&hashes)
            .then(|| line[hashes..].strip_prefix(char::is_whitespace))
            .flatten()
            .map(str::trim)
    });
    let first = text.lines().find(|line| !line.trim().is_empty());
    let name: String = heading
        .or(first)
        .unwrap_or("")
        .chars()
        .filter(|c| !"#*_`[]\\/:".contains(*c))
        .collect::<String>()
        .trim()
        .to_string();
    let name = if name.chars().count() > 60 {
        format!("{}…", name.chars().take(57).collect::<String>().trim_end())
    } else if name.is_empty() {
        "Pasted text".into()
    } else {
        name
    };
    format!("{name}.md")
}

fn mime_for(name: &str) -> &'static str {
    let extension = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match extension.as_str() {
        "md" | "markdown" => "text/markdown",
        "txt" => "text/plain",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "heic" => "image/heic",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "html" | "htm" => "text/html",
        "csv" => "text/csv",
        "json" => "application/json",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_pasted_documents_like_the_web_app() {
        assert_eq!(
            document_name("# Native RAW viewer\n\nBuild it."),
            "Native RAW viewer.md"
        );
        assert_eq!(document_name("\n\nfirst: line\nmore"), "first line.md");
        assert_eq!(document_name(&"word ".repeat(30)).chars().count(), 61);
        assert_eq!(document_name("   "), "Pasted text.md");
    }
}
