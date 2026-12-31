import { expect, test } from 'bun:test';
import type { Picture } from '../core/types';
import { toRows } from './rows';

const photos = (...ratios: number[]) =>
  ratios.map((ratio, i) => ({ id: String(i), width: ratio * 100, height: 100 }) as Picture);
const shape = (ratios: number[], width: number, tall: number) =>
  toRows(photos(...ratios), width, tall).map(({ photos, width }) => [photos.length, Math.round(width)]);

test('rows end where their height comes closest to what was asked', () => {
  expect(shape([1.5, 0.67, 1.33, 1.78, 1, 1.5], 760, 210)).toEqual([
    [3, 100],
    [3, 100],
  ]);
});

test('a last photo by itself joins the row above, and a wide one gets its own', () => {
  expect(shape([1.5, 1.5, 0.7], 600, 200)).toEqual([[3, 100]]);
  expect(shape([1.5, 1.5, 3], 600, 200)).toEqual([
    [2, 100],
    [1, 100],
  ]);
});

test('few photos don’t stretch, and one without a size still has a place', () => {
  expect(shape([1, 1], 1000, 200)).toEqual([[2, 40]]);
  expect(
    toRows([{ id: 'a', width: null, height: null } as Picture], 1000, 300)[0]!.photos[0]!.ratio,
  ).toBeCloseTo(4 / 3);
});
