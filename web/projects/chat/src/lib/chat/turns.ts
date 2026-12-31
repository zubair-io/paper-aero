import type { Unanswered, Worker } from '../core/types';

/** Something that is yours to do next. */
export interface Turn {
  /** The worker, or the question Chat asked before work could start. */
  id: string;
  /** What it's about. */
  work: string;
  question: string;
  /** One thing worth knowing before you decide. */
  note: string;
  worker?: Worker;
  asked?: Unanswered;
}

const LONGEST_NOTE = 220;

export const waitsForYou = (worker: Worker): boolean => worker.state === 'needs_you' || isToReview(worker);

/** All that waits for you. What work waits for comes first, and what is finished last. */
export function toTurns(workers: Worker[], unanswered: Unanswered[]): Turn[] {
  const asked = unanswered.map((each): Turn => ({
    id: each.id,
    work: each.title,
    question: each.asks,
    note: '',
    asked: each,
  }));
  const needing = workers
    .filter(({ state }) => state === 'needs_you')
    .map((worker): Turn => ({
      id: worker.id,
      work: worker.title,
      question: worker.approval?.question ?? worker.asks ?? 'It has a question for you.',
      note: '',
      worker,
    }));
  const reviews = workers.filter(isToReview).map((worker): Turn => ({
    id: worker.id,
    work: worker.title,
    question: 'Ready for your review',
    note: firstWords(worker.summary ?? ''),
    worker,
  }));
  return [...asked, ...needing, ...reviews];
}

export const isToReview = ({ state, review }: Worker): boolean => state === 'done' && !!review;

/** What you're to do about it. */
export const verbFor = ({ worker }: Turn): string => {
  if (worker && isToReview(worker)) return 'Review';
  return worker?.approval ? 'Approve' : 'Answer';
};

/** "Pull request 12 in calculator" is opened with "Open pull request 12". */
export const openingOf = (name: string): string =>
  `Open ${name.replace(/ in \S+$/, '').replace(/^./, (first) => first.toLowerCase())}`;

/** The first paragraph, and what it says isn't done, which must not be missed. */
function firstWords(summary: string): string {
  const lines = summary.split('\n').map((line) => line.trim());
  const first = lines.find((line) => line && !line.startsWith('**')) ?? '';
  const missing = lines.find((line) => line.startsWith('**Not done:**')) ?? '';
  return [first, missing]
    .map((line) => line.replace(/\*\*|`/g, ''))
    .map((line) =>
      line.length > LONGEST_NOTE ? `${line.slice(0, LONGEST_NOTE).replace(/\s+\S*$/, '')}…` : line,
    )
    .filter(Boolean)
    .join(' ');
}
