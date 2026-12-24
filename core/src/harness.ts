import type { Ask, Capability } from './capability.ts';
import type { ToModel } from './door.ts';
import type { Turn } from './model.ts';
import type { StepFiles } from './step-files.ts';
import type { Message } from './store.ts';
import type { Worker } from './workers.ts';

/** The last thing asked of a harness in a step that made something. */
export const RECORD = `Now write the record of this step for someone who wasn't there and wants to use it, in under 100 words: what there is, how to run it, what it did when you ran it, and what doesn't work or wasn't tried. Leave out how you got there, your own test mistakes and the code.`;
/** Comes before how to do in words what the calls were for. */
export const PUT_AWAY = 'Your tool calls keep coming out broken, so nothing of them happened. Your tools are put away for this one answer. If you were writing a file, do this. If not, say in one line what you want to do next.';
/** Stands in for the record of a step that never came to its end. */
export const UNFINISHED = 'This step isn’t finished. The model stopped answering part-way through it.';

/**
 * How many characters may be sent once a call came out broken. Some providers say only that when the room for the answer
 * ran out in the middle of one, and a file of 120 lines takes about 3,000 tokens. Where that leaves 16,384 tokens for the
 * answer, room wasn't the trouble.
 */
export const withRoomToAnswer = (context: number): number => Math.max(context * 0.4, context - 16_384) * 3;

/** Where a step stopped to ask the person, and all it takes to go on from there, also after a restart. */
export interface Held {
  position: number;
  turns: Turn[];
  call: string;
  /** What happened with what it asked for, once that's known. */
  result: string | null;
  replies: string[];
}

/** What the person sees of a step while it's worked on, and in the end its record. */
export interface Words {
  readonly text: string;
  add(words: string): void;
  /** Takes back what it said, down to this. */
  backTo(text: string): void;
}

/** One step of a worker's work. */
export interface Step {
  worker: Worker;
  position: number;
  /** What the person reads that it's on. */
  doing: string;
  given: Capability[];
  /** The files picked for it, in a project. */
  files: StepFiles | null;
  /** Set when it goes on from a question. */
  held: Held | null;
  answers: Message[];
  words: Words;
  /** Changes what the person reads that it's on. */
  now(doing: string): void;
  /** For a harness that starts with nothing in mind: the whole task, what was said, the steps before, and what was wrong with this one. */
  brief(): string;
  model: ToModel;
  /** How often it may go back to the model. */
  most: number;
  signal: AbortSignal;
}

export type Outcome =
  | { how: 'finished'; made: boolean }
  | { how: 'asks'; held: Held; question: string }
  | { how: 'needs_yes'; held: Held; capability: Capability; tool: string; ask: Ask };

/**
 * What does a step: it goes back and forth between a model and tools until the step is finished. Everything around that
 * is the same for all of them and stays outside: picking files, checking the work, the record of what changed, the
 * person's questions and yes, stopping, and going on after a restart.
 */
export interface Harness {
  take(step: Step): Promise<Outcome>;
}

/** One that isn't part of Paper Aero. The person picks it for a project. */
export interface OtherHarness extends Harness {
  id: string;
  label: string;
  /** What is different with it, for the person who picks it. */
  about: string;
  /** Why it can't be used now, as a sentence. */
  why: string | null;
}
