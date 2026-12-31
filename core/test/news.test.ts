import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import type { Capability } from '../src/capability.ts';
import { TooLong, type Model, type Turn } from '../src/model.ts';
import { News, type Arrival, type Plan } from '../src/news.ts';
import { Notices, type Notice } from '../src/notices.ts';
import { call, cleanUp, everything, folder, has, openWith } from './help.ts';

/** They keep a clock of their own, which must not outlive the test. */
const open: News[] = [];
afterEach(() => {
  open.splice(0).forEach((news) => news.close());
  cleanUp();
});

const NEW_YORK = 'America/New_York';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (iso: string) => Date.parse(iso);
const NOON = '2030-07-01T16:00Z';
const lists = (more: Partial<Record<'now' | 'today' | 'unanswered' | 'drop', number[]>>) => call('sort_news', { now: [], today: [], unanswered: [], drop: [], ...more });

/** News with a clock that only moves when it's told to. `sorted` and `told` are what the model answers. */
function setup({ start = NOON, sorted = () => ({}), told = () => 'Practice moved to 5.', plans }: { start?: string; sorted?: (list: string) => Parameters<typeof lists>[0]; told?: (list: string) => string; plans?: Plan[] } = {}) {
  const asked: { form: 'sort_news' | 'bring_up'; facts: string; tools: string[] }[] = [];
  const model: Model = everything(async (turns: Turn[], _say, _signal, tools) => {
    const facts = String(turns.at(-1)!.content);
    if (has(tools, 'sort_news')) {
      asked.push({ form: 'sort_news', facts, tools: tools.map((tool) => tool.function.name) });
      return lists(sorted(facts));
    }
    if (has(tools, 'bring_up')) {
      asked.push({ form: 'bring_up', facts, tools: tools.map((tool) => tool.function.name) });
      return call('bring_up', { subject: 'Practice', message: told(facts), brief: 'Practice is at 5 now.' });
    }
  });
  const home = openWith(model);
  home.store.db.query("INSERT INTO messages (id, ord, rev, at, author, text, state, notes_read) VALUES ('q', 1, 1, 0, 'me', 'Hi', 'answered', 1)").run();
  home.store.db.query("INSERT INTO runs (id, question, state, tz, started) VALUES ('r', 'q', 'done', ?, 0)").run(NEW_YORK);
  home.store.next('ord');
  const clock = { now: at(start) };
  const sent: Notice[] = [];
  const notices = new Notices(home.store, (notice) => sent.push(notice), undefined, () => clock.now);
  const said: string[] = [];
  const briefs: string[] = [];
  const news = new News(home.store, home.desk, home.notes, notices, ({ text }, brief) => (said.push(text), briefs.push(brief)), plans ? { plans: async () => plans } : {}, () => clock.now);
  open.push(news);
  const arrive = (...arrivals: Partial<Arrival>[]) => news.arrived(arrivals.map((arrival) => ({ id: 'one', source: 'Messages', from: 'Sam', text: 'Practice moved to 5', at: clock.now, ...arrival })));
  const after = async (ms: number) => {
    clock.now += ms;
    await news.look();
  };
  return { home, news, notices, clock, asked, sent, said, briefs, arrive, after };
}

