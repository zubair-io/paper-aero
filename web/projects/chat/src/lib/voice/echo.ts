/** How much of what was heard has to match, so that one misheard word in four still counts. */
const ECHO_SHARE = 0.7;

/**
 * Whether what was heard is what was just spoken, coming back through the microphone. An echo keeps the
 * order of the words, while a request about them ("turn off the hall light") only borrows a few.
 */
export function soundsLike(heard: string[], spoken: string[]): boolean {
  if (!heard.length || !spoken.length) return false;
  return 1 - changesNeeded(heard, spoken) / heard.length >= ECHO_SHARE;
}

/** The fewest words to add, drop or swap to turn what was heard into some stretch of what was spoken. */
function changesNeeded(heard: string[], spoken: string[]): number {
  const start = new Array<number>(spoken.length + 1).fill(0);
  const last = heard.reduce((above, word) => {
    const row = [above[0]! + 1];
    spoken.forEach((other, i) => {
      row.push(Math.min(above[i]! + (word === other ? 0 : 1), above[i + 1]! + 1, row[i]! + 1));
    });
    return row;
  }, start);
  return Math.min(...last);
}
