import type { Tool } from './model.ts';
import type { Worker } from './workers.ts';

/**
 * Something a worker can do beyond thinking. The app around Paper Aero hands these in, so new ones
 * don't change the core.
 */
export interface Capability {
  name: string;
  /** For the main conversation, to decide who gets it: "web: search the web and read pages". */
  summary: string;
  /** For the worker that has it. */
  about: string;
  tools: Tool[];
  /** True when it brings in text from outside. A worker that has one can't also look through private things. */
  readsOutside: boolean;
  /** What it's doing with this input, for the status line: `Reading example.com`. */
  doing(input: Record<string, unknown>): string;
  /** True when it makes things instead of writing about them, so its words are a record of what it did. */
  handsOn?: boolean;
  /** How things stand before a part begins, so it doesn't have to go and look. */
  now?(worker: Worker): string;
  /** What really happened since the last time this was called, as this program saw it. Added to the worker's own words. */
  receipt?(worker: Worker): string;
  /** How to do in plain words what a call keeps failing at, for a model whose calls get lost. */
  inWords?: string;
  /** The steps it wrote that way. */
  fromWords?(said: string): { tool: string; input: Record<string, unknown> }[];
  use(tool: string, input: Record<string, unknown>, context: Use): Promise<string>;
}

export interface Use {
  worker: Worker;
  signal: AbortSignal;
  /**
   * Told about each page that was really read, so nothing else can be given as a source. What it answers stands in for
   * the page. `more` reads other passages of the same page.
   */
  opened?: (link: string, page: string, more: (lookFor: string) => Promise<string>) => Promise<string>;
}
