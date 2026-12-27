import type { Picture } from '../core/types';

export interface PhotoRow {
  photos: { photo: Picture; ratio: number }[];
  /** How much of the width it takes, in percent. */
  width: number;
}

const SQUARISH = 4 / 3;
/** A last row that comes this close to the edge goes all the way. */
const NEARLY_FULL = 0.8;

export const ratioOf = ({ width, height }: Picture): number =>
  width && height && width > 0 && height > 0 ? width / height : SQUARISH;

/** Whole photos next to each other: each row ends where filling the width gives it about this height. */
export function toRows(photos: Picture[], width: number, tall: number): PhotoRow[] {
  const rows: PhotoRow['photos'][] = [];
  let row: PhotoRow['photos'] = [];
  for (const photo of photos) {
    const more = [...row, { photo, ratio: ratioOf(photo) }];
    const [before, after] = [width / sumOf(row), width / sumOf(more)];
    if (after > tall) {
      row = more;
    } else if (before - tall < tall - after) {
      rows.push(row);
      row = more.slice(-1);
    } else {
      rows.push(more);
      row = [];
    }
  }
  const last = rows.at(-1);
  if (row.length === 1 && last && sumOf(row) * tall < width * NEARLY_FULL) last.push(row[0]!);
  else if (row.length) rows.push(row);
  return rows.map((each) => {
    const filled = (sumOf(each) * tall) / width;
    return { photos: each, width: filled > NEARLY_FULL ? 100 : filled * 100 };
  });
}

const sumOf = (row: PhotoRow['photos']): number => row.reduce((sum, { ratio }) => sum + ratio, 0);
