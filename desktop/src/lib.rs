//! Paper Aero for the desktop: the one conversation, drawn with GPUI, talking to a home.
mod access;
mod chat;
mod composer;
mod conversation;
mod editing;
mod exchange;
mod here;
mod home;
mod homes;
mod lending;
mod markdown;
mod model_picker;
mod models;
mod pages;
mod photos;
mod prose;
mod rows;
mod select;
mod shell;
mod sign_in;
mod starter;
mod text_box;
mod theme;
#[allow(dead_code)]
mod transit_tokens;
mod turns;
mod welcome;
mod when;

use gpui::{
    App, Bounds, KeyBinding, Menu, MenuItem, TitlebarOptions, WindowBounds, WindowOptions, actions,
    point, prelude::*, px, size,
};
use std::borrow::Cow;

actions!(paper_aero, [OpenInBrowser, Quit]);

const FONTS: [&[u8]; 4] = [
    include_bytes!("../assets/fonts/Lato-Regular.ttf"),
    include_bytes!("../assets/fonts/Lato-Light.ttf"),
    include_bytes!("../assets/fonts/Lato-Bold.ttf"),
    include_bytes!("../assets/fonts/JetBrainsMono-Regular.ttf"),
];

/// `--home <address>`, else `PAPER_AERO_HOME`. Without either, the app opens the home it last had.
fn home_address() -> Option<String> {
    let given = std::env::args()
        .skip(1)
        .skip_while(|argument| argument != "--home")
        .nth(1);
    given.or_else(|| std::env::var("PAPER_AERO_HOME").ok())
}

/// Where the iPhone app in `ios/` hands over when the switch in its settings is on. UIKit never comes back from it.
#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
extern "C" fn paper_aero_gpui() {
    run();
}

/// Opens the app, and comes back when it is closed.
pub fn run() {
    env_logger::init();
    let address = home_address();
    let (links, opened) = futures::channel::mpsc::unbounded();
    let application = gpui_platform::application();
    application.on_open_urls(move |urls| {
        for url in urls {
            let _ = links.unbounded_send(url);
        }
    });
    application.run(move |cx: &mut App| {
        let fonts = FONTS.iter().map(|font| Cow::Borrowed(*font)).collect();
        if let Err(error) = cx.text_system().add_fonts(fonts) {
            eprintln!("could not load Lato: {error}");
        }
        #[cfg(target_os = "ios")]
        gpui_platform_ios::ios::set_status_bar_style(
            gpui_platform_ios::StatusBarContentStyle::Light,
        );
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
        cx.set_menus([Menu::new("Paper Aero").items([
            MenuItem::action("Open in Browser", OpenInBrowser),
            MenuItem::separator(),
            MenuItem::action("Quit Paper Aero", Quit),
        ])]);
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
            move |window, cx| cx.new(|cx| shell::Shell::new(address, opened, window, cx)),
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
