//! The words in the message box and what keys do to them, apart from how they are drawn.
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;

const MOST_UNDO: usize = 200;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Editing {
    pub text: String,
    /// Byte range; the caret is at `end`, or at `start` when `reversed`.
    pub selected: Range<usize>,
    pub reversed: bool,
    /// Text an input method is still composing.
    pub marked: Option<Range<usize>>,
    undo: Vec<(String, Range<usize>)>,
    redo: Vec<(String, Range<usize>)>,
}

impl Editing {
    pub fn with_text(text: &str) -> Self {
        Self {
            text: text.to_string(),
            selected: text.len()..text.len(),
            ..Self::default()
        }
    }

    pub fn caret(&self) -> usize {
        if self.reversed {
            self.selected.start
        } else {
            self.selected.end
        }
    }

    /// Puts `new` where `range` was and leaves the caret after it.
    pub fn replace(&mut self, range: Range<usize>, new: &str) {
        let range = self.clamp(range);
        let joins_typing = self.marked.is_some()
            || (new.chars().count() == 1 && range.is_empty() && !new.contains(char::is_whitespace));
        if !joins_typing || self.undo.is_empty() {
            self.remember();
        }
        self.text.replace_range(range.clone(), new);
        let caret = range.start + new.len();
        self.selected = caret..caret;
        self.reversed = false;
        self.marked = None;
    }

    pub fn replace_selected(&mut self, new: &str) {
        let range = self.marked.clone().unwrap_or(self.selected.clone());
        self.replace(range, new);
    }

    /// Composing text from an input method: replaced as it changes, kept marked.
    pub fn compose(
        &mut self,
        range: Range<usize>,
        new: &str,
        selected_within: Option<Range<usize>>,
    ) {
        let range = self.clamp(range);
        if self.marked.is_none() {
            self.remember();
        }
        self.text.replace_range(range.clone(), new);
        self.marked = (!new.is_empty()).then(|| range.start..range.start + new.len());
        let within = selected_within.unwrap_or(new.len()..new.len());
        self.selected =
            range.start + within.start.min(new.len())..range.start + within.end.min(new.len());
        self.reversed = false;
    }

    pub fn backspace(&mut self) {
        if self.selected.is_empty() {
            let start = self.previous_boundary(self.caret());
            self.selected = start..self.caret();
        }
        self.replace_selected("");
    }

    pub fn delete(&mut self) {
        if self.selected.is_empty() {
            let end = self.next_boundary(self.caret());
            self.selected = self.caret()..end;
        }
        self.replace_selected("");
    }

    pub fn delete_word_back(&mut self) {
        if self.selected.is_empty() {
            let start = self.word_start(self.caret());
            self.selected = start..self.caret();
        }
        self.replace_selected("");
    }

    pub fn left(&mut self, select: bool) {
        let to = if !select && !self.selected.is_empty() {
            self.selected.start
        } else {
            self.previous_boundary(self.caret())
        };
        self.move_to(to, select);
    }

    pub fn right(&mut self, select: bool) {
        let to = if !select && !self.selected.is_empty() {
            self.selected.end
        } else {
            self.next_boundary(self.caret())
        };
        self.move_to(to, select);
    }

    pub fn word_left(&mut self, select: bool) {
        self.move_to(self.word_start(self.caret()), select);
    }

    pub fn word_right(&mut self, select: bool) {
        self.move_to(self.word_end(self.caret()), select);
    }

    /// Start of the line the caret is on, counting only line breaks you typed.
    pub fn line_start(&mut self, select: bool) {
        let to = self.text[..self.caret()].rfind('\n').map_or(0, |at| at + 1);
        self.move_to(to, select);
    }

    pub fn line_end(&mut self, select: bool) {
        let caret = self.caret();
        let to = self.text[caret..]
            .find('\n')
            .map_or(self.text.len(), |at| caret + at);
        self.move_to(to, select);
    }

    pub fn select_all(&mut self) {
        self.selected = 0..self.text.len();
        self.reversed = false;
    }

    /// Moves the caret, or the moving end of the selection.
    pub fn move_to(&mut self, offset: usize, select: bool) {
        let offset = offset.min(self.text.len());
        if !select {
            self.selected = offset..offset;
            self.reversed = false;
            return;
        }
        let anchor = if self.reversed {
            self.selected.end
        } else {
            self.selected.start
        };
        self.reversed = offset < anchor;
        self.selected = offset.min(anchor)..offset.max(anchor);
    }

    pub fn selected_text(&self) -> &str {
        &self.text[self.selected.clone()]
    }

    pub fn undo(&mut self) {
        if let Some((text, selected)) = self.undo.pop() {
            self.redo.push((
                std::mem::replace(&mut self.text, text),
                self.selected.clone(),
            ));
            self.selected = selected;
            self.reversed = false;
            self.marked = None;
        }
    }

    pub fn redo(&mut self) {
        if let Some((text, selected)) = self.redo.pop() {
            self.undo.push((
                std::mem::replace(&mut self.text, text),
                self.selected.clone(),
            ));
            self.selected = selected;
            self.reversed = false;
            self.marked = None;
        }
    }

