import { expect, test } from 'bun:test';
import type { Unanswered, Worker } from '../core/types';
import { openingOf, toTurns, verbFor } from './turns';

const worker = (id: string, more: Partial<Worker>) =>
  ({
    id,
    title: id,
    state: 'working',
    asks: null,
    approval: null,
    review: null,
    replies: [],
    ...more,
  }) as Worker;
const review = { name: 'Pull request 7 in calculator', link: 'https://example.com/7' };

test('what waits for you is questions first, and finished work after them', () => {
  const turns = toTurns(
    [
      worker('done', { state: 'done', review, summary: '' }),
      worker('busy', {}),
      worker('asking', { state: 'needs_you', asks: 'Tonight?' }),
      worker('over', { state: 'done' }),
    ],
    [{ id: 'q', ord: 1, title: 'Bike racks', asks: 'Car or wall?' } as Unanswered],
  );
  expect(turns.map(({ id, question }) => [id, question])).toEqual([
    ['q', 'Car or wall?'],
    ['asking', 'Tonight?'],
    ['done', 'Ready for your review'],
  ]);
  expect(turns.map(verbFor)).toEqual(['Answer', 'Answer', 'Review']);
});

test('a review says in short what was made, and what isn’t done', () => {
  const summary = 'Adding works **again**.\n\n- one\n- two\n\n**Not done:** the `iPad` part.';
  expect(toTurns([worker('w', { state: 'done', review, summary })], [])[0]!.note).toBe(
    'Adding works again. Not done: the iPad part.',
  );
  const long = toTurns([worker('w', { state: 'done', review, summary: 'word '.repeat(200) })], []);
  expect(long[0]!.note.length).toBeLessThan(230);
  expect(long[0]!.note).toEndWith('word…');
});

test('the button says what it opens', () => {
  expect(openingOf('Pull request 7 in calculator')).toBe('Open pull request 7');
  expect(openingOf('Merge request 3 in my-app')).toBe('Open merge request 3');
});
