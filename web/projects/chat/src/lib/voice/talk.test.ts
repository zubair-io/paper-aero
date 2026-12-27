import { describe, expect, test } from 'bun:test';
import { Talk, type Heard, type Pace, type Reply, type Talker, type TalkState } from './talk';
import type { Voice, VoiceEvents } from './voice';

class FakeVoice implements Voice {
  events!: VoiceEvents;
  queue: string[] = [];
  hushes = 0;
  pauses = 0;
  resumes = 0;
  ended = false;

  async begin(events: VoiceEvents): Promise<void> {
    this.events = events;
    events.ready();
  }
  say(sentence: string): void {
    this.queue.push(sentence);
  }
  hush(): void {
    this.hushes++;
    this.queue = [];
  }
  muted = false;
  mute(isMuted: boolean): void {
    this.muted = isMuted;
  }
  end(): void {
    this.ended = true;
  }
  pause(): void {
    this.pauses++;
  }
  resume(): void {
    this.resumes++;
  }
  /** Plays the next sentence to the end. */
  finishOne(): void {
    const sentence = this.queue.shift();
    if (sentence) this.events.said(sentence);
    if (!this.queue.length) this.events.quiet();
  }
}

/** Long enough that a test which isn't about waiting never sees it. */
const NEVER = 60_000;

function setUp(pace: Partial<Pace> = {}, status?: Talker['status']) {
  const voice = new FakeVoice();
  const sent: string[] = [];
  const heards: (Heard | undefined)[] = [];
  const replies = new Map<string, Reply>();
  const states: TalkState[] = [];
  const talk = new Talk(
    voice,
    {
      send: async (text, heard) => {
        sent.push(text);
        heards.push(heard);
        return `q${sent.length}`;
      },
      reply: (id) => replies.get(id) ?? null,
      status,
    },
    (state) => states.push(state),
    { acknowledge: NEVER, still: NEVER, gap: 0, ...pace },
  );
  const answer = (id: string, text: string, done = false) => {
    replies.set(id, { id: `a-${id}`, text, done, failed: false });
    talk.refresh();
  };
  const say = async (text: string) => {
    voice.events.speechStarted();
    voice.events.heard(text);
    await Bun.sleep(0);
  };
  return { voice, sent, heards, talk, answer, say };
}

