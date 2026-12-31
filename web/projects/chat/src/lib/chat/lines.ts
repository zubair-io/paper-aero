import { waitsForYou } from './turns';
import { groupBy } from '../core/group';
import type { NotSent } from '../core/conversation';
import type { FileInfo, Message, Worker } from '../core/types';

export interface Line {
  id: string;
  message: Message;
  /** Drawn above it where another subject begins, where something came by itself, or when time has passed. */
  rule: { name: string | null; time: string } | null;
  /** Only something to read is in a bubble. What a worker asks or how it's going is one line. */
  kind: 'says' | 'asks' | 'informs';
  /** Whether Paper Aero's name goes above it. Not on a second thing said in a row. */
  named: boolean;
  /** The question an answer belongs to, when it isn't directly above. */
  about: Message | null;
  /** Work this answer started, or this message is about. Each piece shows once: at the last thing it said, or where you last asked how it's going. */
  work: Worker[];
  /** What waits for you because of this line. */
  waits: 'answer' | 'yes' | 'review' | null;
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
  /** Work whose result is in the conversation. Until then it's shown under the answer that started it. */
  const ended = new Set(messages.flatMap((m) => (m.worker && kindOf(m) === 'says' ? [m.worker] : [])));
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
  const byWorker = new Map(workers.map((worker) => [worker.id, worker]));

  const workHere = (message: Message): Worker[] => {
    if (message.id === told?.id) return workers.filter(({ id }) => listed.has(id));
    const rest = (each: Worker[]) => each.filter(({ id }) => !listed.has(id));
    if (message.worker)
      return rest(workers).filter(({ id }) => id === message.worker && spoke.get(id) === message.id);
    if (message.author !== 'chat' || !message.replyTo) return [];
    return rest(started.get(message.replyTo) ?? []).filter(({ id }) => !ended.has(id));
  };

  const waits = (message: Message): Line['waits'] => {
    const worker = byWorker.get(message.worker ?? '');
    if (!worker || spoke.get(worker.id) !== message.id) return null;
    if (worker.state === 'needs_you') return worker.approval ? 'yes' : 'answer';
    return worker.state === 'done' && worker.review ? 'review' : null;
  };

  let subject: string | null = null;
  let asked: string | null = null;
  let alone = false;
  return all.map(({ message, problem }, i) => {
    const previous = all[i - 1]?.message;
    const mine = message.author === 'me';
    const own = subjects.get((mine ? message.id : message.replyTo) ?? '') ?? null;
    if (mine) asked = message.id;
    // What came of the thing you asked last goes on with it.
    const isAlone =
      !mine && !message.replyTo && (byWorker.get(message.worker ?? '')?.question ?? '') !== asked;
    const isNew =
      !previous ||
      message.at - previous.at > QUIET_MS ||
      isAlone !== alone ||
      (mine && own !== null && own !== subject);
    subject = own ?? subject;
    alone = isAlone;
    const kind = kindOf(message);
    return {
      id: message.id,
      message,
      rule: isNew
        ? { name: isAlone ? 'Meanwhile' : subject, time: describeTime(new Date(message.at), now) }
        : null,
      kind,
      named:
        !mine &&
        kind === 'says' &&
        (isNew || !previous || previous.author === 'me' || kindOf(previous) !== 'says'),
      about: message.replyTo && previous?.id !== message.replyTo ? (byId.get(message.replyTo) ?? null) : null,
      // What waits for you has a place of its own.
      work: kind === 'says' ? workHere(message).filter((worker) => !waitsForYou(worker)) : [],
      waits: waits(message),
      problem,
    };
  });
}

/** Something live is there to look at, whatever the words with it are. */
const kindOf = ({ tells, cards }: Message): Line['kind'] =>
  !tells || cards?.length ? 'says' : tells === 'asks' ? 'asks' : 'informs';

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

const SHORT = 90;

/** What came of finished work, when a few words say it. Links and longer reports are on its own page. */
export function outcomeOf(text: string): string {
  const [first, ...rest] = text.trim().split('\n');
  const isShort = !rest.length && first!.length <= SHORT && !first!.includes('](');
  return isShort && first ? `: ${first.replace(/[*`]/g, '')}` : ' is finished';
}
