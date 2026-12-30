import { afterEach, expect, test } from 'bun:test';
import { Notices, type Notice, type Why } from '../src/notices.ts';
import { call, cleanUp, everything, folder, has, openWith } from './help.ts';

afterEach(cleanUp);

const at = (iso: string) => Date.parse(iso);

function setup(start = '2030-07-01T16:00Z') {
  const { store } = openWith(null);
  store.say({ id: crypto.randomUUID(), text: 'Hi', files: [], tz: 'America/New_York' });
  const clock = { now: at(start) };
  const sent: Notice[] = [];
  const seen: string[][] = [];
  const open = () => new Notices(store, (notice) => sent.push(notice), (places) => seen.push(places), () => clock.now);
  const notices = open();
  const tell = (why: Why, text = 'It’s all **booked** in [the list](https://a.example). More tomorrow.', subject = 'Trip to Rome') => notices.about(store.post({ place: 'main', author: 'chat', text, subject }), why);
  return { notices, store, clock, sent, seen, tell, open };
}

test('says what it is about in plain words, or keeps that to itself', () => {
  const { notices, sent, tell } = setup();
  tell('finished');
  expect(sent[0]).toMatchObject({ title: 'Trip to Rome', text: 'Finished: It’s all booked in the list.', place: 'main', why: 'finished' });
  notices.change({ details: false });
  tell('needs_you');
  expect(sent[1]).toMatchObject({ title: 'Paper Aero', text: 'A worker can’t go on without your answer.' });
});

test('says in one sentence what happened, whatever the message looks like', () => {
  const { notices, store, sent } = setup();
  const text = (words: string, why: Why, more: object = {}, brief?: string) => {
    notices.about(store.post({ place: 'main', author: 'chat', text: words, subject: 'Trip', ...more }), why, brief);
    return sent.at(-1)!.text;
  };
  expect(text('## Result\n\n- **Hotel**: booked for 5 May. \n- Train: none', 'finished', { tells: 'done' })).toBe('Finished: Hotel: booked for 5 May.');
  expect(text('Done. The hotel is booked until Sunday. Bring a passport.', 'finished')).toBe('Finished: Done. The hotel is booked until Sunday.');
  expect(text('I had to stop. The model can’t be reached. Try again.', 'finished', { tells: 'failed' })).toBe('I had to stop. The model can’t be reached.');
  expect(text('Which day suits you better? I can do both.', 'needs_you', { tells: 'asks' })).toBe('Needs your answer: Which day suits you better?');
  expect(text('Sam asked at 5:21 p.m. Friday whether you can come. No reply yet.', 'news')).toBe('Sam asked at 5:21 p.m. Friday whether you can come.');
  expect(text('- Practice moved.\n- Sam waits.', 'news', {}, 'Practice moved to 5, which clashes with your dentist.')).toBe('Practice moved to 5, which clashes with your dentist.');
  expect(text('Here is what I found:\n\n- Two trains leave before noon\n- One is full', 'news')).toBe('Here is what I found: Two trains leave before noon');
  const long = text('word '.repeat(80), 'news');
  expect(long.length).toBeLessThanOrEqual(151);
  expect(long).toEndWith('word…');
});

test('without details, still says what kind of thing it is', () => {
  const { notices, store, sent } = setup();
  notices.change({ details: false });
  notices.about(store.post({ place: 'main', author: 'chat', text: 'Secret', subject: 'Secret', because: 'Messages and Mail' }), 'news', 'Secret');
  notices.about(store.post({ place: 'main', author: 'chat', text: 'Secret', subject: 'Secret', tells: 'failed' }), 'finished');
  expect(sent.map(({ title, text }) => [title, text])).toEqual([
    ['Paper Aero', 'Something in your Messages and Mail may need you.'],
    ['Paper Aero', 'A worker had to stop.'],
  ]);
});

test('sends what they asked for', () => {
  const { notices, sent, tell } = setup();
  notices.change({ notify: 'needed' });
  (['news', 'finished', 'needs_you', 'set'] as const).forEach((why) => tell(why));
  expect(sent.map(({ why }) => why)).toEqual(['needs_you', 'set']);
  notices.change({ notify: 'none' });
  tell('needs_you');
  expect(sent).toHaveLength(2);
  expect(notices.change({ quiet: { from: '25:00', to: '07:00' } })).toBeNull();
  expect(notices.change({ notify: 'sometimes' })).toBeNull();
});