describe('Talk', () => {
  test('sends what it hears and speaks the answer a sentence at a time', async () => {
    const { voice, sent, talk, answer, say } = setUp();
    await talk.begin();
    expect(talk.now.mood).toBe('listening');
    await say('What is the weather?');
    expect(sent).toEqual(['What is the weather?']);
    expect(talk.now.mood).toBe('thinking');
    answer('q1', 'It is cold. Wind');
    expect(voice.queue).toEqual(['It is cold.']);
    expect(talk.now.mood).toBe('speaking');
    answer('q1', 'It is cold. Windy too.', true);
    expect(voice.queue).toEqual(['It is cold.', 'Windy too.']);
    voice.finishOne();
    voice.finishOne();
    expect(talk.now.mood).toBe('listening');
  });

  test('stops speaking when talked over and sends the correction', async () => {
    const { voice, sent, talk, answer, say } = setUp();
    await talk.begin();
    await say('Book dinner for four.');
    answer('q1', 'Booking dinner for four at seven. I will');
    const before = voice.hushes;
    voice.events.speechStarted();
    voice.events.speechHeld();
    expect(voice.hushes).toBe(before + 1);
    expect(voice.queue).toEqual([]);
    voice.events.heard('No, make it five.');
    await Bun.sleep(0);
    expect(sent).toEqual(['Book dinner for four.', 'No, make it five.']);
    answer('q1', 'Booking dinner for four at seven. I will call. More words.', true);
    expect(voice.queue).toEqual([]);
  });

  test('says how much of the answer was heard when it was talked over', async () => {
    const { voice, heards, talk, answer, say } = setUp();
    await talk.begin();
    await say('What trains go to Leeds?');
    const first = 'The 9:10 goes direct. ';
    answer('q1', first);
    answer('q1', `${first}The 9:40 changes at York. `);
    voice.finishOne();
    voice.events.speechStarted();
    voice.events.speechHeld();
    voice.events.heard('Is the first one cheaper?');
    await Bun.sleep(0);
    expect(heards).toEqual([undefined, { message: 'a-q1', upTo: first.length }]);
  });

  test('says nothing about hearing when the answer was read out in full', async () => {
    const { voice, heards, talk, answer, say } = setUp();
    await talk.begin();
    await say('Is it raining?');
    answer('q1', 'No, it is dry.', true);
    voice.finishOne();
    await Bun.sleep(1600);
    await say('Good, thanks.');
    expect(heards).toEqual([undefined, undefined]);
  });

  test('carries on after an "mm-hmm" that cut it off', async () => {
    const { voice, sent, talk, answer, say } = setUp();
    await talk.begin();
    await say('Tell me about trains.');
    answer('q1', 'Trains run on rails. They are fast.', true);
    voice.events.speechStarted();
    voice.events.speechHeld();
    voice.events.heard('Mm-hmm.');
    expect(sent).toEqual(['Tell me about trains.']);
    expect(voice.queue).toEqual(['Trains run on rails.', 'They are fast.']);
    expect(talk.now.mood).toBe('speaking');
  });

  test('ignores its own words coming back through the microphone', async () => {
    const { voice, sent, talk, answer, say } = setUp();
    await talk.begin();
    await say('Tell me about trains.');
    answer('q1', 'Trains run on rails. They are fast.', true);
    voice.events.speechStarted();
    voice.events.heard('trains run on rails');
    expect(sent).toEqual(['Tell me about trains.']);
    expect(voice.queue.length).toBe(2);
  });

  test('takes a request made of words it just said, over the answer and right after it', async () => {
    const { voice, sent, talk, answer, say } = setUp();
    await talk.begin();
    await say('Which lights are on?');
    answer('q1', 'The kitchen light is on. So is the hall.', true);
    await say('Turn off the hall light');
    answer('q2', 'The hall light is off.', true);
    voice.finishOne();
    await say('Turn the hall light back on');
    expect(sent).toEqual(['Which lights are on?', 'Turn off the hall light', 'Turn the hall light back on']);
  });

  test('takes the same words as a real reply once it has been quiet a while', async () => {
    const { voice, sent, talk, answer, say } = setUp();
    await talk.begin();
    await say('Do you like tea?');
    answer('q1', 'Do you want tea?', true);
    voice.finishOne();
    await Bun.sleep(1600);
    await say('yes I want tea');
    expect(sent).toEqual(['Do you like tea?', 'yes I want tea']);
  });

  test('"stop" only stops the speaking', async () => {
    const { voice, sent, talk, answer, say } = setUp();
    await talk.begin();
    await say('Read me the news.');
    answer('q1', 'First story. Second story.', true);
    await say('Stop.');
    expect(sent).toEqual(['Read me the news.']);
    expect(voice.queue).toEqual([]);
    expect(talk.now.mood).toBe('listening');
  });

  test('says when the answer failed', async () => {
    const { voice, talk, say } = setUp();
    await talk.begin();
    await say('Hello there.');
    const replies = (talk as unknown as { talker: { reply: (id: string) => Reply | null } }).talker;
    replies.reply = () => ({ id: 'a', text: '', done: true, failed: true });
    talk.refresh();
    expect(voice.queue).toEqual(["That didn't work. The chat says why."]);
  });

  test('tells about a worker waiting for a yes, and goes back to listening', async () => {
    const { voice, talk, sent } = setUp();
    await talk.begin();
    talk.tell(() => 'Worker 2 needs a yes. It’s on the screen.');
    expect(voice.queue).toEqual(['Worker 2 needs a yes. It’s on the screen.']);
    expect(talk.now.mood).toBe('speaking');
    voice.finishOne();
    expect(talk.now.mood).toBe('listening');
    expect(sent).toEqual([]);
  });

  test('says at once that it is looking, then once that it is still going, then the answer', async () => {
    const { voice, talk, answer, say } = setUp({ acknowledge: 5, still: 10 });
    await talk.begin();
    await say('When is my dentist appointment?');
    expect(voice.queue).toEqual([]);
    await Bun.sleep(15);
    expect(voice.queue.length).toBe(1);
    voice.finishOne();
    expect(talk.now.mood).toBe('thinking');
    await Bun.sleep(25);
    expect(voice.queue).toEqual(['Still thinking about it.']);
    voice.finishOne();
    await Bun.sleep(25);
    expect(voice.queue).toEqual([]);
    answer('q1', 'Tomorrow at two.', true);
    expect(voice.queue).toEqual(['Tomorrow at two.']);
  });

  test('a quick answer comes without anything before it', async () => {
    const { voice, talk, answer, say } = setUp({ acknowledge: 20, still: 20 });
    await talk.begin();
    await say('When is my dentist appointment?');
    answer('q1', 'Tomorrow at two.', true);
    await Bun.sleep(50);
    expect(voice.queue).toEqual(['Tomorrow at two.']);
  });

  test('cutting in on "let me look" does not count as hearing part of an answer', async () => {
    const { voice, heards, talk, say } = setUp({ acknowledge: 1 });
    await talk.begin();
    await say('When is my dentist appointment?');
    await Bun.sleep(10);
    voice.events.speechStarted();
    voice.events.speechHeld();
    voice.events.heard('I mean the one in March.');
    await Bun.sleep(0);
    expect(heards).toEqual([undefined, undefined]);
  });

  test('says how the work goes and leaves the answer coming', async () => {
    const { voice, sent, talk, answer, say } = setUp({}, (text) =>
      text.startsWith('How') ? 'Two parts are done.' : null,
    );
    await talk.begin();
    await say('Find me a hotel in Paris.');
    await say('How is it going?');
    expect(sent).toEqual(['Find me a hotel in Paris.']);
    expect(voice.queue).toEqual(['Two parts are done.']);
    voice.finishOne();
    expect(talk.now.mood).toBe('thinking');
    answer('q1', 'I found three.', true);
    expect(voice.queue).toEqual(['I found three.']);
  });

  test('says how the work goes in the middle of an answer, then goes on with it', async () => {
    const { voice, sent, talk, answer, say } = setUp({}, () => null);
    await talk.begin();
    await say('Tell me about trains.');
    answer('q1', 'Trains run on rails. They are fast.', true);
    voice.finishOne();
    (talk as unknown as { talker: Talker }).talker.status = () => 'Two parts are done.';
    voice.events.speechStarted();
    voice.events.speechHeld();
    voice.events.heard('How is it going?');
    expect(voice.queue).toEqual(['Two parts are done.', 'They are fast.']);
    expect(sent).toEqual(['Tell me about trains.']);
  });

  test('reads out an answer that came by itself, and says how much of it was heard', async () => {
    const { voice, heards, talk, answer, say } = setUp();
    await talk.begin();
    await say('Which lights are on?');
    answer('q1', 'Let me look that up.', true);
    const text = 'The kitchen light is on. So is the hall.';
    talk.tell(() => 'Paris is finished.');
    talk.tell(() => ({ message: 'result', text }));
    talk.tell(() => ({ message: 'other', text: 'It is nine.' }));
    voice.finishOne();
    await Bun.sleep(5);
    expect(voice.queue).toEqual(['Paris is finished.']);
    voice.finishOne();
    await Bun.sleep(5);
    expect(voice.queue).toEqual(['The kitchen light is on.', 'So is the hall.']);
    voice.finishOne();
    expect(talk.now.read['result']).toEqual({
      begun: ['The kitchen light is on.', 'So is the hall.'],
      state: 'reading',
    });
    voice.finishOne();
    expect(talk.now.read['result']!.state).toBe('done');
    await Bun.sleep(5);
    expect(voice.queue).toEqual(['It is nine.']);
    voice.events.speechStarted();
    voice.events.speechHeld();
    voice.events.heard('What about tomorrow?');
    await Bun.sleep(0);
    expect(heards.at(-1)).toEqual({ message: 'other', upTo: 0 });
    expect(talk.now.read['other']!.state).toBe('cut');
    answer('q2', 'It rains.', true);
    expect(voice.queue).toEqual(['It rains.']);
  });

  test('news waits until nobody is speaking, and is dropped when it is no longer true', async () => {
    const { voice, talk, answer, say } = setUp({ gap: 10 });
    await talk.begin();
    await say('Tell me about trains.');
    let waiting: string | null = 'Photos is waiting for you.';
    talk.tell(() => 'Paris is finished.');
    talk.tell(() => waiting);
    answer('q1', 'They are fast.', true);
    expect(voice.queue).toEqual(['They are fast.']);
    voice.finishOne();
    voice.events.speechStarted();
    await Bun.sleep(20);
    expect(voice.queue).toEqual([]);
    waiting = null;
    voice.events.heard('');
    await Bun.sleep(20);
    expect(voice.queue).toEqual(['Paris is finished.']);
  });

  test('an answer that arrives while someone is speaking waits for them', async () => {
    const { voice, talk, answer, say } = setUp();
    await talk.begin();
    await say('Tell me about trains.');
    voice.events.speechStarted();
    answer('q1', 'They are fast.', true);
    expect(voice.queue).toEqual([]);
    voice.events.heard('Mm.');
    expect(voice.queue).toEqual(['They are fast.']);
  });

  test('holds its breath at the first sound, and goes on when it was nothing', async () => {
    const { voice, talk, answer, say } = setUp();
    await talk.begin();
    await say('Tell me about trains.');
    answer('q1', 'Trains run on rails. They are fast.', true);
    voice.events.speechStarted();
    expect([voice.pauses, voice.resumes]).toEqual([1, 0]);
    voice.events.speechPassed();
    expect([voice.pauses, voice.resumes]).toEqual([1, 1]);
    voice.events.heard('');
    expect([voice.pauses, voice.resumes]).toEqual([1, 1]);
    expect(voice.queue.length).toBe(2);
  });

  test('stops holding its breath when it keeps hearing itself', async () => {
    const { voice, talk, answer, say } = setUp();
    await talk.begin();
    await say('Tell me about trains.');
    answer('q1', 'Trains run on rails. They are fast.', true);
    for (let i = 0; i < 4; i++) {
      voice.events.speechStarted();
      voice.events.heard('trains run on rails');
    }
    expect([voice.pauses, voice.resumes]).toEqual([2, 2]);
    await say('And what about planes?');
    answer('q2', 'Planes fly. They are faster.', true);
    voice.events.speechStarted();
    expect(voice.pauses).toBe(3);
  });

  test('"yes" answers a question it just asked, and is only a nod otherwise', async () => {
    const { voice, sent, talk, answer, say } = setUp();
    await talk.begin();
    await say('Is the dentist tomorrow?');
    answer('q1', 'Yes, at two. Shall I draft a reply?', true);
    await say('Yeah.');
    expect(sent.length).toBe(1);
    voice.finishOne();
    voice.finishOne();
    await say('Yes.');
    expect(sent).toEqual(['Is the dentist tomorrow?', 'Yes.']);
  });

  test('a problem opening the microphone ends it with the reason', async () => {
    const voice = new FakeVoice();
    voice.begin = async () => {
      throw new Error('Microphone blocked.');
    };
    const talk = new Talk(voice, { send: async () => 'x', reply: () => null }, () => undefined);
    await talk.begin();
    expect(talk.now).toMatchObject({ mood: 'off', problem: 'Microphone blocked.' });
  });
});

