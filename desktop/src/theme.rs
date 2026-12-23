//! Transit's dark theme, from the tokens `scripts/pull-transit.sh` copies out of Maple.
use crate::transit_tokens::{TRANSIT_INK_STEPS, TRANSIT_THEMES, TransitTheme};
use gpui::{Hsla, Rgba};

pub const SANS: &str = "Lato";
/// Lato Light's files name no typographic family, so text systems file it as a family of its own.
pub const LIGHT: &str = "Lato Light";
pub const MONO: &str = "JetBrains Mono";

pub struct Theme {
    pub base: Hsla,
    pub raised: Hsla,
    pub line: Hsla,
    pub ink: Hsla,
    pub ink_2: Hsla,
    pub ink_3: Hsla,
    pub active: Hsla,
    pub changed: Hsla,
    pub done: Hsla,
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
            line: colour(dark.line),
            ink,
            ink_2: ink.opacity(step("ink_2")),
            ink_3: ink.opacity(step("ink_3")),
            active: colour(dark.active),
            changed: colour(dark.changed),
            done: colour(dark.done),
        }
    }
}

fn step(name: &str) -> f32 {
    TRANSIT_INK_STEPS
        .iter()
        .find(|(step, _)| *step == name)
        .map_or(1.0, |(_, alpha)| *alpha as f32)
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
