//! Answers are Markdown. This reads them into blocks of styled text the window can draw.
use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use std::ops::Range;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mark {
    Strong,
    Emphasis,
    Code,
    Strike,
    /// Index into the block's `links`.
    Link(usize),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Text {
    pub text: String,
    /// Byte ranges of `text` and how each is marked.
    pub marks: Vec<(Range<usize>, Mark)>,
    pub links: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    Paragraph(Text),
    Heading(Text),
    Item {
        depth: usize,
        /// `Some(n)` in a numbered list.
        number: Option<u64>,
        text: Text,
    },
    Quote(Text),
    Code(String),
    Rule,
}

/// One list the reader is inside: the next number, or none for bullets.
struct List(Option<u64>);

#[derive(Default)]
struct Reader {
    blocks: Vec<Block>,
    lists: Vec<List>,
    quoted: usize,
    current: Text,
    open: Vec<(usize, Mark)>,
    code: Option<String>,
    item_number: Option<Option<u64>>,
}

pub fn parse(markdown: &str) -> Vec<Block> {
    let options = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES;
    let mut reader = Reader::default();
    for event in Parser::new_ext(markdown, options) {
        reader.take(event);
    }
    reader.finish_text(BlockKind::Paragraph);
    reader.blocks
}

#[derive(Clone, Copy)]
enum BlockKind {
    Paragraph,
    Heading,
}

impl Reader {
    fn take(&mut self, event: Event) {
        match event {
            Event::Start(tag) => self.start(tag),
            Event::End(tag) => self.end(tag),
            Event::Text(text) => match &mut self.code {
                Some(code) => code.push_str(&text),
                None => self.current.text.push_str(&text),
            },
            Event::Code(code) => self.marked(&code, Mark::Code),
            Event::SoftBreak => self.current.text.push(' '),
            Event::HardBreak => self.current.text.push('\n'),
            Event::Rule => {
                self.finish_text(BlockKind::Paragraph);
                self.blocks.push(Block::Rule);
            }
            Event::Html(html) | Event::InlineHtml(html) => self.current.text.push_str(&html),
            Event::TaskListMarker(done) => {
                self.current.text.push_str(if done { "☑ " } else { "☐ " })
            }
            Event::FootnoteReference(_) | Event::InlineMath(_) | Event::DisplayMath(_) => {}
        }
    }

    fn start(&mut self, tag: Tag) {
        match tag {
            Tag::Paragraph | Tag::Heading { .. } => {}
            Tag::BlockQuote(_) => {
                self.finish_text(BlockKind::Paragraph);
                self.quoted += 1;
            }
            Tag::CodeBlock(_) => {
                self.finish_text(BlockKind::Paragraph);
                self.code = Some(String::new());
            }
            Tag::List(first) => {
                self.finish_text(BlockKind::Paragraph);
                self.lists.push(List(first));
            }
            Tag::Item => {
                self.finish_text(BlockKind::Paragraph);
                let number = self.lists.last_mut().and_then(|list| {
                    let number = list.0;
                    list.0 = number.map(|n| n + 1);
                    number
                });
                self.item_number = Some(number);
            }
            Tag::Emphasis => self.open_mark(Mark::Emphasis),
            Tag::Strong => self.open_mark(Mark::Strong),
            Tag::Strikethrough => self.open_mark(Mark::Strike),
            Tag::Link { dest_url, .. } => {
                self.current.links.push(dest_url.to_string());
                self.open_mark(Mark::Link(self.current.links.len() - 1));
            }
            Tag::TableCell
                if !self.current.text.is_empty() && !self.current.text.ends_with('\n') =>
            {
                self.current.text.push_str(" · ");
            }
            _ => {}
        }
    }

    fn end(&mut self, tag: TagEnd) {
        match tag {
            TagEnd::Paragraph => self.finish_text(BlockKind::Paragraph),
            TagEnd::Heading(level) => {
                let kind = if level <= HeadingLevel::H3 {
                    BlockKind::Heading
                } else {
                    BlockKind::Paragraph
                };
                self.finish_text(kind);
            }
            TagEnd::BlockQuote(_) => {
                self.finish_text(BlockKind::Paragraph);
                self.quoted = self.quoted.saturating_sub(1);
            }
            TagEnd::CodeBlock => {
                let code = self.code.take().unwrap_or_default();
                self.blocks
                    .push(Block::Code(code.trim_end_matches('\n').to_string()));
            }
            TagEnd::List(_) => {
                self.finish_text(BlockKind::Paragraph);
                self.lists.pop();
            }
            TagEnd::Item => self.finish_text(BlockKind::Paragraph),
            TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough | TagEnd::Link => {
                self.close_mark()
            }
            TagEnd::TableRow | TagEnd::TableHead => self.current.text.push('\n'),
            TagEnd::Table => self.finish_text(BlockKind::Paragraph),
            _ => {}
        }
    }

    fn open_mark(&mut self, mark: Mark) {
        self.open.push((self.current.text.len(), mark));
    }

    fn close_mark(&mut self) {
        if let Some((start, mark)) = self.open.pop() {
            let end = self.current.text.len();
            if end > start {
                self.current.marks.push((start..end, mark));
            }
        }
    }

    fn marked(&mut self, text: &str, mark: Mark) {
        let start = self.current.text.len();
        self.current.text.push_str(text);
        self.current
            .marks
            .push((start..self.current.text.len(), mark));
    }

    fn finish_text(&mut self, kind: BlockKind) {
        let text = std::mem::take(&mut self.current);
        let number = self.item_number.take();
        if text.text.trim().is_empty() {
            return;
        }
        let text = Text {
            text: text.text.trim_end().to_string(),
            ..text
        };
        let block = match (number, kind) {
            (Some(number), _) => Block::Item {
                depth: self.lists.len().saturating_sub(1),
                number,
                text,
            },
            (None, _) if self.quoted > 0 => Block::Quote(text),
            (None, BlockKind::Heading) => Block::Heading(text),
            (None, BlockKind::Paragraph) => Block::Paragraph(text),
        };
        self.blocks.push(block);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_paragraphs_marks_and_links() {
        let blocks = parse("Say **hi** to [Maple](https://maple.lawrence.io) and `cargo`.");
        let [Block::Paragraph(text)] = &blocks[..] else {
            panic!("{blocks:?}")
        };
        assert_eq!(text.text, "Say hi to Maple and cargo.");
        assert_eq!(
            text.marks,
            vec![
                (4..6, Mark::Strong),
                (10..15, Mark::Link(0)),
                (20..25, Mark::Code)
            ]
        );
        assert_eq!(text.links, ["https://maple.lawrence.io"]);
    }

    #[test]
    fn reads_lists_code_headings_and_quotes() {
        let blocks = parse(
            "## Plan\n\n1. First\n2. Second\n   - inner\n\n> careful\n\n```rust\nfn main() {}\n```\n",
        );
        let kinds: Vec<String> = blocks
            .iter()
            .map(|block| match block {
                Block::Heading(t) => format!("h {}", t.text),
                Block::Item {
                    depth,
                    number,
                    text,
                } => format!("{depth} {number:?} {}", text.text),
                Block::Quote(t) => format!("> {}", t.text),
                Block::Code(code) => format!("code {code}"),
                Block::Paragraph(t) => format!("p {}", t.text),
                Block::Rule => "rule".into(),
            })
            .collect();
        assert_eq!(
            kinds,
            [
                "h Plan",
                "0 Some(1) First",
                "0 Some(2) Second",
                "1 None inner",
                "> careful",
                "code fn main() {}",
            ]
        );
    }
}
