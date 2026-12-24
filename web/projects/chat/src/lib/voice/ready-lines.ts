import type { Worker } from '../core/types';

type Work = Pick<Worker, 'id' | 'title' | 'state' | 'doing' | 'asks' | 'parts' | 'at' | 'ended'>;

const MINUTE = 60_000;
/** Work that ended longer ago than this isn't what "is it done?" is about. */
const LATELY_MS = 60 * MINUTE;
const MOST_TOLD = 3;
const BUSY: ReadonlySet<Worker['state']> = new Set(['queued', 'working', 'needs_you']);

/** None of these may sound like a yes, a promise or an answer. */
const LOOKING = ['Let me look.', 'Let me check.', 'One moment, looking.', 'Let me see.'];
const STARTING = ['Give me a moment.', 'One moment.', 'Let me work on that.', 'Give me a second with that.'];
export const STILL_THINKING = 'Still thinking about it.';

const QUESTION =
  /\?\s*$|^(who|what|when|where|which|why|how|is|are|was|were|do|does|did|can|could|will|would|should|has|have)\b/i;
/** Too short to need a sign that it was understood, such as "good, thanks". */
const SHORTEST_REQUEST = 4;

const LEAD_IN = /^(?:(?:so|and|okay|ok|hey|hi|um|uh|well|but)\s+)+/;
const HOW = "how(?:'s|s| is| are)";
const IS = '(?:is|are)';
const GOING = '(?:going|coming along|coming on|coming|doing|getting on)';
const OVER = '(?:done|finished|ready|complete)';
const THIS_WORK = '(?:it|that|this|things|everything|the work|we|they|it all)';
const NOW = '(?: (?:so far|yet|now|right now|today))*';
const EVERYTHING = new RegExp(
  `^(?:${[
    `${HOW} ${THIS_WORK} ${GOING}`,
    `${IS} ${THIS_WORK} ${OVER}`,
    // "How are you doing?" and "are you ready?" are said to Chat, not about its work.
    'are you (?:done|finished)',
    "what(?:'s|s| is) (?:the )?(?:status|progress)",
    'what are you (?:working on|doing)',
    'where are we',
    '(?:any|is there any) (?:progress|updates?)',
    '(?:status|progress)(?: update| report)?',
  ].join('|')})${NOW}$`,
);
const ONE = [new RegExp(`^${HOW} (.+?) ${GOING}${NOW}$`), new RegExp(`^${IS} (.+?) ${OVER}${NOW}$`)];
const SMALL_WORDS = new Set([
  'the',
  'a',
  'an',
  'my',
  'our',
  'you',
  'your',
  'that',
  'this',
  'thing',
  'one',
  'work',
  'worker',
  'task',
  'job',
]);

/** What to say at once, so there's no silence while Chat thinks. Null when nothing needs saying. */
export function acknowledge(text: string, before: string | null, pick = Math.random): string | null {
  const isQuestion = QUESTION.test(text.trim());
  if (!isQuestion && text.trim().split(/\s+/).length < SHORTEST_REQUEST) return null;
  const lines = (isQuestion ? LOOKING : STARTING).filter((line) => line !== before);
  return lines[Math.floor(pick() * lines.length)]!;
}

/** Whether these words ask nothing but how all the work is going. */
export function asksHowItGoes(text: string): boolean {
  return EVERYTHING.test(plain(text));
}

/**
 * How the work is going, straight from its saved state, when that is all someone asked. Null for anything
 * else, or when it isn't clear which work they mean: then it's a question for Chat.
 */
export function howItGoes(text: string, workers: Work[], now = Date.now()): string | null {
  const asked = plain(text);
  const current = workers.filter(
    ({ state, ended }) => BUSY.has(state) || (ended !== null && now - ended < LATELY_MS),
  );
  if (EVERYTHING.test(asked)) {
    const busy = current.filter(({ state }) => BUSY.has(state));
    if (busy.length) return several(busy, now);
    const last = [...current].sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0))[0];
    return last ? describe(last, now) : null;
  }
  const name = ONE.map((form) => form.exec(asked)?.[1]).find(Boolean);
  const meant = name?.split(' ').filter((word) => !SMALL_WORDS.has(word)) ?? [];
  if (!meant.length) return null;
  const matches = current.filter(({ title }) => {
    const words = new Set(plain(title).split(' '));
    return meant.every((word) => words.has(word));
  });
  return matches.length === 1 ? describe(matches[0]!, now) : null;
}

/** Said by itself when work ends or stops to wait for the person. Null when there's nothing to say any more. */
export function newsOf(worker: Work): string | null {
  // A spoken yes never answers it: what someone says only ever goes into the chat as words.
  if (worker.state === 'needs_you') {
    return `${worker.title} is waiting for you: ${sentence(worker.asks ?? 'it has a question')} Answer it on the screen.`;
  }
  if (worker.state === 'done')
    return `${worker.title} is finished. Ask me if you want to hear what came of it.`;
  if (worker.state === 'failed') return `${worker.title} didn’t work out. The chat says why.`;
  return null;
}

function several(workers: Work[], now: number): string {
  const told = workers.slice(0, MOST_TOLD).map((worker) => describe(worker, now));
  const rest = workers.length - told.length;
  return [...told, ...(rest ? [`And ${rest} more, on the screen.`] : [])].join(' ');
}

function describe(worker: Work, now: number): string {
  const { title, state, doing, parts, at, ended } = worker;
  if (state === 'needs_you') return newsOf(worker)!;
  if (state === 'queued') return `${title} is waiting for its turn.`;
  if (state === 'stopped') return `${title} was stopped.`;
  if (state !== 'working') {
    const how = state === 'done' ? 'finished' : 'failed';
    return `${title} ${how} ${minutes(now - (ended ?? now))} ago.`;
  }
  const done = parts.filter((part) => part.state === 'done').length;
  return [
    `${title} has been going for ${minutes(now - at)}.`,
    parts.length > 1 ? `${done} of ${parts.length} parts are done.` : '',
    doing ? `Right now: ${sentence(doing)}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function minutes(ms: number): string {
  const count = Math.round(ms / MINUTE);
  if (count < 1) return 'less than a minute';
  if (count < 90) return count === 1 ? 'a minute' : `${count} minutes`;
  return `${Math.round(count / 60)} hours`;
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(LEAD_IN, '');
}
