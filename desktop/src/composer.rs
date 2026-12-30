//! The message box: words you type, paste or attach, sent with Enter and kept as a draft on the home.
use crate::conversation::{Conversation, News};
use crate::exchange::Exchange;
use crate::home::{Client, Draft, DraftSave, FileInfo, Said, time_zone};
use crate::select::drawn;
use crate::text_box::{self, LINE, TextBox, TextBoxEvent};
use crate::theme::Theme;
use gpui::{
    App, Context, Entity, EventEmitter, FocusHandle, Focusable, FontWeight, KeyBinding,
    PathPromptOptions, Role, SharedString, Subscription, Task, Window, actions, div, prelude::*,
    px,
};
use std::time::Duration;

actions!(composer, [Attach]);

/// Pastes longer than this become a document, as in the web app.
const DOCUMENT_CHARACTERS: usize = 2_000;
const DOCUMENT_LINES: usize = 25;
const SAVE_AFTER: Duration = Duration::from_millis(800);

pub fn bind_keys(cx: &mut App) {
    let attach = if cfg!(target_vendor = "apple") {
        "cmd-o"
    } else {
        "ctrl-o"
    };
    cx.bind_keys([KeyBinding::new(attach, Attach, Some(text_box::CONTEXT))]);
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
    text_box: Entity<TextBox>,
    _listening: [Subscription; 3],
    files: Vec<Attached>,
    place: String,
    /// The worker your next words answer, and its title, when they aren't for `place`.
    to: Option<(String, String)>,
    problem: Option<String>,
    client: Client,
    conversation: Entity<Conversation>,
    /// Names this window to the home, so its own draft updates come back as already known.
    window_id: String,
    rev: i64,
    saving: Option<Task<()>>,
    /// The box has words the home doesn't know yet.
    unsaved: bool,
}

/// You said something, so whoever holds the box can show the end of the conversation.
pub struct Sent;

impl EventEmitter<Sent> for Composer {}

/// The box writes to somebody else now.
pub struct Readdressed;

impl EventEmitter<Readdressed> for Composer {}

impl Composer {
    /// A box that writes to `place`, with that place's own draft.
    pub fn new(
        exchange: &Entity<Exchange>,
        place: String,
        label: impl Into<SharedString>,
        cx: &mut Context<Self>,
    ) -> Self {
        let text_box = cx.new(|cx| TextBox::new(label, cx).many_lines().holding_pastes());
        let listening = cx.subscribe(&text_box, |composer, _, event, cx| match event {
            TextBoxEvent::Changed => composer.changed(cx),
            TextBoxEvent::Submitted => composer.send(cx),
            TextBoxEvent::Pasted(text) => composer.pasted(text, cx),
        });
        let (client, conversation, window_id) = {
            let exchange = exchange.read(cx);
            (
                exchange.client.clone(),
                exchange.conversation.clone(),
                exchange.window_id.clone(),
            )
        };
        let drafts = cx.subscribe(&conversation, |composer, _, news, cx| match news {
            News::Draft { place, from } if *place == composer.place => {
                composer.take_draft(from, cx)
            }
            _ => {}
        });
        let closing = cx.on_release(|composer, cx| composer.save_at_the_end(cx));
        let mut composer = Self {
            theme: Theme::dark(),
            text_box,
            _listening: [listening, drafts, closing],
            files: Vec::new(),
            place,
            to: None,
            problem: None,
            client,
            conversation,
            window_id,
            rev: 0,
            saving: None,
            unsaved: false,
        };
        composer.take_draft("", cx);
        composer
    }

    pub fn to(&self) -> Option<&str> {
        self.to.as_ref().map(|(worker, _)| worker.as_str())
    }

    /// Has your next words answer a worker, by its id and title, or go to the conversation again.
    pub fn write_to(&mut self, to: Option<(String, String)>, cx: &mut Context<Self>) {
        if self.to != to {
            self.to = to;
            cx.emit(Readdressed);
            cx.notify();
        }
    }

    /// The home's draft, when it opens or when another device changes it.
    fn take_draft(&mut self, from: &str, cx: &mut Context<Self>) {
        let draft = self.conversation.read(cx).draft(&self.place).cloned();
        let Some(Draft {
            text, files, rev, ..
        }) = draft
        else {
            return;
        };
        if from == self.window_id || self.unsaved || rev < self.rev {
            return;
        }
        self.rev = rev;
        self.text_box
            .update(cx, |field, cx| field.set_text(&text, cx));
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
        self.unsaved = true;
        cx.notify();
        let draft = self.draft_to_save(cx);
        let client = self.client.clone();
        self.saving = Some(cx.spawn(async move |composer, cx| {
            cx.background_executor().timer(SAVE_AFTER).await;
            let saved = cx
                .background_executor()
                .spawn(async move { client.save_draft(&draft) })
                .await;
            let _ = composer.update(cx, |composer, cx| {
                // Typing again replaces this task, so what was saved is still what's in the box.
                composer.unsaved = saved.is_err();
                if composer.unsaved {
                    composer.problem = Some("The draft is only on this computer for now.".into());
                    cx.notify();
                }
            });
        }));
    }

    fn draft_to_save(&self, cx: &App) -> DraftSave {
        DraftSave {
            text: self.text_box.read(cx).text().to_string(),
            files: self
                .files
                .iter()
                .filter(|f| f.arrived)
                .map(|f| f.id.clone())
                .collect(),
            place: self.place.clone(),
            from: self.window_id.clone(),
        }
    }

