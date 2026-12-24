import type { Worker } from '../core/types';
import { howItGoes, newsOf } from './ready-lines';

/** What Talk needs to know of the conversation to speak about its workers. */
export interface Work {
  connected(): boolean;
  workers(): Worker[];
  worker(id: string): Worker | undefined;
}

type Seen = Pick<Worker, 'state' | 'rev'>;

/** Speaks about workers from their saved state, and only while that state is known to be current. */
export class WorkAloud {
  /** What each worker was last known to do, so that only what changes while talking is news. */
  private readonly seen = new Map<string, Seen>();

  constructor(
    private readonly work: Work,
    private readonly tell: (line: () => string | null) => void,
  ) {}

  status(text: string): string | null {
    return this.work.connected() ? howItGoes(text, this.work.workers()) : null;
  }

  /** Call when a worker, the connection or the talking changes. */
  notice(isTalking: boolean): void {
    if (!this.work.connected()) return;
    this.work.workers().forEach((worker) => {
      const before = this.seen.get(worker.id);
      // What needs a yes is told also when it was waiting already, and again when it asks something else.
      const isNews =
        worker.state === 'needs_you' ? before?.rev !== worker.rev : before && before.state !== worker.state;
      if (!isTalking && worker.state === 'needs_you') return;
      this.seen.set(worker.id, { state: worker.state, rev: worker.rev });
      if (isTalking && isNews) this.tell(() => this.stillNews(worker, before));
    });
  }

  /** The news about a worker, unless it has moved on since. */
  private stillNews({ id, rev, state }: Worker, before: Seen | undefined): string | null {
    if (!this.work.connected()) {
      // Not told, so it's news again once the connection is back.
      if (before) this.seen.set(id, before);
      else this.seen.delete(id);
      return null;
    }
    const now = this.work.worker(id);
    return now && now.state === state && (state !== 'needs_you' || now.rev === rev) ? newsOf(now) : null;
  }
}
