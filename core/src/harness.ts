import type { Ask, Capability } from './capability.ts';
import type { Turn } from './model.ts';
import type { StepFiles } from './step-files.ts';
import type { Message } from './store.ts';
import type { Worker } from './workers.ts';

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
