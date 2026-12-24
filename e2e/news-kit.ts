/** What the days of things that come in share: a home of its own, a clock that is moved by hand, and the checks. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome, type Arrival, type Notice, type Plan } from '../core/src/index.ts';
import { CompatibleModel, type Effort } from '../core/src/model.ts';
import { instantOf, wallOf } from '../core/src/time.ts';

const TZ = 'America/New_York';
const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Long enough to be looked at, and long enough for what can wait to be told. */
export const SOON = 2 * MINUTE;
export const LATER = 2.5 * HOUR;

export const tomorrowAt = (hours: number) => instantOf((Math.floor(wallOf(Date.now(), TZ) / DAY) + 1) * DAY + hours * HOUR, TZ);

export function openDay(plans: Plan[]) {
  const [url, model] = process.argv.slice(2);
  if (!url || !model) throw new Error('Give the address of a provider and the name of a model.');
  const effort = process.env['EFFORT'] as Effort | undefined;
  const folder = mkdtempSync(join(tmpdir(), 'paper-aero-news-day-'));
  const sent: Notice[] = [];
  const home = openHome({
    folder,
    connect: ({ url, key }, name) => {
      const behind = new CompatibleModel(url, key ?? undefined, name, true);
      return { name, reply: (turns, tools, signal, onText, wanted) => behind.reply(turns, tools, signal, onText, effort ?? wanted) };
    },
    connections: [{ id: 'day', name: 'Day', url, key: process.env['MODEL_KEY'] ?? null, models: [model] }],
    notify: (notice) => void sent.push(notice),
    news: { plans: async () => plans },
  });
  home.notices.change({ quiet: null });

  const results: boolean[] = [];
  const check = (what: string, right: boolean) => {
    results.push(right);
    console.log(`${right ? '✓' : '✗'} ${what}`);
  };
  const say = async (text: string): Promise<string> => {
    const from = Date.now();
    const { id } = home.chat.say({ id: crypto.randomUUID(), text, files: [], tz: TZ });
    while (home.store.message(id)!.state === 'answering' && Date.now() - from < 120_000) await Bun.sleep(100);
    const answer = home.store.answerTo(id)?.text ?? '';
    console.log(`\nme: ${text}\n(${Math.round((Date.now() - from) / 1000)} s) ${answer || '(none)'}`);
    return answer;
  };
  const broughtUp = () => home.store.latest(100).filter(({ author, replyTo, worker }) => author === 'chat' && !replyTo && !worker);
  let last = 0;
  /** Lets time go by without waiting for it, and gives what was brought up. */
  const pass = async (ms: number): Promise<string> => {
    const from = Date.now();
    home.store.db.query('UPDATE arrivals SET came = came - ?, at = at - ? WHERE waits = 1').run(ms, ms);
    home.store.saveSetting('news looked at', '0');
    await home.news.idle();
    const judged = () => home.store.db.query("SELECT group_concat(sender || ': ' || coalesce(verdict, 'not looked at'), ', ') AS list FROM arrivals WHERE waits = 1").get() as { list: string | null };
    await home.news.look();
    const said = broughtUp().filter(({ ord }) => ord > last);
    last = Math.max(last, ...said.map(({ ord }) => ord));
    const text = said.map(({ subject, text }) => `[${subject}] ${text}`).join('\n');
    console.log(`(${Math.round((Date.now() - from) / 1000)} s, ${Math.round(ms / MINUTE)} minutes later) ${text || '(says nothing)'}\n  waiting: ${judged().list ?? 'nothing'}`);
    return text;
  };
  let count = 0;
  const comes = (source: string, from: string, text: string, more: Partial<Arrival> = {}) => {
    console.log(`\n${source}, ${from}: ${text}`);
    home.arrived([{ id: `n${++count}`, source, from, text, at: Date.now(), ...more }]);
  };
  return {
    home,
    check,
    say,
    pass,
    comes,
    /** Their phone showed them this one. */
    text: (from: string, words: string, more: Partial<Arrival> = {}) => comes('Messages', from, words, { known: true, thread: from, ...more }),
    replies: (thread: string, words: string) => comes('Messages', 'me', words, { thread, mine: true }),
    mail: (from: string, words: string, more: Partial<Arrival> = {}) => comes('Mail', from, words, more),
    close() {
      check('every message it brought up came with one notification', sent.filter(({ why }) => why === 'news').length === broughtUp().length);
      console.log(`\n${results.filter(Boolean).length}/${results.length}\nnotifications: ${sent.map(({ title }) => title).join(' | ')}`);
      home.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