test('shows how far the voice is only while it waits for it', async () => {
  const voice = new FakeVoice();
  voice.begin = async (events) => void (voice.events = events);
  const talk = new Talk(voice, { send: async () => 'q', reply: () => null }, () => undefined);
  await talk.begin();
  voice.events.voiceArriving(0.25);
  expect(talk.now).toMatchObject({ mood: 'waking', voiceShare: 0.25 });
  voice.events.ready();
  voice.events.voiceArriving(0.5);
  expect(talk.now).toMatchObject({ mood: 'listening', voiceShare: null });
});

test('sends nothing that was said before it was ready', async () => {
  const voice = new FakeVoice();
  voice.begin = async (events) => void (voice.events = events);
  const sent: string[] = [];
  const send = async (text: string) => (sent.push(text), 'q');
  const talk = new Talk(voice, { send, reply: () => null }, () => undefined);
  await talk.begin();
  voice.events.voiceArriving(0.25);
  voice.events.speechStarted();
  voice.events.speechHeld();
  voice.events.heard('Pass me the salt.');
  expect(talk.now).toMatchObject({ mood: 'waking', voiceShare: 0.25 });
  expect(sent).toEqual([]);
  voice.events.ready();
  voice.events.heard('What is on today?');
  expect(sent).toEqual(['What is on today?']);
  talk.end();
});

