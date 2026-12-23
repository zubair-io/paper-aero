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