test('is silent while any window is in front, and a window that vanished stops counting', () => {
  const { notices, clock, sent, seen, tell } = setup();
  notices.looks('phone', ['main']);
  notices.looks('desk', []);
  notices.looks('phone', null);
  tell('finished');
  expect(sent).toHaveLength(0);
  expect(seen).toEqual([['main']]);
  clock.now += 91_000;
  tell('finished');
  expect(sent).toHaveLength(1);
});

test('holds all but what they set for a time until the quiet hours are over, then sends one', () => {
  const { notices, clock, sent, tell, open } = setup('2030-07-02T03:00Z');
  tell('finished', 'Done', 'Trip to Rome');
  tell('needs_you', 'Which one?', 'Kitchen');
  tell('set', 'Your timer is up.', 'Timer');
  expect(sent.map(({ title }) => title)).toEqual(['Timer']);
  notices.close();
  clock.now = at('2030-07-02T11:00Z');
  const again = open();
  again.resume();
  expect(sent[1]).toMatchObject({ title: 'While it was quiet', text: 'Trip to Rome, Kitchen', why: 'needs_you', place: 'main' });
  again.resume();
  expect(sent).toHaveLength(2);
});

test('forgets what it held once they have looked', () => {
  const { notices, clock, sent, tell } = setup('2030-07-02T03:00Z');
  tell('finished');
  notices.looks('phone', ['main']);
  clock.now = at('2030-07-02T11:00Z');
  notices.resume();
  expect(sent).toHaveLength(0);
});

test('knows the quiet hours on their clock, over midnight and not', () => {
  const { notices } = setup();
  expect(notices.afterQuiet(at('2030-07-02T01:59Z'))).toBe(at('2030-07-02T01:59Z'));
  expect(notices.afterQuiet(at('2030-07-02T02:00Z'))).toBe(at('2030-07-02T11:00Z'));
  expect(notices.afterQuiet(at('2030-07-02T10:59Z'))).toBe(at('2030-07-02T11:00Z'));
  notices.change({ quiet: { from: '13:00', to: '14:30' } });
  expect(notices.afterQuiet(at('2030-07-01T17:15Z'))).toBe(at('2030-07-01T18:30Z'));
  notices.change({ quiet: null });
  expect(notices.afterQuiet(at('2030-07-02T04:00Z'))).toBe(at('2030-07-02T04:00Z'));
});

test('a home lets them know about a worker’s question and report, and never about an answer', async () => {
  const sent: Notice[] = [];
  const model = everything(async (turns, say, _signal, tools) => {
    if (has(tools, 'hand_off') && turns.at(-1)!.role !== 'tool') return call('hand_off', { ask_first: '', title: 'Trip to Rome', task: 'Plan it', difficulty: 2 });
    if (has(tools, 'keep_notes')) return;
    say('All right.');
  });
  const home = openWith(model, folder(), { notify: (notice) => void sent.push(notice) });
  home.notices.change({ quiet: null, details: true });
  home.say('Plan a trip to Rome');
  await home.idle();
  const [worker] = home.workers.all();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ title: 'Trip to Rome', place: worker!.id, why: worker!.state === 'needs_you' ? 'needs_you' : 'finished' });
});

test('is changed over the wire, and only with something that makes sense', async () => {
  const home = openWith(null, folder(), { notify: () => {} });
  const ask = async (method: string, path: string, body?: object) => {
    const response = await home.handle(new Request(`http://home${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), path, { id: 'device', mayConnect: false });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  expect((await ask('GET', '/notices')).body).toMatchObject({ speaksUp: true, notify: 'all', canNotify: true, hasNews: false });
  expect((await ask('PUT', '/notices', { notify: 'needed', quiet: null })).body).toMatchObject({ notify: 'needed', quiet: null, details: true });
  expect((await ask('PUT', '/notices', { quiet: 'always' })).status).toBe(400);
  expect((await ask('PUT', '/looking', { window: crypto.randomUUID(), yes: true })).status).toBe(204);
  expect((await ask('PUT', '/looking', { window: crypto.randomUUID(), yes: true, places: ['main'] })).status).toBe(204);
  expect((await ask('PUT', '/looking', { window: crypto.randomUUID(), yes: true, places: ['nowhere'] })).status).toBeGreaterThanOrEqual(400);
  expect((await ask('PUT', '/looking', { window: 'x', yes: true })).status).toBe(400);
});