describe('Paused', () => {
  test('goes quiet at once, and goes on from the start of the sentence it was in', async () => {
    const { voice, talk, answer, say } = setUp();
    await talk.begin();
    await say('What trains go to Leeds?');
    answer('q1', 'The 9:10 goes direct. The 9:40 changes at York. ');
    voice.finishOne();
    talk.pause();
    expect(voice.queue).toEqual([]);
    expect(talk.now).toMatchObject({
      mood: 'listening',
      isPaused: true,
      saying: 'The 9:40 changes at York.',
    });
    answer('q1', 'The 9:10 goes direct. The 9:40 changes at York. Both are on time.', true);
    expect(voice.queue).toEqual([]);
    expect(talk.now).toMatchObject({ saying: 'The 9:40 changes at York.' });
    talk.goOn();
    expect(voice.queue).toEqual(['The 9:40 changes at York.', 'Both are on time.']);
    expect(talk.now).toMatchObject({ mood: 'speaking', isPaused: false });
  });

  test('still hears you, who could read the rest, and stays quiet about the next answer too', async () => {
    const { voice, heards, talk, answer, say } = setUp();
    await talk.begin();
    await say('What trains go to Leeds?');
    answer('q1', 'The 9:10 goes direct. The 9:40 changes at York. ');
    voice.finishOne();
    talk.pause();
    await say('Which one is cheaper?');
    expect(heards).toEqual([undefined, undefined]);
    expect(talk.now.mood).toBe('thinking');
    answer('q2', 'The later one.', true);
    expect(voice.queue).toEqual([]);
    expect(talk.now).toMatchObject({ mood: 'listening', saying: 'The later one.' });
    talk.goOn();
    expect(voice.queue).toEqual(['The later one.']);
  });

  test('keeps what is left when a cough comes in, or when paused while someone speaks', async () => {
    const { voice, talk, answer, say } = setUp();
    await talk.begin();
    await say('Is it raining?');
    answer('q1', 'No, it is dry.', true);
    voice.events.speechStarted();
    talk.pause();
    voice.events.speechPassed();
    voice.events.heard('');
    await Bun.sleep(0);
    expect(voice.queue).toEqual([]);
    expect(talk.now).toMatchObject({ mood: 'listening', saying: 'No, it is dry.' });
    talk.goOn();
    expect(voice.queue).toEqual(['No, it is dry.']);
  });

  test('sends none of its own words when they were still being heard', async () => {
    const { voice, sent, talk, answer, say } = setUp();
    await talk.begin();
    await say('What trains go to Leeds?');
    answer('q1', 'The 9:10 goes direct.', true);
    const { now } = Date;
    try {
      voice.events.speechStarted();
      talk.pause();
      voice.events.speechHeld();
      Date.now = () => now() + 2600;
      voice.events.heard('the 9:10 goes direct');
      await Bun.sleep(0);
    } finally {
      Date.now = now;
    }
    expect(sent).toEqual(['What trains go to Leeds?']);
    expect(talk.now).toMatchObject({ mood: 'listening', saying: 'The 9:10 goes direct.' });
  });

  test('goes on with the answer, without how it was going before that came', async () => {
    const { voice, talk, answer, say } = setUp();
    await talk.begin();
    await say('What trains go to Leeds?');
    talk.pause();
    await say('How is it going?');
    answer('q1', 'The 9:10 goes direct.', true);
    talk.goOn();
    expect(voice.queue).toEqual(['The 9:10 goes direct.']);
  });

  test('fills no silence and tells no news until it goes on', async () => {
    const { voice, talk, answer, say } = setUp({ acknowledge: 5, still: 5 });
    await talk.begin();
    talk.pause();
    await say('Can you look at the viewer?');
    await Bun.sleep(30);
    talk.tell(() => 'The viewer is done.');
    expect(voice.queue).toEqual([]);
    answer('q1', 'It works.', true);
    talk.goOn();
    expect(voice.queue).toEqual(['It works.']);
    voice.finishOne();
    await Bun.sleep(5);
    expect(voice.queue).toEqual(['The viewer is done.']);
    talk.end();
  });
});

