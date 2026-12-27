/** Who goes first when a provider can only do so much at once. A higher one makes a lower one step aside. */
export const NOW = 3;
/** Work that is over in a moment, and that somebody is waiting for. */
export const ASKED = 2;
export const SOON = 1;
export const LATER = 0;
export type Priority = typeof NOW | typeof ASKED | typeof SOON | typeof LATER;

/** The work was asked to make room. It isn't an error: do it again when there's a place. */
export class SteppedAside extends Error {}

interface Waiting {
  priority: Priority;
  start: (place: AbortController) => void;
}

/**
 * One provider's places. Work in the background gives its place up the moment an answer needs it, so a
 * computer that runs one model at a time still answers right away.
 */
export class Lane {
  private readonly running = new Map<AbortController, Priority>();
  private waiting: Waiting[] = [];

  constructor(public slots: number) {}

  get full(): boolean {
    return this.running.size >= this.slots;
  }

  async run<T>(priority: Priority, signal: AbortSignal, act: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const place = await this.wait(priority, signal);
    try {
      return await act(AbortSignal.any([signal, place.signal]));
    } catch (error) {
      if (place.signal.aborted && !signal.aborted) throw new SteppedAside();
      throw error;
    } finally {
      this.running.delete(place);
      this.next();
    }
  }

  private wait(priority: Priority, signal: AbortSignal): Promise<AbortController> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const leave = () => {
        this.waiting = this.waiting.filter((other) => other !== waiting);
        reject(signal.reason);
      };
      const waiting: Waiting = {
        priority,
        start: (place) => {
          signal.removeEventListener('abort', leave);
          resolve(place);
        },
      };
      signal.addEventListener('abort', leave, { once: true });
      const behind = this.waiting.findIndex((other) => other.priority < priority);
      this.waiting.splice(behind === -1 ? this.waiting.length : behind, 0, waiting);
      this.next();
    });
  }

  private next(): void {
    while (this.waiting.length && this.running.size < this.slots) {
      const { priority, start } = this.waiting.shift()!;
      const place = new AbortController();
      this.running.set(place, priority);
      start(place);
    }
    const leaving = [...this.running.keys()].filter(({ signal }) => signal.aborted).length;
    this.waiting.slice(leaving).forEach(({ priority }) => {
      const [lowest] = [...this.running]
        .filter(([place, other]) => !place.signal.aborted && other < priority)
        .sort(([, a], [, b]) => a - b);
      lowest?.[0].abort();
    });
  }
}
