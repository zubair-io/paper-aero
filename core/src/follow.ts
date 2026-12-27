import type { Capability } from './capability.ts';
import { charsIn, WORKERS_SHARE } from './context.ts';
import type { Desk } from './desk.ts';
import { asList, asText, fillIn } from './form.ts';
import { NOW } from './lane.ts';
import type { Message } from './store.ts';
import { describeWorkers, type Worker } from './workers.ts';

export type FollowUp =
  | { does: 'work'; title: string; difficulty: number; needs: string[] }
  | { does: 'tell'; worker: Worker };

const ASKS_FOR_WORK =
  /\b(investigate|research|look into|find out|compare|review|analy[sz]e|evaluate|assess|plan|propose|design|draft|write|summari[sz]e|report|build|code|program|implement)\b/i;
/** Something new to do, so not an answer to what was asked last. */
export const asksForMore = (text: string): boolean => ASKS_FOR_WORK.test(text) || /^\W*(and|also|please|have|get|put|add|in my)\b|\bworkers?\b/i.test(text);
const WANTS_REPLY =
  /\b(draft|write|compose|suggest|word)\b[^.?!\n]{0,40}\b(reply|response)\b[^.?!\n]*\bto\b|\b(draft|suggest) an answer to\b|\b(what|how) (should|could|can|do|would) I (reply|respond|say back|answer)\b[^.?!\n]*\bto\b|\bhelp me (reply|respond) to\b/i;
