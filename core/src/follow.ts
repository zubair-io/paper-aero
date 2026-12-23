import type { Desk } from './desk.ts';
import { asText, fillIn } from './form.ts';
import { NOW } from './lane.ts';
import type { Message } from './store.ts';
import { describeWorker, type Worker } from './workers.ts';

export type FollowUp =
  | { does: 'work'; title: string; difficulty: number }
  | { does: 'tell'; worker: Worker };

const ASKS_FOR_WORK =
  /\b(investigate|research|look into|find out|compare|review|analy[sz]e|evaluate|assess|plan|propose|design|draft|write|summari[sz]e|report)\b/i;
const PROMISES =
  /\b(worker|in the background|keep you (posted|updated|informed)|get back to you|pass(ed)? (it|that|this) on|(i['’]?ll|i will|let me|i['’]?m going to|i['’]?m|i['’]?ve) (now )?(start|begin|begun|started|investigat\w*|research\w*|look\w* into|work\w* on|adjust\w*|updat\w*|continu\w*|need to research))\b/i;

const JUDGE = `You check that an assistant did what its answer says. The assistant can only talk. Longer work is done by workers in the background, and it forgot to say whether one is needed.

Choose what "does" should be:
- "work": the person asked for an investigation, research, a plan, a comparison, a review or something long to be written, and no worker listed below is on it yet.
- "tell": the person changed, corrected or added something that a worker listed below needs to know.
- "nothing": everything else. Questions, small talk, quick facts, short advice, things to remember, and asking how work is going are all "nothing".`;

/** Whether it's worth asking. Most messages are plainly just talk, and cost nothing here. */
export function mayNeedMore(question: string, answer: string, workers: Worker[]): boolean {
  const onlyAsks = /\?\s*$/.test(question) && question.length < 160;
  if (ASKS_FOR_WORK.test(question)) return true;
  return !onlyAsks && (PROMISES.test(answer) || workers.length > 0);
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
  signal: AbortSignal,
): Promise<FollowUp | null> {
  const fields = await fillIn(
    desk,
    desk.forChat(),
    {
      name: 'follow_up',
      description: 'What has to happen now that the assistant has answered.',
      required: ['does'],
      fields: {
        does: { type: 'string', enum: ['nothing', 'work', 'tell'] },
        title: { type: 'string', description: 'For "work": what it is, in two to five words' },
        difficulty: { type: 'integer', description: 'For "work": 1 trivial, 3 normal, 5 needs the very best model' },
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
            `Workers:\n${workers.map((worker) => `- ${describeWorker(worker)}`).join('\n') || 'None.'}`,
            `The person wrote:\n"""\n${question.text.slice(0, 6_000)}\n"""`,
            `The assistant answered:\n"""\n${answer.slice(0, 1_500)}\n"""`,
            'Call follow_up.',
          ].join('\n\n'),
        },
      ],
    },
  );
  if (fields?.['does'] === 'work' && ASKS_FOR_WORK.test(question.text)) {
    const title = asText(fields['title']).slice(0, 80) || firstWords(question.text);
    return { does: 'work', title, difficulty: Math.min(5, Math.max(1, Math.round(Number(fields['difficulty'])) || 3)) };
  }
  if (fields?.['does'] === 'tell') {
    const worker = workers.find(({ number }) => number === Number(fields['worker'])) ?? (workers.length === 1 ? workers[0] : null);
    return worker ? { does: 'tell', worker } : null;
  }
  return null;
}

function firstWords(text: string): string {
  return text.split(/\s+/).slice(0, 5).join(' ').slice(0, 80);
}
