import { cleaned } from './web.ts';

const HOST = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/i;
const MOST_LINK = 500;

export function tidied(text: string, most: number): string {
  const words = cleaned(text).replace(/\s+/g, ' ').trim();
  return words.length > most ? `${words.slice(0, most - 1).trimEnd()}…` : words;
}

/** Messages are Markdown. This has every character stand for itself, and nothing in it turn into a link by itself. */
export function plain(text: string, most: number): string {
  return tidied(text, most)
    .replace(/[\\`*_[\]<>~|&@]/g, '\\$&')
    .replace(/:(?=\/\/)/g, '\\:')
    .replace(/(www)\./gi, '$1\\.')
    // An app may show what follows the first sentence by itself, so a list or a title could start at any word.
    .replace(/(?<=^|\s)(#+|\++|-+|=+)(?=\s|$)/g, '\\$1')
    .replace(/(?<=^|\s)(\d+)(?=[.)](?:\s|$))/g, '$1\\');
}

/** The text of something posted here, as it was before `plain`. */
export const unescaped = (text: string): string => text.replace(/\\([!-/:-@[-`{-~])/g, '$1');

/** A link that shows where it goes, or nothing when it isn't one to press. */
export function linkTo(link: string | undefined): string {
  if (!link || link.length > MOST_LINK || !URL.canParse(link)) return '';
  const url = new URL(link);
  if (url.protocol !== 'https:' || url.username || url.password || !HOST.test(url.hostname)) return '';
  // Left as they are, these would end the link early, or be read as another character.
  const goes = url.href.replaceAll('&', '&amp;').replace(/[()<>\\]/g, (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`);
  return `[${plain(url.host, MOST_LINK)}](${goes})`;
}
