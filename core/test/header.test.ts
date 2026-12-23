import { expect, test } from 'bun:test';
import { readHeader } from '../src/header.ts';

const whole = 'Subject: Kitchen tiles\nAlso answers: 1, 3\n\nGrey ones.';

test('the header reads the same however the words arrive', () => {
  for (let cut = 0; cut <= whole.length; cut++) {
    const early = readHeader(whole.slice(0, cut), false);
    if (early?.body) expect(whole.endsWith('Grey ones.') && 'Grey ones.'.startsWith(early.body)).toBe(true);
  }
  expect(readHeader(whole, true)).toEqual({ subject: 'Kitchen tiles', alsoAnswers: [1, 3], body: 'Grey ones.' });
});

test('an answer without a header is left alone', () => {
  expect(readHeader('Subjects vary.', false)?.body).toBe('Subjects vary.');
  expect(readHeader('No.', false)).toEqual({ subject: null, alsoAnswers: [], body: 'No.' });
  expect(readHeader('Su', false)).toBeNull();
  expect(readHeader('Su', true)?.body).toBe('Su');
});

test('a known subject without its label is still the header, and never the whole answer', () => {
  const known = ['Transit', 'Maple Preview'];
  const whole = 'Maple Preview\n\nIt was 250 ms.';
  for (let cut = 0; cut <= 'Maple Preview\n\n'.length; cut++) expect(readHeader(whole.slice(0, cut), false, known)).toBeNull();
  expect(readHeader(whole, false, known)).toEqual({ subject: 'Maple Preview', alsoAnswers: [], body: 'It was 250 ms.' });
  expect(readHeader('Transit', true, known)).toEqual({ subject: null, alsoAnswers: [], body: 'Transit' });
  expect(readHeader('Transit. You renamed it.', false, known)?.body).toBe('Transit. You renamed it.');
  expect(readHeader('Maple Preview opens fast.', false, known)?.body).toBe('Maple Preview opens fast.');
});