test('muting reaches the microphone, leaves the voice alone, and is over with the talk', async () => {
  const { voice, talk, answer, say } = setUp();
  await talk.begin();
  await say('Is it raining?');
  answer('q1', 'No, it is dry.', true);
  talk.mute(true);
  expect(voice.muted).toBe(true);
  expect(voice.queue).toEqual(['No, it is dry.']);
  expect(talk.now).toMatchObject({ mood: 'speaking', isMuted: true });
  talk.end();
  expect(talk.now.isMuted).toBe(false);
});

describe('what the chat shows of a talk', () => {
  test('shows your words while you say them, until the chat has them', async () => {
    const { voice, talk } = setUp();
    await talk.begin();
    voice.events.speechStarted();
    voice.events.speechHeld();
    voice.events.hearing('Where should the');
    expect(talk.now.yours).toEqual({ text: 'Where should the', isDone: false });
    voice.events.heard('Where should the lemon tree stand?');
    expect(talk.now.yours).toEqual({ text: 'Where should the lemon tree stand?', isDone: true });
    await Bun.sleep(0);
    expect(talk.now.yours).toBeNull();
  });

  test('never shows its own voice, an "mm" or noise as your words', async () => {
    const { voice, talk, answer, say } = setUp();
    await talk.begin();
    await say('What trains go to Leeds?');
    answer('q1', 'The 9:10 goes direct. ');
    voice.events.speechStarted();
    voice.events.speechHeld();
    voice.events.hearing('the 9:10 goes');
    expect(talk.now.yours).toBeNull();
    voice.events.hearing('Mm-hmm');
    expect(talk.now.yours).toBeNull();
    voice.events.hearing('Wait, what');
    expect(talk.now.yours).not.toBeNull();
    voice.events.heard('');
    expect(talk.now.yours).toBeNull();
  });

  test('knows which sentences it has started on, and keeps that when it is cut off', async () => {
    const { voice, talk, answer, say } = setUp();
    await talk.begin();
    await say('What trains go to Leeds?');
    answer('q1', 'The 9:10 goes direct. The 9:40 changes at York.', true);
    expect(talk.now.read['a-q1']).toEqual({ begun: ['The 9:10 goes direct.'], state: 'reading' });
    talk.pause();
    talk.goOn();
    expect(talk.now.read['a-q1']!.begun).toEqual(['The 9:10 goes direct.']);
    voice.events.speechHeld();
    voice.events.heard('And back?');
    await Bun.sleep(0);
    expect(talk.now.read['a-q1']).toEqual({ begun: ['The 9:10 goes direct.'], state: 'cut' });
    answer('q2', 'At six. Or at eight.', true);
    voice.finishOne();
    expect(talk.now.read['a-q2']).toEqual({ begun: ['At six.', 'Or at eight.'], state: 'reading' });
    voice.finishOne();
    expect(talk.now.read['a-q2']!.state).toBe('done');
    talk.end();
    expect(talk.now.read).toEqual({});
  });

  test('stops for something typed, and reads out the answer to that', async () => {
    const { voice, talk, answer, say } = setUp();
    await talk.begin();
    await say('What trains go to Leeds?');
    answer('q1', 'The 9:10 goes direct. ');
    talk.follow('typed');
    expect(voice.queue).toEqual([]);
    expect(talk.now.mood).toBe('thinking');
    answer('q1', 'The 9:10 goes direct. The 9:40 changes at York.', true);
    expect(voice.queue).toEqual([]);
    answer('typed', 'Six pounds.', true);
    expect(voice.queue).toEqual(['Six pounds.']);
  });

  test('shows a question about work and its answer, which the chat never gets', async () => {
    const { sent, talk, say } = setUp({}, () => 'The report is half done.');
    await talk.begin();
    await say('How is it going?');
    expect(sent).toEqual([]);
    expect(talk.now).toMatchObject({
      yours: { text: 'How is it going?', isDone: true },
      told: 'The report is half done.',
    });
  });

  test('never takes its own voice for yours after something was typed over it', async () => {
    for (const isHeardFirst of [true, false]) {
      const { voice, sent, talk, answer, say } = setUp();
      await talk.begin();
      await say('What trains go to Leeds?');
      answer('q1', 'The 9:10 goes direct. ');
      if (isHeardFirst) voice.events.speechStarted();
      talk.follow('typed');
      if (!isHeardFirst) voice.events.speechStarted();
      if (isHeardFirst) await Bun.sleep(1600);
      voice.events.heard('the 9:10 goes direct');
      await Bun.sleep(0);
      expect(sent).toEqual(['What trains go to Leeds?']);
    }
  });
});

