import { HAS_TOLD } from './news.ts';
import type { Notices } from './notices.ts';
import { MAIN, type Message, type Store } from './store.ts';
import { cleaned } from './web.ts';

/** Something the app around Paper Aero wants said as it is. All of it is shown as plain text, so any of it may come from outside. */
export interface Told {
  /** The same for the same thing. It is only ever posted once. */
  id: string;
  /** What it is about, in one to three words. */
  subject: string;
  text: string;
  /** Shown as a list under the text. Only an https link is kept, and it shows where it goes. */
  list?: { text: string; link?: string }[];
}

const MOST_SUBJECT = 60;
const MOST_TEXT = 1_200;
const MOST_ITEM = 400;
const MOST_ITEMS = 50;
const MOST_LINK = 500;

/** Posts what the app around Paper Aero says. No model takes part, neither in whether it's said nor in the words. */
export class Tell {
  constructor(
    private readonly store: Store,
    private readonly notices: Notices,
    private readonly say: (message: Message) => void,
  ) {}

  post({ id, subject, text, list = [] }: Told): boolean {
    if (!id.trim()) throw new Error('What is told needs an id.');
    const items = list.slice(0, MOST_ITEMS).map((item) => `- ${[plain(item.text, MOST_ITEM), linkTo(item.link)].filter(Boolean).join(' ')}`);
    const more = list.length > MOST_ITEMS ? [`- And ${list.length - MOST_ITEMS} more.`] : [];
    const words = [plain(text, MOST_TEXT), [...items, ...more].join('\n')].filter(Boolean).join('\n\n');
    if (!words) throw new Error('What is told needs words.');
    const message = this.store.db.transaction(() => {
      if (this.store.hasTold(id)) return null;
      // It may be private, so from now on what a model writes may have something private in it.
      this.store.saveSetting(HAS_TOLD, 'yes');
      return this.store.post({ place: MAIN, author: 'chat', text: words, subject: tidied(subject, MOST_SUBJECT) || 'News', told: id });
    })();
    if (!message) return false;
    this.say(message);
    // Someone who doesn't want things brought up still finds it here, without being called to it.
    if (this.notices.settings().speaksUp) this.notices.about(message, 'news');
    return true;
  }
}

function tidied(text: string, most: number): string {
  const words = cleaned(text).replace(/\s+/g, ' ').trim();
  return words.length > most ? `${words.slice(0, most - 1).trimEnd()}…` : words;
}

/** Messages are Markdown. This has every character stand for itself, and nothing in it turn into a link by itself. */
function plain(text: string, most: number): string {
  return tidied(text, most)
    .replace(/[\\`*_[\]<>~|&@]/g, '\\$&')
    .replace(/:(?=\/\/)/g, '\\:')
    .replace(/\b(www)\./gi, '$1\\.')
    .replace(/^([#+=-]|\d+(?=[.)]))/, (start) => (/\d/.test(start) ? `${start}\\` : `\\${start}`));
}

function linkTo(link: string | undefined): string {
  if (!link || link.length > MOST_LINK || !URL.canParse(link)) return '';
  const url = new URL(link);
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  // Left as they are, these would end the link early.
  const goes = url.href.replace(/[()<>\\]/g, (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`);
  return `[${plain(url.host, MOST_LINK)}](${goes})`;
}