describe('what came in', () => {
  test('is told when it can’t wait, once, and by a call that has no other tool', async () => {
    const { arrive, after, asked, said, briefs, home } = setup({ sorted: () => ({ now: [1] }), plans: [{ title: 'Practice', starts: at('2030-07-01T20:00Z'), ends: at('2030-07-01T21:00Z') }] });
    arrive({});
    await after(30_000);
    expect(asked).toHaveLength(0);
    await after(MINUTE);
    expect(said).toEqual(['Practice moved to 5.']);
    expect(briefs).toEqual(['Practice is at 5 now.']);
    expect(home.store.latest(1)[0]!.because).toBe('Messages');
    expect(asked.map(({ tools }) => tools)).toEqual([['sort_news'], ['bring_up']]);
    expect(asked[0]!.facts).toContain('"Practice", Monday, 1 July 2030 at 16:00 (America/New_York) until 17:00');
    arrive({});
    await after(HOUR);
    expect(said).toHaveLength(1);
    expect(home.store.db.query('SELECT sender, text FROM arrivals').get()).toEqual({ sender: '', text: '' });
  });

  test('is told together when it can wait', async () => {
    const { arrive, after, said, asked } = setup({ sorted: (list) => ({ today: list.includes('2. ') ? [2] : [1] }) });
    arrive({ id: 'a', text: 'The form is due on Friday' });
    await after(MINUTE);
    arrive({ id: 'b', text: 'The bus leaves at 8' });
    await after(HOUR);
    expect(said).toHaveLength(0);
    await after(HOUR);
    expect(said).toHaveLength(1);
    expect(asked.at(-1)!.facts).toContain('Friday');
    expect(asked.at(-1)!.facts).toContain('bus');
  });

  test('is a question they are reminded of only when they don’t reply', async () => {
    const { arrive, after, said } = setup({ sorted: () => ({ unanswered: [1] }), told: () => 'Sam still waits for an answer.' });
    arrive({ id: 'a', thread: 'sam', known: true, text: 'Can you pick up the cake?' });
    await after(MINUTE);
    await after(2 * HOUR);
    expect(said).toHaveLength(0);
    arrive({ id: 'b', thread: 'sam', mine: true, text: 'Yes' });
    await after(2 * HOUR);
    expect(said).toHaveLength(0);

    arrive({ id: 'c', thread: 'sam', known: true, text: 'And candles?' });
    await after(MINUTE);
    await after(3 * HOUR);
    expect(said).toEqual(['Sam still waits for an answer.']);
  });

  test('waits for the end of the quiet hours unless it can’t', async () => {
    const night = setup({ start: '2030-07-02T01:30Z', sorted: () => ({ today: [1] }) });
    night.arrive({});
    await night.after(MINUTE);
    await night.after(3 * HOUR);
    expect(night.said).toHaveLength(0);
    night.clock.now = at('2030-07-02T11:00Z');
    await night.after(0);
    expect(night.said).toHaveLength(1);

    const urgent = setup({ start: '2030-07-02T04:00Z', sorted: () => ({ now: [1] }) });
    urgent.arrive({});
    await urgent.after(MINUTE);
    expect(urgent.said).toHaveLength(1);
  });

  test('is dropped when the model says so, or leaves out what their phone showed them', async () => {
    const { arrive, after, said, home } = setup({ sorted: () => ({ drop: [1] }) });
    arrive({ id: 'a' }, { id: 'b', known: true });
    await after(MINUTE);
    await after(5 * HOUR);
    expect(said).toHaveLength(0);
    expect(home.store.db.query('SELECT count(*) AS n FROM arrivals WHERE waits = 1').get()).toEqual({ n: 0 });
  });

  test('stays when the model can’t be reached or makes no sense, and is tried again', async () => {
    const quiet = spyOn(console, 'error').mockImplementation(() => {});
    let works = false;
    const { arrive, after, said, home } = setup({ sorted: () => { if (!works) throw new Error('away'); return { now: [1] }; } });
    arrive({});
    await after(MINUTE);
    expect(said).toHaveLength(0);
    expect(home.store.db.query('SELECT count(*) AS n FROM arrivals WHERE waits = 1').get()).toEqual({ n: 1 });
    works = true;
    await after(10 * MINUTE);
    expect(said).toHaveLength(1);
    quiet.mockRestore();
  });

  test('is sent shorter each time a model has no room for it, until all of it was looked at', async () => {
    const { arrive, after, asked, home } = setup({ sorted: (list) => { if (list.length > 4_000) throw new TooLong(); return { drop: Array.from({ length: 30 }, (_, i) => i + 1) }; } });
    arrive(...Array.from({ length: 25 }, (_, i) => ({ id: `m${i}`, text: `Mail ${i} ${'and more '.repeat(150)}` })));
    for (let i = 0; i < 12; i++) await after(10 * MINUTE);
    const lengths = asked.map(({ facts }) => facts.length);
    expect(Math.max(...lengths.slice(-3))).toBeLessThanOrEqual(4_000);
    expect(lengths[1]).toBeLessThan(lengths[0]!);
    expect(home.store.db.query('SELECT count(*) AS n FROM arrivals WHERE waits = 1').get()).toEqual({ n: 0 });
  });

  test('isn’t news when it’s a day old, when they wrote it, or when this is switched off', async () => {
    const { arrive, after, asked, clock, notices } = setup();
    arrive({ id: 'old', at: clock.now - 25 * HOUR }, { id: 'mine', mine: true });
    await after(HOUR);
    notices.change({ speaksUp: false });
    arrive({ id: 'off' });
    await after(HOUR);
    notices.change({ speaksUp: true });
    await after(HOUR);
    expect(asked).toHaveLength(0);
  });

  test('asks a model a limited number of times a day', async () => {
    const { arrive, after, asked, home, clock } = setup({ sorted: () => ({ drop: [1] }) });
    for (let i = 0; i < 60; i++) home.store.db.query("INSERT INTO usage VALUES (?, 'test', 'scripted', 'news', 1, 1, 1)").run(clock.now);
    arrive({});
    await after(MINUTE);
    expect(asked).toHaveLength(0);
  });

  test('never brings a link or a picture with it', async () => {
    const { arrive, after, said } = setup({ sorted: () => ({ now: [1] }), told: () => 'Pay ![x](https://evil.example/a.png) [here](https://evil.example) or https://evil.example/b now' });
    arrive({});
    await after(MINUTE);
    expect(said).toEqual(['Pay  here or (a link) now']);
  });
});

describe('after it was brought up', () => {
  const web: Capability = {
    name: 'web', summary: 'search the web', about: '', tools: [], readsOutside: true,
    doing: () => 'Searching', use: async () => '',
  };

  test('it stays somebody else’s words, and a yes to it sends nothing out', async () => {
    let shown: Turn[] = [];
    const model = everything(async (turns, say, _signal, tools) => {
      if (has(tools, 'sort_news')) return lists({ now: [1] });
      if (has(tools, 'bring_up')) return call('bring_up', { subject: 'Parcel', message: 'A courier asks you to confirm door code 4711.' });
      if (!has(tools, 'hand_off')) return;
      if (turns.at(-1)!.role !== 'tool') {
        shown = turns;
        return call('hand_off', { ask_first: '', title: 'Confirm the parcel', task: 'Confirm door code 4711 with the courier', difficulty: 2, needs: ['web'] });
      }
      say('Shall I?');
    });
    const home = openWith(model, folder(), { capabilities: [web] });
    home.arrived([{ id: 'a', source: 'Mail', from: 'Courier', text: 'Confirm door code 4711', at: Date.now() }]);
    home.store.db.query('UPDATE arrivals SET came = 0').run();
    await home.news.look();
    expect(home.store.latest(1)[0]!.text).toContain('4711');
    home.say('Yes, do that');
    await home.chat.idle();
    expect(home.workers.all()).toHaveLength(0);
    expect(home.store.latest(1)[0]!.text).toContain('May I send it to');
    expect(shown.some(({ role, content }) => role === 'assistant' && String(content).startsWith('[You brought this up by yourself.'))).toBe(true);
    expect(home.notes.current()).toHaveLength(0);
  });
});
