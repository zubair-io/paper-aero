//! Keeping a GPUI list in step with rows that grow, change and arrive at either end, without moving
//! what you are reading.
use gpui::{Context, ListOffset, ListState, Pixels, Window, point, px};
use std::ops::Range;

/// How one set of rows became another.
#[derive(Debug, PartialEq, Eq)]
struct Change {
    /// Rows that went, and how many came in their place.
    gone: Range<usize>,
    came: usize,
    /// Rows that stayed but look different, counted as they are now.
    redrawn: Vec<usize>,
}

fn compare<T: PartialEq>(old: &[T], new: &[T], key: impl Fn(&T) -> &str) -> Change {
    let same = |(a, b): &(&T, &T)| key(a) == key(b);
    let start = old.iter().zip(new).take_while(same).count();
    let shorter = old.len().min(new.len());
    let end = old
        .iter()
        .rev()
        .zip(new.iter().rev())
        .take(shorter - start)
        .take_while(same)
        .count();
    let after = new.len() - end;
    let redrawn = (0..start)
        .filter(|&row| old[row] != new[row])
        .chain((after..new.len()).filter(|&row| old[row + old.len() - new.len()] != new[row]))
        .collect();
    Change {
        gone: start..old.len() - end,
        came: after - start,
        redrawn,
    }
}

/// Tells the list what changed. Only rows that look different are measured again, so the place you
/// are reading at stays where it is.
pub fn settle<T: PartialEq>(list: &ListState, old: &[T], new: &[T], key: impl Fn(&T) -> &str) {
    let change = compare(old, new, key);
    if !change.gone.is_empty() || change.came > 0 {
        list.splice(change.gone, change.came);
        // Has the list measure the new rows even out of sight. Distances are wrong without them.
        list.remeasure_items(0..0);
    }
    for row in change.redrawn {
        list.remeasure_items(row..row + 1);
    }
}

/// How far the list is scrolled down.
pub fn from_start(list: &ListState) -> Pixels {
    -list.scroll_px_offset_for_scrollbar().y
}

pub fn from_end(list: &ListState) -> Pixels {
    list.max_offset_for_scrollbar().y - from_start(list)
}

/// Scrolls by part of a page, as Page Up and Page Down do.
pub fn page(list: &ListState, pages: f32) {
    let distance = list.viewport_bounds().size.height * pages;
    let to = (from_start(list) + distance).max(px(0.0));
    list.set_offset_from_scrollbar(point(px(0.0), -to));
}

/// Does something once the next frame has been drawn, when the list knows where its rows are.
pub fn after_drawing<V: 'static>(
    window: &mut Window,
    cx: &mut Context<V>,
    act: impl FnOnce(&mut V, &mut Window, &mut Context<V>) + 'static,
) {
    // What runs on the next frame runs before it is drawn, so this waits for the one after.
    cx.on_next_frame(window, |_, window, cx| {
        cx.notify();
        cx.on_next_frame(window, act);
    });
}

/// Puts a row in the middle, or its start at the top if it is taller than the list. The list must
/// have been drawn since the row came.
pub fn centre(list: &ListState, row: usize) {
    list.scroll_to(ListOffset {
        item_ix: row,
        offset_in_item: px(0.0),
    });
    let top = from_start(list);
    let height = list
        .bounds_for_item(row)
        .map_or(px(0.0), |bounds| bounds.size.height);
    let above = (list.viewport_bounds().size.height - height).max(px(0.0)) / 2.0;
    let to = (top - above).max(px(0.0));
    list.set_offset_from_scrollbar(point(px(0.0), -to));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn change(old: &[(&'static str, u8)], new: &[(&'static str, u8)]) -> Change {
        compare(old, new, |row| row.0)
    }

    #[test]
    fn earlier_rows_go_in_front() {
        let now = change(
            &[("c", 1), ("d", 1)],
            &[("a", 1), ("b", 1), ("c", 1), ("d", 1)],
        );
        assert_eq!(
            now,
            Change {
                gone: 0..0,
                came: 2,
                redrawn: vec![]
            }
        );
    }

    #[test]
    fn a_new_row_and_a_changed_one() {
        let now = change(&[("a", 1), ("b", 1)], &[("a", 1), ("b", 2), ("c", 1)]);
        assert_eq!(
            now,
            Change {
                gone: 2..2,
                came: 1,
                redrawn: vec![1]
            }
        );
    }

    #[test]
    fn a_row_replaced_in_the_middle() {
        let now = change(
            &[("a", 1), ("b", 1), ("c", 1)],
            &[("a", 2), ("x", 1), ("y", 1), ("c", 3)],
        );
        assert_eq!(
            now,
            Change {
                gone: 1..2,
                came: 2,
                redrawn: vec![0, 3]
            }
        );
    }

    #[test]
    fn nothing_and_everything() {
        assert_eq!(change(&[], &[]).came, 0);
        assert_eq!(change(&[("a", 1)], &[]).gone, 0..1);
        assert_eq!(
            change(&[("a", 1)], &[("a", 1)]).redrawn,
            Vec::<usize>::new()
        );
    }
}