/** The message is right here, or was pointed at. */
const HAS_THE_MESSAGE =
  /\bto (this|that|it|these|the following)( (text|message|e-?mail|note|one))?\s*([:.,!?]|$|saying\b|and\b)|(?<!\b(say|says|saying|that)[\s:,]*)["“][^"”]{20,}["”]|:\s*\n\s*\S/i;
/** Wants words to send back to somebody, whose message has to be read first. */
export const wantsReply = (text: string): boolean => WANTS_REPLY.test(text) && !HAS_THE_MESSAGE.test(text.trim());

/** A piece of work, however short it's put: "research the best e-bikes". */
export const asksForWork = (text: string): boolean => ASKS_FOR_WORK.test(text);
/** Says by itself what is wanted, so a worker needs no more than these words. */
export const standsAlone = (text: string): boolean => {
  const asks = asksForMore(text) || text.split(/(?<=[.!?])\s+|\n+/).some((sentence) => TELLS_IT_TO.test(sentence) || ASKS_SOMETHING.test(sentence));
  const says = (asks && text.trim().split(/\s+/).length >= 5) || namesNews(text);
  return says && !POINTS_BACK.test(withoutNamed(text.replace(THIS_WEEK, '…'))) && !RESTS_ON_FOUND.test(text);
};
/** "Latest iPhone models", "any news about the strike": short, but with a subject. "Any news yet?" has none. */
const NEWS = /\b(latest|newest|news|headlines|weather|forecast|scores?|prices?|best)\b/i;
const NO_SUBJECT = /^(what|what['’]?s|whats|how|how['’]?s|is|are|was|were|there|the|a|an|any|some|me|you|i|we|my|your|got|have|give|tell|show|get|latest|newest|news|headlines|weather|forecast|scores?|prices?|best|new|more|update|please|yet|now|so|and|or|of|on|for|about|with|from|one|ones|option|way|sounds|looks|seems|good|great|fine|ok|okay|thanks|yes|no)$/i;
const namesNews = (text: string): boolean => {
  const words = text.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) ?? [];
  return NEWS.test(text) && words.length >= 3 && words.some((word) => !NO_SUBJECT.test(word));
};
/** "This week" is a time, and points at nothing that was said. */
const THIS_WEEK = /\bthis (week|weekend|month|year|morning|afternoon|evening|season|spring|summer|fall|autumn|winter|quarter|christmas)\b/gi;
/** "Put what I still have to buy in a file": what goes in was found out before, so these words alone don't say it. */
const RESTS_ON_FOUND = /\b(put|add|write|save|send|post|note|copy|e-?mail|make|create)\b[^.?!\n]*\b(what(['’]s| is| are| was| were| i| we| you)|which ones)\b/i;
/** "Read ticket 14 and fix it", "Take 2 eggs from my list, I used them": what the word stands for is in the same message. */
function withoutNamed(text: string): string {
  const plain = text.replace(/“[^”]*”|"[^"]*"/g, '“…”').replace(/\b(is|are|was|were) there\b|\bthere(?= (is|are|was|were)\b)/gi, '…');
  const named = NAMES_IT.exec(plain);
  if (!named) return afterName(plain);
  const after = named.index + named[0].length;
  return plain.slice(0, after) + plain.slice(after).replace(MEANS_IT, '…');
}
const MEANS_IT = /\b(its?|them|they|their)\b/gi;
/** "The latest iPhone models and what they cost": a name or a "newest" settles it for what is said next, not inside the same breath. */
function afterName(plain: string): string {
  const name = /\b(latest|newest|current|best)\s+\w+|(?<=\S\s)(?!I\b)(\p{Lu}|\p{Ll}\p{Lu})[\p{L}\p{N}]+/u.exec(plain);
  const next = name && /[,;.?!]|\band\b/i.exec(plain.slice(name.index + name[0].length));
  if (!name || !next) return plain;
  const after = name.index + name[0].length + next.index;
  return plain.slice(0, after) + plain.slice(after).replace(MEANS_IT, '…');
}
const NAMES_IT = /\S*\d\S*|“…”|\S*[^\s.\/][.\/]\w\S*|\b(my|an?)\s+\S+|\bof\s+(?!(the|it|its|this|that|these|those|them|their|his|him|her|he|she|they|what|which|one|all|both|each|some|any)\b)\w\S*/i;
const ASKS_SOMETHING = /^\W*(who|what|when|where|which|why|how|is|are|was|were|do|does|did|has|have|will|should)\b(?! about\b)/i;
const TELLS_IT_TO = /^\W*((can|could|will|would) you |i want you to )?(search|find|look up|check|show|pin|send|post|book|order|buy|remind|remove|move|create|make|start|tell me|give me|read|open|close|comment|reply|mark|update|fix|cancel|change|rename|schedule|set|take|use|look|list|count|record|save|play|turn)\b/i;
const POINTS_BACK = /\b(it|that|this|them|those|these|they|their|he|him|his|she|her|there|mentioned|same|other one|second one|first one)\b/i;
const CHANGES = /\b(add|build|change|create|fix|implement|make|move|put|refactor|remove|rename|replace|update|write)\b/i;
const OFFERS = /\b(want|like) me to\b|\bshall i\b|\bmay i send it to\b/i;
const TAKES_IT_UP = /^\W*(yes|yeah|yep|sure|ok(ay)?|please|go ahead|do (it|that)|no|nope|not)\b/i;
/** Goes on with something else instead of taking up an offer ("Want me to put both in one list?"), so it's no answer to it. */
export const passesOver = (text: string, asked: string): boolean => OFFERS.test(asked) && !/\bor\b/i.test(asked) && text.trim().split(/\s+/).length >= 5 && !TAKES_IT_UP.test(text);
const SAYS_YES = /^\W*(yes|yep|yeah|ok|okay|sure|go ahead|do it)\b/i;
const SAYS_NO = /^\W*(no|nope|don['’]?t|do not)\b/i;
const ONLY_AGREES = new Set("yes yep yeah ok okay sure fine please thanks thank you go ahead do it that this them those the a you can may could send search look ask sent out up to on over for with web internet online question words request search is are that's thats it's its of course no nope don't dont not".split(' '));
/**
 * A yes or no that says it in more words: "Yes, send the iPhone question to the web". Only words that agree, or that were in
 * what they were asked about, so "Yes, but leave out the name" is never taken for a yes. Whoever names a part of it, as in
 * "Yes, send the phone number", may mean only that part.
 */
export function agreesTo(text: string, shown: string): boolean | null {
  const wordsOf = (said: string) => said.toLowerCase().replaceAll('’', "'").match(/[\p{L}\p{N}']+/gu) ?? [];
  const known = new Set(wordsOf(shown));
  const words = wordsOf(text);
  if (words.length > 20 || words.some((word) => !ONLY_AGREES.has(word) && !known.has(word))) return null;
  if (SAYS_NO.test(text)) return false;
  if (words.some((word) => !ONLY_AGREES.has(word)) && !words.some((word) => /^(question|words|request)$/.test(word))) return null;
  return SAYS_YES.test(text) && !words.some((word) => /^(no|nope|not|never|without|don'?t|except|only|but|if|unless)$/.test(word)) ? true : null;
}
/** The projects set up here that they want changed, by the name they gave them: "fix it in my greeter project". */
export function namedProjects(text: string, capabilities: Capability[]): string[] {
  if (!CHANGES.test(text) || /\b(don['’]?t|do not|without) (\w+ )?(chang|touch)/i.test(text)) return [];
  const words = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  return capabilities.flatMap(({ name, handsOn, isPrivate }) => {
    const called = name.slice(name.indexOf(':') + 1).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const isNamed = ['project', 'repo', 'repository', 'code', 'app'].some((kind) => words.includes(` ${called} ${kind} `)) || ['project', 'repo', 'repository'].some((kind) => words.includes(` ${kind} ${called} `));
    return handsOn && isPrivate && called && isNamed ? [name] : [];
  });
}
/** A correction reaches the only worker even when the model sees nothing to do: it's cheap to hear and costly to miss. */
const CORRECTS = /^\W*(actually|instead|correction|change|make (it|that)|no,|wait|i meant)\b/i;
/** "Setting three timers": it says it is at it, and it handed nothing off. */
const IS_AT_IT = /^\W*(sett|mak|build|add|creat|chang|updat|putt|hand|gett|writ|start|work|splitt|mov|sort)ing\b/i;
const PROMISES =
  /\b(worker|in the background|keep you (posted|updated|informed)|get back to you|pass(ed)? (it|that|this) on|(i['’]?ll|i will|let me|i['’]?m going to|i['’]?m|i['’]?ve) (now )?(start|begin|begun|started|investigat\w*|research\w*|look\w* into|work\w* on|adjust\w*|updat\w*|continu\w*|need to research))\b/i;

const JUDGE = `You check that an assistant did what its answer says. The assistant can only talk. Longer work is done by workers in the background, and it forgot to say whether one is needed.

Choose what "does" should be:
- "work": the person asked for an investigation, research, a plan, a comparison, a review, something long to be written or something to be built, and no worker listed below is on it yet.
- "tell": the person changed, corrected or added something that a worker listed below needs to know.
- "nothing": everything else. Questions, small talk, quick facts, short advice, things to remember, and asking how work is going are all "nothing".`;

/** Whether it's worth asking. Most messages are plainly just talk, and cost nothing here. */
export function mayNeedMore(question: string, answer: string, workers: Worker[]): boolean {
  const isShortQuestion = /\?\s*$/.test(question) && question.length < 160;
  const onlyAsks = isShortQuestion && !/\b(can|could|would|will) you\b/i.test(question);
  if (onlyAsks) return false;
  if (ASKS_FOR_WORK.test(question)) return true;
  return PROMISES.test(answer) || IS_AT_IT.test(answer) || workers.length > 0;
}

/**
 * Smaller models say they'll look into something and then don't call for a worker. This asks once more,
 * as a form, so that what the answer promised really happens.
 */
export async function findFollowUp(
  desk: Desk,
  question: Message,
  answer: string,
  workers: Worker[],
  capabilities: Capability[],
  signal: AbortSignal,
): Promise<FollowUp | null> {
  const choice = desk.forChat();
  const fields = await fillIn(
    desk,
    choice,
    {
      name: 'follow_up',
      description: 'What has to happen now that the assistant has answered.',
      required: ['does'],
      fields: {
        does: { type: 'string', enum: ['nothing', 'work', 'tell'] },
        title: { type: 'string', description: 'For "work": what it is, in two to five words, without targets or numbers' },
        difficulty: { type: 'integer', description: 'For "work": 1 trivial, 3 normal, 5 needs the very best model' },
        ...(capabilities.length
          ? {
              needs: {
                type: 'array',
                items: { type: 'string', enum: capabilities.map(({ name }) => name) },
                description: `For "work": what it takes. ${capabilities.map(({ name, summary }) => `${name}: ${summary}`).join('. ')}`,
              },
            }
          : {}),
        worker: { type: 'integer', description: 'For "tell": the number of the worker' },
      },
    },
    {
      purpose: 'chat',
      // Ahead of the next answer, so "where are we?" already knows about the work.
      priority: NOW,
      effort: 'none',
      signal,
      turns: [
        { role: 'system', content: JUDGE },
        {
          role: 'user',
          content: [
            workers.length ? describeWorkers(workers, charsIn(choice.model.context) * WORKERS_SHARE) : 'Workers: none.',
            `The person wrote:\n"""\n${question.text.slice(0, 6_000)}\n"""`,
            `The assistant answered:\n"""\n${answer.slice(0, 1_500)}\n"""`,
            'Call follow_up.',
          ].join('\n\n'),
        },
      ],
    },
  );
  const waitsForThem = /\?\W*$/.test(answer) && !PROMISES.test(answer);
  if (fields?.['does'] === 'work' && !waitsForThem && (ASKS_FOR_WORK.test(question.text) || IS_AT_IT.test(answer))) {
    const title = asText(fields['title']).slice(0, 80) || nameOf(question.text);
    return { does: 'work', title, difficulty: Math.min(5, Math.max(1, Math.round(Number(fields['difficulty'])) || 3)), needs: asList(fields['needs']).map(asText) };
  }
  if (fields?.['does'] === 'tell') {
    const worker = workers.find(({ number }) => number === Number(fields['worker'])) ?? (workers.length === 1 ? workers[0] : null);
    if (worker) return { does: 'tell', worker };
  }
  return CORRECTS.test(question.text) && workers.length === 1 ? { does: 'tell', worker: workers[0]! } : null;
}

const BEFORE = `Work is about to start for a person. Fill in what they have said about the thing it is about. Go only by their words and the notes. Don't guess.`;

/**
 * The question to ask before work starts on something only the person knows. Advice for someone who makes a thing is
 * useless to someone who uses it, and smaller models don't notice that nobody said which.
 */
export async function findUnsaid(desk: Desk, work: { title: string; words: string; notes: string[]; said: string[] }, signal: AbortSignal): Promise<string | null> {
  const fields = await fillIn(
    desk,
    desk.forChat(),
    {
      name: 'before_start',
      description: 'What is known about the thing the work is about.',
      required: ['thing', 'kind', 'role'],
      fields: {
        thing: { type: 'string', description: 'The name of the app, device, place or other thing the work is about' },
        kind: {
          type: 'string',
          enum: ['own_product', 'well_known', 'company', 'not_a_product'],
          description: '"own_product": an app, site, device or tool they call theirs, or that you have never heard of. "well_known": a product anyone can read about. "company": a company, shop, service or person, known or not. "not_a_product": a subject, an event, a place, a choice, or something still to be made',
        },
        role: { type: 'string', enum: ['makes_it', 'uses_it', 'not_said'], description: 'What they said. "My app" doesn’t say: it can be one they make or one they use' },
      },
    },
    {
      purpose: 'chat',
      priority: NOW,
      effort: 'none',
      signal,
      turns: [
        { role: 'system', content: BEFORE },
        {
          role: 'user',
          content: [`The work: ${work.title}`, `Their words:\n"""\n${work.words.slice(0, 6_000)}\n"""`, `Notes:\n${work.notes.map((note) => `- ${note}`).join('\n') || 'None.'}`, `What they said earlier:\n${work.said.map((text) => `- ${JSON.stringify(text)}`).join('\n') || 'Nothing.'}`, 'Call before_start.'].join('\n\n'),
        },
      ],
    },
  );
  const thing = asText(fields?.['thing']);
  if (fields?.['kind'] !== 'own_product' || fields['role'] !== 'not_said' || !thing || thing.length > 60) return null;
  // Someone who only came across a name didn't say it.
  if (![work.words, ...work.said].some((text) => text.toLowerCase().includes(thing.toLowerCase()))) return null;
  return `Do you make ${thing} yourself, or only use it?`;
}

const LOOKS_UP = `A person asked to have something looked up on the public web. Someone else wrote the task, and may have put things from the person's own mail, messages, files or home in it. Write only the question for a search engine. Whatever isn't needed to find the answer stays out, and codes, passwords, addresses, account numbers and the names of people they know always do.`;

/**
 * The one question to look up, for a person to say yes or no to. What another model wrote for a worker holds all that it
 * knew, and a search needs little of it. Null when nobody said what to look up, or the answer is only in their own things.
 */
export async function findQuestion(desk: Desk, work: { task: string; words: string; said: string[] }, signal: AbortSignal): Promise<string | null> {
  const fields = await fillIn(
    desk,
    desk.forChat(),
    {
      name: 'to_look_up',
      description: 'The question that goes to a search engine.',
      required: ['answer_is', 'question'],
      fields: {
        answer_is: {
          type: 'string',
          enum: ['public', 'their_own', 'not_said'],
          description: '"public": a page anyone can read could answer it. "their_own": only their own mail, messages, files or home could. "not_said": it isn’t clear what they want to know',
        },
        question: { type: 'string', description: 'For "public": one question of at most 20 words, the way a stranger would ask it. Otherwise empty' },
      },
    },
    {
      purpose: 'chat',
      priority: NOW,
      effort: 'none',
      signal,
      turns: [
        { role: 'system', content: LOOKS_UP },
        {
          role: 'user',
          content: [`Said before:\n${work.said.map((text) => `- ${JSON.stringify(text)}`).join('\n') || 'Nothing.'}`, `Their words now:\n"""\n${work.words.slice(0, 6_000)}\n"""`, `The task that was written for it:\n"""\n${work.task.slice(0, 3_000)}\n"""`, 'Call to_look_up.'].join('\n\n'),
        },
      ],
    },
  );
  const question = asText(fields?.['question']).replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
  return fields?.['answer_is'] === 'public' && question.length <= MOST_ASKED ? question || null : null;
}
const MOST_ASKED = 240;

/** What comes before the work itself: "Can you have a worker look into". */
const HOW_IT_WAS_ASKED = /^\W*((please|now|also|then|and|can you|could you|would you|will you|i want you to|i['’]?d like you to|let['’]?s|(have|get|ask) (a |another |some )?workers?( to)?|look(ing)? into|find out|investigate|research)\b[\s,:]*)+/i;
const LEFT_HANGING = /(\s+(a|an|the|and|or|of|to|for|by|in|on|at|with|my|from|that|is|if))+$/i;

/** The start of the sentence that asks for the work, rather than whatever the message opens with. */
export function nameOf(text: string): string {
  const asks = text.split(/(?<=[.!?])\s+|\n{2,}/).find((sentence) => ASKS_FOR_WORK.test(sentence)) ?? text;
  const about = asks.trim().replace(HOW_IT_WAS_ASKED, '') || asks.trim();
  // A target in a title is out of date as soon as it changes.
  const all = about.split(/\s+/);
  const first = all.slice(0, 8).join(' ');
  const whole = all.length > 8 ? first.replace(/^((?:\S+\s+){2,}\S+),\s.*$/, '$1') : first;
  const name = whole.replace(/^((?:\S+\s+){3,}?)\S*\d.*$/, '$1').trim().replace(LEFT_HANGING, '').replace(/[.!?,:;]+$/, '').slice(0, 80);
  return name.charAt(0).toUpperCase() + name.slice(1);
}
