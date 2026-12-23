import { describe, expect, test } from 'bun:test';
import { readyToSpeak, sentences, speakable } from './speakable';

describe('speakable', () => {
  test('keeps the words of links and drops their addresses', () => {
    expect(speakable('See [the docs](https://x.test/a) or https://y.test/b now.')).toBe(
      'See the docs or a link now.',
    );
  });

  test('leaves code and tables in the chat and says so', () => {
    const text = 'Run this:\n```sh\nrm -rf x\n```\n| a | b |\n|---|---|\nDone.';
    expect(speakable(text)).toBe("Run this:\nDone.\nThere's code in the chat.\nThere's a table in the chat.");
  });

  test('reads headings, lists and emphasis as plain words', () => {
    expect(speakable('## Plan\n- **first** step\n2. `second`')).toBe('Plan.\nfirst step\nsecond');
  });
});

describe('sentences', () => {
  test('splits on sentence ends and lines', () => {
    expect(sentences('One. Two? Three!\nFour')).toEqual(['One.', 'Two?', 'Three!', 'Four']);
  });

  test('drops pieces with no words', () => {
    expect(sentences('Hi.\n\n--\n')).toEqual(['Hi.']);
  });
});

describe('readyToSpeak', () => {
  test('holds back a sentence still being written', () => {
    expect(readyToSpeak('It is 3.5 degrees. The win', 0, false)).toEqual({
      said: ['It is 3.5 degrees.'],
      upTo: 19,
    });
  });

  test('carries on from where it got to', () => {
    const first = readyToSpeak('It is cold. The wi', 0, false);
    expect(first.said).toEqual(['It is cold.']);
    expect(readyToSpeak('It is cold. The wind is strong. And', first.upTo, false).said).toEqual([
      'The wind is strong.',
    ]);
  });

  test('speaks the rest once the answer is done', () => {
    expect(readyToSpeak('It is cold. The end', 12, true).said).toEqual(['The end']);
  });

  test('waits for a code block to close', () => {
    expect(readyToSpeak('Try:\n```\nx. y\n', 0, false).said).toEqual([]);
  });
});
