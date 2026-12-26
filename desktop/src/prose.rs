//! Answers' Markdown, drawn.
use crate::markdown::{Block, Mark, Text, parse};
use crate::theme::{MONO, Theme};
use gpui::{
    AnyElement, App, FontStyle, FontWeight, HighlightStyle, InteractiveText, Role, SharedString,
    StrikethroughStyle, StyledText, UnderlineStyle, div, prelude::*, px,
};

/// Markdown as blocks. `id` keeps links apart, so it must be unique in the window.
pub fn markdown(theme: &Theme, id: &str, text: &str) -> AnyElement {
    markdown_at(theme, id, text, 17.0, 26.0)
}

/// Markdown with its words at another size and line height.
pub fn markdown_at(theme: &Theme, id: &str, text: &str, size: f32, line: f32) -> AnyElement {
    div()
        .flex()
        .flex_col()
        .gap(px(12.0))
        .text_size(px(size))
        .line_height(px(line))
        .children(parse(text).into_iter().enumerate().map(|(index, block)| {
            let key = format!("{id}-{index}");
            match block {
                Block::Paragraph(text) => rich(theme, key, text).into_any_element(),
                Block::Heading(text) => div()
                    .mt(px(8.0))
                    .text_size(px(20.0))
                    .line_height(px(26.0))
                    .child(rich(theme, key, text))
                    .into_any_element(),
                Block::Item {
                    depth,
                    number,
                    text,
                } => div()
                    .flex()
                    .pl(px(depth as f32 * 20.0))
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_none()
                            .min_w(px(16.0))
                            .text_color(theme.ink_3)
                            .child(number.map_or("•".to_string(), |n| format!("{n}."))),
                    )
                    .child(div().flex_1().child(rich(theme, key, text)))
                    .into_any_element(),
                Block::Quote(text) => div()
                    .pl(px(14.0))
                    .border_l_2()
                    .border_color(theme.line)
                    .text_color(theme.ink_2)
                    .child(rich(theme, key, text))
                    .into_any_element(),
                Block::Code(code) => div()
                    .bg(theme.raised)
                    .rounded(px(8.0))
                    .p(px(12.0))
                    .font_family(MONO)
                    .text_size(px(13.0))
                    .line_height(px(19.0))
                    .text_color(theme.ink)
                    .child(code)
                    .into_any_element(),
                Block::Rule => div().h(px(1.0)).bg(theme.line).into_any_element(),
            }
        }))
        .into_any_element()
}

/// One run of words with its marks and links.
pub fn rich(theme: &Theme, key: String, text: Text) -> AnyElement {
    let highlights: Vec<_> = text
        .marks
        .iter()
        .map(|(range, mark)| {
            let style = match mark {
                Mark::Strong => HighlightStyle {
                    font_weight: Some(FontWeight::BOLD),
                    ..Default::default()
                },
                Mark::Emphasis => HighlightStyle {
                    font_style: Some(FontStyle::Italic),
                    ..Default::default()
                },
                Mark::Code => HighlightStyle {
                    background_color: Some(theme.raised),
                    ..Default::default()
                },
                Mark::Strike => HighlightStyle {
                    strikethrough: Some(StrikethroughStyle {
                        thickness: px(1.0),
                        color: None,
                    }),
                    ..Default::default()
                },
                Mark::Link(_) => HighlightStyle {
                    underline: Some(UnderlineStyle {
                        thickness: px(1.0),
                        color: Some(theme.ink_3),
                        wavy: false,
                    }),
                    ..Default::default()
                },
            };
            (range.clone(), style)
        })
        .collect();
    let links: Vec<(std::ops::Range<usize>, String)> = text
        .marks
        .iter()
        .filter_map(|(range, mark)| match mark {
            Mark::Link(index) => text
                .links
                .get(*index)
                .map(|url| (range.clone(), url.clone())),
            _ => None,
        })
        .collect();
    // Styled text says nothing to VoiceOver and the like by itself.
    let words = div()
        .id(SharedString::from(format!("{key}-words")))
        .role(Role::Label)
        .aria_label(text.text.clone());
    let styled = StyledText::new(text.text).with_highlights(highlights);
    if links.is_empty() {
        return words.child(styled).into_any_element();
    }
    let ranges = links.iter().map(|(range, _)| range.clone()).collect();
    let linked = InteractiveText::new(SharedString::from(key), styled).on_click(
        ranges,
        move |index, _, cx: &mut App| {
            if let Some((_, url)) = links.get(index)
                && (url.starts_with("https://") || url.starts_with("http://"))
            {
                cx.open_url(url);
            }
        },
    );
    words.child(linked).into_any_element()
}
