import { describe, expect, test } from 'bun:test';
import { Talk, type Heard, type Reply, type TalkState } from './talk';
import type { Voice, VoiceEvents } from './voice';

class FakeVoice implements Voice {
  events!: VoiceEvents;
  queue: string[] = [];
  hushes = 0;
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
  end(): void {
    this.ended = true;
  }
  /** Plays the next sentence to the end. */
  finishOne(): void {
    const sentence = this.queue.shift();
    if (sentence) this.events.said(sentence);
    if (!this.queue.length) this.events.quiet();
  }
}

function setUp() {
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
    },
    (state) => states.push(state),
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
    talk.tell('Worker 2 needs a yes. It’s on the screen.');
    expect(voice.queue).toEqual(['Worker 2 needs a yes. It’s on the screen.']);
    expect(talk.now.mood).toBe('speaking');
    voice.finishOne();
    expect(talk.now.mood).toBe('listening');
    expect(sent).toEqual([]);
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
