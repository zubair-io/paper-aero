//! Paper Aero for the desktop: the one conversation, drawn with GPUI, talking to a home.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod chat;
mod composer;
mod conversation;
mod editing;
mod exchange;
mod home;
mod markdown;
mod model_picker;
mod models;
mod pages;
mod prose;
mod rows;
mod select;
mod text_box;
mod theme;
#[allow(dead_code)]
mod transit_tokens;
mod when;

use gpui::{
    App, Bounds, KeyBinding, Menu, MenuItem, TitlebarOptions, WindowBounds, WindowOptions, actions,
    point, prelude::*, px, size,
};
use std::borrow::Cow;

actions!(paper_aero, [Quit]);

const FONTS: [&[u8]; 4] = [
    include_bytes!("../assets/fonts/Lato-Regular.ttf"),
    include_bytes!("../assets/fonts/Lato-Light.ttf"),
    include_bytes!("../assets/fonts/Lato-Bold.ttf"),
    include_bytes!("../assets/fonts/JetBrainsMono-Regular.ttf"),
];

const DEFAULT_HOME: &str = "http://localhost:8787";

/// `--home <address>`, else `PAPER_AERO_HOME`, else the standalone server on this computer.
fn home_address() -> String {
    let mut arguments = std::env::args().skip(1);
    while let Some(argument) = arguments.next() {
        if argument == "--home"
            && let Some(address) = arguments.next()
        {
            return address;
        }
    }
    std::env::var("PAPER_AERO_HOME").unwrap_or_else(|_| DEFAULT_HOME.into())
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("paper-aero-desktop {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    env_logger::init();
    let address = home_address();
    gpui_platform::application().run(move |cx: &mut App| {
        let fonts = FONTS.iter().map(|font| Cow::Borrowed(*font)).collect();
        if let Err(error) = cx.text_system().add_fonts(fonts) {
            eprintln!("could not load Lato: {error}");
        }
        cx.on_action(|_: &Quit, cx| cx.quit());
        text_box::bind_keys(cx);
        composer::bind_keys(cx);
        chat::bind_keys(cx);
        pages::bind_keys(cx);
        select::bind_keys(cx);
        cx.bind_keys([
            KeyBinding::new("cmd-q", Quit, None),
            KeyBinding::new("ctrl-q", Quit, None),
        ]);
        cx.set_menus([Menu::new("Paper Aero").items([MenuItem::action("Quit Paper Aero", Quit)])]);
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        let bounds = Bounds::centered(None, size(px(1100.0), px(820.0)), cx);
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(TitlebarOptions {
                    title: Some("Paper Aero".into()),
                    appears_transparent: true,
                    traffic_light_position: Some(point(px(18.0), px(18.0))),
                }),
                app_id: Some("aero.paper.app".into()),
                ..Default::default()
            },
            move |window, cx| cx.new(|cx| chat::Chat::new(address, window, cx)),
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