    /// The box went away with its page before its last words were saved.
    fn save_at_the_end(&mut self, cx: &mut App) {
        if !self.unsaved {
            return;
        }
        let save = self.draft_to_save(cx);
        let draft = Draft {
            place: self.place.clone(),
            text: save.text.clone(),
            files: self
                .files
                .iter()
                .filter(|f| f.arrived)
                .map(|f| FileInfo {
                    id: f.id.clone(),
                    name: f.name.clone(),
                })
                .collect(),
            rev: self.rev,
        };
        self.conversation
            .update(cx, |conversation, _| conversation.keep_draft(draft));
        let client = self.client.clone();
        cx.background_executor()
            .spawn(async move {
                // Nobody is left to tell. The words are kept for when the page opens again.
                let _ = client.save_draft(&save);
            })
            .detach();
    }

    fn send(&mut self, cx: &mut Context<Self>) {
        if self.files.iter().any(|f| !f.arrived) {
            self.problem = Some("Wait for the files to finish adding.".into());
            cx.notify();
            return;
        }
        let text = self.text_box.read(cx).text().trim().to_string();
        if text.is_empty() && self.files.is_empty() {
            return;
        }
        let files = std::mem::take(&mut self.files);
        let said = Said {
            id: uuid::Uuid::new_v4().to_string(),
            place: self.to().unwrap_or(&self.place).to_string(),
            text: text.clone(),
            files: files.iter().map(|f| f.id.clone()).collect(),
            tz: time_zone(),
        };
        self.write_to(None, cx);
        self.text_box.update(cx, |field, cx| field.clear(cx));
        self.saving = None;
        self.unsaved = true;
        self.problem = None;
        cx.emit(Sent);
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |composer, cx| {
            let sent = cx
                .background_executor()
                .spawn(async move { client.say(&said) })
                .await;
            if let Err(problem) = sent {
                let _ = composer.update(cx, |composer, cx| {
                    composer
                        .text_box
                        .update(cx, |field, cx| field.set_text(&text, cx));
                    composer.files = files;
                    composer.changed(cx);
                    composer.problem = Some(problem);
                    cx.notify();
                });
            } else {
                let _ = composer.update(cx, |composer, cx| composer.changed(cx));
            }
        })
        .detach();
    }

    fn pasted(&mut self, text: &str, cx: &mut Context<Self>) {
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        if text.chars().count() > DOCUMENT_CHARACTERS || text.lines().count() > DOCUMENT_LINES {
            self.attach_text(text, cx);
            return;
        }
        self.text_box
            .update(cx, |field, cx| field.insert(&text, cx));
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

    fn render_to(&self, title: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &self.theme;
        div()
            .id("to")
            .role(Role::Status)
            .aria_label(SharedString::from(format!("Your answer to {title}")))
            .flex()
            .items_center()
            .gap(px(9.0))
            .text_size(px(13.0))
            .line_height(px(18.0))
            .text_color(theme.ink_2)
            .child(
                div()
                    .flex_none()
                    .size(px(8.0))
                    .rounded_full()
                    .bg(theme.active),
            )
            .child("Your answer to")
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .font_weight(FontWeight::BOLD)
                    .text_color(theme.ink)
                    .child(SharedString::from(title.to_string())),
            )
            .child(
                div()
                    .id("to-nobody")
                    .role(Role::Button)
                    .aria_label("Write to Paper Aero instead")
                    .cursor_pointer()
                    .px(px(6.0))
                    .text_size(px(20.0))
                    .hover(|drop| drop.text_color(theme.ink))
                    .child("×")
                    .on_click(cx.listener(|composer, _, _, cx| composer.write_to(None, cx))),
            )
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

/// What sends, drawn: a line with a head.
const ARROW_ON: [(f32, f32); 5] = [
    (2.0, 9.0),
    (16.0, 9.0),
    (10.5, 3.5),
    (16.0, 9.0),
    (10.5, 14.5),
];

impl Render for Composer {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &self.theme;
        let ready = !self.text_box.read(cx).text().trim().is_empty() || !self.files.is_empty();
        div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                div()
                    .id("composer")
                    .on_action(cx.listener(Self::attach))
                    .on_mouse_down(
                        gpui::MouseButton::Left,
                        cx.listener(|c, _, window, cx| {
                            let focus = c.focus_handle(cx);
                            window.focus(&focus, cx);
                        }),
                    )
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .bg(theme.says)
                    .rounded_t(px(4.0))
                    .border_b_1()
                    .border_color(theme.ink_3)
                    .px(px(18.0))
                    .py(px(14.0))
                    .children(self.to.as_ref().map(|(_, title)| self.render_to(title, cx)))
                    .when(!self.files.is_empty(), |field| {
                        field.child(self.render_files(theme, cx))
                    })
                    .child(
                        div()
                            .flex()
                            .items_end()
                            .gap(px(12.0))
                            .child(div().flex_1().min_w_0().child(self.text_box.clone()))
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
                                        .size(px(LINE))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .child(drawn(18.0, theme.ink, &ARROW_ON))
                                        .on_click(cx.listener(|c, _, _, cx| c.send(cx))),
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
    fn focus_handle(&self, cx: &App) -> FocusHandle {
        self.text_box.read(cx).focus_handle(cx)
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