describe('words on their way to the chat', () => {
  const setUpSlowly = async () => {
    const voice = new FakeVoice();
    const replies = new Map<string, Reply>();
    const sending = Promise.withResolvers<string>();
    const talk = new Talk(
      voice,
      { send: () => sending.promise, reply: (id) => replies.get(id) ?? null },
      () => {},
      { acknowledge: NEVER, still: NEVER, gap: 0 },
    );
    await talk.begin();
    voice.events.speechStarted();
    voice.events.heard('What trains go to Leeds?');
    const answer = (id: string) =>
      replies.set(id, { id: `a-${id}`, text: `${id}.`, done: true, failed: false });
    return { voice, talk, sending, answer };
  };

  test('give way to something typed in the meantime', async () => {
    const { voice, talk, sending, answer } = await setUpSlowly();
    talk.follow('typed');
    sending.resolve('spoken');
    await Bun.sleep(0);
    answer('spoken');
    answer('typed');
    talk.refresh();
    expect(voice.queue).toEqual(['typed.']);
    expect(talk.now.yours).toBeNull();
  });

  test('are not answered out loud after "stop"', async () => {
    const { voice, talk, sending, answer } = await setUpSlowly();
    voice.events.heard('Stop.');
    answer('spoken');
    sending.resolve('spoken');
    await Bun.sleep(0);
    expect(voice.queue).toEqual([]);
    expect(talk.now.mood).toBe('listening');
  });

  test('leave a talk that ended ended, also when they could not be kept', async () => {
    const { talk, sending } = await setUpSlowly();
    talk.end();
    sending.reject(new Error('No room'));
    await Bun.sleep(0);
    expect(talk.now.mood).toBe('off');
  });
});
