import { describe, expect, test } from 'bun:test';
import { placeOf } from './reading';

const read = (shown: string, begun: string[]) => {
  const { from, to } = placeOf(shown, begun);
  return { now: from === null ? null : shown.slice(from, to), left: shown.slice(to).trim() };
};

describe('the place in an answer being read out', () => {
  test('is before the first sentence until she starts', () => {
    expect(read('Take the train. It is quick.', [])).toEqual({
      now: null,
      left: 'Take the train. It is quick.',
    });
  });

  test('is the sentence she started last', () => {
    expect(read('Take it. Yes. Take it. Go.', ['Take it.', 'Yes.', 'Take it.'])).toEqual({
      now: 'Take it.',
      left: 'Go.',
    });
  });

  test('finds a heading, which is spoken with a full stop', () => {
    expect(read('Trains The 9:10 goes direct.', ['Trains.'])).toEqual({
      now: 'Trains',
      left: 'The 9:10 goes direct.',
    });
  });

  test('passes over what is said in other words', () => {
    const shown = 'See https://example.com now. Then book it.';
    expect(read(shown, ['See a link now.']).left).toBe(shown);
    expect(read(shown, ['See a link now.', 'Then book it.']).left).toBe('');
  });
});
