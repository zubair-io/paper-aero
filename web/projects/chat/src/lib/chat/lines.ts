import { groupBy } from '../core/group';
import type { NotSent } from '../core/conversation';
import type { FileInfo, Message, Worker } from '../core/types';

export interface Line {
  id: string;
  message: Message;
  /** Shown when time has passed since the last line. */
  time: string | null;
  /** Shown above a question when the subject changes. */
  subject: string | null;
  /** The question an answer belongs to, when it isn't directly above. */
  about: Message | null;
  newest: boolean;
  /** Work this answer started, or this message is about. Each piece shows once: at the last thing it said, or where you last asked how it's going. */
  work: Worker[];
  problem: string | null;
}

const QUIET_MS = 2 * 3600_000;
const LIVE = new Set<Worker['state']>(['queued', 'working', 'needs_you']);
const HOW_ITS_GOING =
  /\b(where are we|where do we stand|how far|status|progress|any (news|updates?)|what(['’]s| is) (going on|happening|left)|(how(['’]s| is| are)|is|are) .{0,60}\b(going|coming( along)?|doing|done|ready|finished))\b/i;

/** "Where are we?" and its like, when that's all there is to the message. */
export function asksHowItsGoing(text: string): boolean {
  return text.length < 120 && HOW_ITS_GOING.test(text);
}

export function toLines(messages: Message[], unsent: NotSent[], workers: Worker[], now: Date): Line[] {
  const waiting = unsent
    .filter(({ message }) => !messages.some(({ id }) => id === message.id))
    .map(({ message, files, problem }) => ({ message: asMessage(message, files), problem }));
  const all = [...messages.map((message) => ({ message, problem: null })), ...waiting];
  const byId = new Map(messages.map((m) => [m.id, m]));
  const started = groupBy(workers, ({ question }) => question);
  const subjects = new Map(messages.flatMap((m) => (m.replyTo && m.subject ? [[m.replyTo, m.subject]] : [])));
  const spoke = new Map(messages.flatMap((m) => (m.worker ? [[m.worker, m.id]] : [])));
  const told = messages
    .filter(
      ({ author, worker, replyTo, state }) =>
        author === 'chat' &&
        !worker &&
        state !== 'writing' &&
        asksHowItsGoing(byId.get(replyTo ?? '')?.text ?? ''),
    )
    .at(-1);
  const listed = new Set(
    workers
      .filter(
        ({ id, state }) => told && LIVE.has(state) && (byId.get(spoke.get(id) ?? '')?.ord ?? 0) < told.ord,
      )
      .map(({ id }) => id),
  );
  const newest = messages.filter(({ author }) => author === 'chat').at(-1)?.id;

  const workHere = (message: Message): Worker[] => {
    if (message.id === told?.id) return workers.filter(({ id }) => listed.has(id));
    const rest = (each: Worker[]) => each.filter(({ id }) => !listed.has(id));
    if (message.worker)
      return rest(workers).filter(({ id }) => id === message.worker && spoke.get(id) === message.id);
    if (message.author !== 'chat' || !message.replyTo) return [];
    return rest(started.get(message.replyTo) ?? []).filter(({ id }) => !spoke.has(id));
  };

  let subject: string | null = null;
  return all.map(({ message, problem }, i) => {
    const previous = all[i - 1]?.message;
    const own = message.author === 'me' ? (subjects.get(message.id) ?? null) : null;
    const changed = own !== null && own !== subject;
    subject = own ?? subject;
    return {
      id: message.id,
      message,
      time: !previous || message.at - previous.at > QUIET_MS ? describeTime(new Date(message.at), now) : null,
      subject: changed ? own : null,
      about: message.replyTo && previous?.id !== message.replyTo ? (byId.get(message.replyTo) ?? null) : null,
      newest: message.id === newest,
      work: workHere(message),
      problem,
    };
  });
}

function asMessage(unsent: NotSent['message'], files: FileInfo[]): Message {
  return {
    id: unsent.id,
    ord: Number.MAX_SAFE_INTEGER,
    rev: 0,
    at: unsent.at,
    place: unsent.place,
    author: 'me',
    text: unsent.text,
    state: 'sending',
    replyTo: null,
    subject: null,
    error: null,
    model: null,
    worker: null,
    answers: unsent.answers ?? null,
    noted: [],
    files,
    cards: [],
    inFront: unsent.inFront ?? null,
  };
}

export function describeTime(at: Date, now: Date): string {
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(at)) / 86_400_000);
  if (days <= 0) return time;
  if (days === 1) return `Yesterday, ${time}`;
  const date = at.toLocaleDateString([], {
    weekday: days < 7 ? 'long' : undefined,
    day: days < 7 ? undefined : 'numeric',
    month: days < 7 ? undefined : 'long',
    year: at.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  });
  return `${date}, ${time}`;
}

const MERELY_POLITE =
  /^(got it|done|ok(ay)?|sure|noted|understood|will do|thanks|sounds good|i(['’]ll|['’]ve| will| have| passed)|a worker)\b/i;

const LONGEST_LEAD = 130;
/** An answer this short is large as a whole. */
const SHORT = 110;

/** The start of the newest answer is set large, so that is what you see first. */
export function splitLead(text: string, finished: boolean): { lead: string; rest: string } {
  const none = { lead: '', rest: text };
  if (/^(#|[-*+] |\d+[.)] |```|\||>)/.test(text)) return none;
  const paragraph = text.split(/\n/, 1)[0]!;
  const ended = /^.{12,}?[.!?](?=\s|$)/.exec(paragraph)?.[0];
  // Until its first sentence ends nobody knows how long it is, and large words shouldn't shrink again.
  if (!ended && !finished && paragraph === text) return none;
  const all = finished && text === paragraph && text.length <= SHORT ? text : null;
  const sentence = all ?? ended ?? paragraph;
  if (sentence.length > LONGEST_LEAD || MERELY_POLITE.test(sentence)) return none;
  const unbalanced = (sentence.match(/\*\*|`/g)?.length ?? 0) % 2 === 1;
  return unbalanced ? none : { lead: sentence, rest: text.slice(sentence.length).trimStart() };
}
