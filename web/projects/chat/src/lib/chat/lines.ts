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
  /** Work this answer started, or this message is about. Each piece shows once, at the last thing it said. */
  work: Worker[];
  problem: string | null;
}

const QUIET_MS = 2 * 3600_000;

export function toLines(messages: Message[], unsent: NotSent[], workers: Worker[], now: Date): Line[] {
  const waiting = unsent
    .filter(({ message }) => !messages.some(({ id }) => id === message.id))
    .map(({ message, files, problem }) => ({ message: asMessage(message, files), problem }));
  const all = [...messages.map((message) => ({ message, problem: null })), ...waiting];
  const byId = new Map(messages.map((m) => [m.id, m]));
  const started = groupBy(workers, ({ question }) => question);
  const subjects = new Map(messages.flatMap((m) => (m.replyTo && m.subject ? [[m.replyTo, m.subject]] : [])));
  const spoke = new Map(messages.flatMap((m) => (m.worker ? [[m.worker, m.id]] : [])));
  const newest = messages.filter(({ author }) => author === 'chat').at(-1)?.id;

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
      work: message.worker
        ? workers.filter(({ id }) => id === message.worker && spoke.get(id) === message.id)
        : message.author === 'chat' && message.replyTo
          ? (started.get(message.replyTo) ?? []).filter(({ id }) => !spoke.has(id))
          : [],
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
    noted: [],
    files,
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

/** The first sentence of the newest answer is set large when it's a short answer, so that is what you see first. */
export function splitLead(text: string, finished: boolean): { lead: string; rest: string } {
  const none = { lead: '', rest: text };
  if (/^(#|[-*+] |\d+[.)] |```|\||>)/.test(text)) return none;
  const paragraph = text.split(/\n/, 1)[0]!;
  const ended = /^.{12,}?[.!?](?=\s|$)/.exec(paragraph)?.[0];
  // Until its first sentence ends nobody knows how long it is, and large words shouldn't shrink again.
  if (!ended && !finished && paragraph === text) return none;
  const sentence = ended ?? paragraph;
  if (sentence.length > 70 || MERELY_POLITE.test(sentence)) return none;
  const unbalanced = (sentence.match(/\*\*|`/g)?.length ?? 0) % 2 === 1;
  return unbalanced ? none : { lead: sentence, rest: text.slice(sentence.length).trimStart() };
}