    /// Empties the box after sending. Undo can't bring a sent message back.
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// Takes words from elsewhere (another device's draft), keeping the caret where it can.
    pub fn set_text(&mut self, text: &str) {
        let at_end = self.caret() == self.text.len();
        let caret = if at_end { usize::MAX } else { self.caret() };
        let caret = (0..=caret.min(text.len()))
            .rev()
            .find(|at| text.is_char_boundary(*at))
            .unwrap_or(0);
        self.remember();
        self.text = text.to_string();
        self.selected = caret..caret;
        self.reversed = false;
        self.marked = None;
    }

    fn remember(&mut self) {
        self.undo.push((self.text.clone(), self.selected.clone()));
        if self.undo.len() > MOST_UNDO {
            self.undo.remove(0);
        }
        self.redo.clear();
    }

    fn clamp(&self, range: Range<usize>) -> Range<usize> {
        let end = range.end.min(self.text.len());
        range.start.min(end)..end
    }

    fn previous_boundary(&self, offset: usize) -> usize {
        self.text
            .grapheme_indices(true)
            .rev()
            .find_map(|(at, _)| (at < offset).then_some(at))
            .unwrap_or(0)
    }

    fn next_boundary(&self, offset: usize) -> usize {
        self.text
            .grapheme_indices(true)
            .find_map(|(at, _)| (at > offset).then_some(at))
            .unwrap_or(self.text.len())
    }

    fn word_start(&self, offset: usize) -> usize {
        self.text
            .split_word_bound_indices()
            .rfind(|(at, word)| *at < offset && word.chars().any(char::is_alphanumeric))
            .map_or(0, |(at, _)| at)
    }

    fn word_end(&self, offset: usize) -> usize {
        self.text
            .split_word_bound_indices()
            .find(|(at, word)| at + word.len() > offset && word.chars().any(char::is_alphanumeric))
            .map_or(self.text.len(), |(at, word)| at + word.len())
    }

    pub fn utf16_to_offset(&self, units: usize) -> usize {
        let mut counted = 0;
        for (at, character) in self.text.char_indices() {
            if counted >= units {
                return at;
            }
            counted += character.len_utf16();
        }
        self.text.len()
    }

    pub fn offset_to_utf16(&self, offset: usize) -> usize {
        self.text[..offset.min(self.text.len())]
            .chars()
            .map(char::len_utf16)
            .sum()
    }

    pub fn range_to_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.offset_to_utf16(range.start)..self.offset_to_utf16(range.end)
    }

    pub fn range_from_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.utf16_to_offset(range.start)..self.utf16_to_offset(range.end)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typing_and_backspace_respect_graphemes() {
        let mut editing = Editing::with_text("hi 👍🏽");
        editing.backspace();
        assert_eq!(editing.text, "hi ");
        editing.replace_selected("é");
        assert_eq!(editing.text, "hi é");
        editing.left(false);
        editing.left(true);
        assert_eq!(editing.selected_text(), " ");
    }

    #[test]
    fn selection_grows_from_its_anchor() {
        let mut editing = Editing::with_text("one two three");
        editing.move_to(4, false);
        editing.word_right(true);
        assert_eq!(editing.selected_text(), "two");
        editing.move_to(0, true);
        assert_eq!(editing.selected_text(), "one ");
        assert!(editing.reversed);
    }

    #[test]
    fn other_words_keep_the_caret_at_the_end() {
        let mut editing = Editing::default();
        editing.set_text("half a thought");
        assert_eq!(editing.caret(), 14);
        editing.left(false);
        editing.set_text("half");
        assert_eq!(editing.caret(), 4);
        editing.left(false);
        editing.set_text("half a thought");
        assert_eq!(editing.caret(), 3);
    }

    #[test]
    fn lines_and_words() {
        let mut editing = Editing::with_text("first line\nsecond line");
        editing.line_start(false);
        assert_eq!(editing.caret(), 11);
        editing.word_left(false);
        assert_eq!(editing.caret(), 6);
        editing.move_to(editing.text.len(), false);
        editing.delete_word_back();
        assert_eq!(editing.text, "first line\nsecond ");
    }

    #[test]
    fn composing_replaces_itself_then_commits() {
        let mut editing = Editing::with_text("a");
        editing.compose(1..1, "k", None);
        editing.compose(editing.marked.clone().unwrap(), "か", None);
        assert_eq!(editing.text, "aか");
        editing.replace_selected("家");
        assert_eq!(editing.text, "a家");
        assert_eq!(editing.marked, None);
    }

    #[test]
    fn undo_takes_back_a_word_at_a_time() {
        let mut editing = Editing::default();
        for character in "hello world".chars() {
            editing.replace_selected(&character.to_string());
        }
        editing.undo();
        assert_eq!(editing.text, "hello");
        editing.undo();
        assert_eq!(editing.text, "");
        editing.redo();
        assert_eq!(editing.text, "hello");
    }

    #[test]
    fn utf16_offsets_round_trip() {
        let editing = Editing::with_text("a🙂b");
        assert_eq!(editing.offset_to_utf16(5), 3);
        assert_eq!(editing.utf16_to_offset(3), 5);
        assert_eq!(editing.range_from_utf16(&(1..3)), 1..5);
    }
}
