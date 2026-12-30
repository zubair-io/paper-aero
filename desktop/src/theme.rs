//! Transit's dark theme, from the tokens `scripts/pull-transit.sh` copies out of Maple.
use crate::transit_tokens::{TRANSIT_INK_STEPS, TRANSIT_MARKER, TRANSIT_THEMES, TransitTheme};
use gpui::{Hsla, Rgba, Window, px};

pub const SANS: &str = "Lato";
/// Lato Light's files name no typographic family, so text systems file it as a family of its own.
pub const LIGHT: &str = "Lato Light";
pub const MONO: &str = "JetBrains Mono";

/// Narrower than this, as on a phone, the page's margins are smaller and its links get a line of
/// their own.
const NARROW: f32 = 600.0;

pub fn is_narrow(window: &Window) -> bool {
    window.viewport_size().width < px(NARROW)
}

pub struct Theme {
    pub base: Hsla,
    pub raised: Hsla,
    /// What lies over the page, like the Latest button.
    pub float: Hsla,
    pub line: Hsla,
    pub ink: Hsla,
    pub ink_2: Hsla,
    pub ink_3: Hsla,
    pub ink_4: Hsla,
    /// Boxes and lists on the pages: ink at 14 % on the page.
    pub yours: Hsla,
    /// Behind your own words, and behind Paper Aero's and the box you type in, as on the web.
    pub mine: Hsla,
    pub says: Hsla,
    /// What stands next to the main thing on a screen.
    pub panel: Hsla,
    /// Links and choices on the pages (web: `--accent`, `--accent-fill`).
    pub accent: Hsla,
    pub accent_fill: Hsla,
    /// Transit's red, for what is your turn: a dot, and the line beside a question.
    pub active: Hsla,
    pub marker: Hsla,
    pub button: Hsla,
    pub on_button: Hsla,
}

impl Theme {
    pub fn dark() -> Self {
        let dark: &TransitTheme = TRANSIT_THEMES
            .iter()
            .find(|theme| theme.name == "dark")
            .unwrap_or(&TRANSIT_THEMES[0]);
        let ink = colour(dark.ink);
        Self {
            base: colour(dark.base),
            raised: colour(dark.raised),
            float: colour(dark.float),
            line: colour(dark.line),
            ink,
            ink_2: ink.opacity(step("ink_2")),
            ink_3: ink.opacity(step("ink_3")),
            ink_4: ink.opacity(step("ink_4")),
            yours: mix(ink, colour(dark.base), 0.14),
            mine: mix(ink, colour(dark.base), 0.22),
            says: colour(dark.float),
            panel: colour(dark.side),
            accent: colour("#86a2ff"),
            accent_fill: colour("#3d63dd"),
            active: colour(dark.active),
            marker: colour(TRANSIT_MARKER),
            button: colour(dark.button),
            on_button: colour(dark.on_button),
        }
    }
}

fn step(name: &str) -> f32 {
    TRANSIT_INK_STEPS
        .iter()
        .find(|(step, _)| *step == name)
        .map_or(1.0, |(_, alpha)| *alpha as f32)
}

fn mix(over: Hsla, under: Hsla, amount: f32) -> Hsla {
    let (over, under) = (over.to_rgb(), under.to_rgb());
    let blend = |a: f32, b: f32| a * amount + b * (1.0 - amount);
    Rgba {
        r: blend(over.r, under.r),
        g: blend(over.g, under.g),
        b: blend(over.b, under.b),
        a: 1.0,
    }
    .into()
}

/// A `#rrggbb` token. Every colour this app reads is one.
fn colour(token: &str) -> Hsla {
    let value = u32::from_str_radix(token.trim_start_matches('#'), 16).unwrap_or(0xff00ff);
    Rgba {
        r: ((value >> 16) & 0xff) as f32 / 255.0,
        g: ((value >> 8) & 0xff) as f32 / 255.0,
        b: (value & 0xff) as f32 / 255.0,
        a: 1.0,
    }
    .into()
}
