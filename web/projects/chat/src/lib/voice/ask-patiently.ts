/** No answer at all, or one from something in front of the home that gave up waiting for it. */
const STILL_ARRIVING = [0, 502, 504, 524];
const MOST_WAIT_MS = 30_000;
const LONGEST_MS = 10 * 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Asks the home for a file it may still be downloading itself. That can take longer than a connection is
 * kept open, and the home goes on with it meanwhile, so a lost connection only means asking again.
 */
export async function askPatiently<T>(
  ask: () => Promise<T>,
  isWanted: () => boolean,
  wait: (ms: number) => Promise<void> = sleep,
  now: () => number = () => performance.now(),
): Promise<T> {
  const until = now() + LONGEST_MS;
  for (let tries = 1; ; tries++) {
    try {
      return await ask();
    } catch (error) {
      const { status } = error as { status?: number };
      if (!STILL_ARRIVING.includes(status!) || !isWanted()) throw error;
      const pause = Math.min(1000 * 2 ** tries, MOST_WAIT_MS);
      if (now() + pause > until) throw error;
      await wait(pause);
      if (!isWanted()) throw error;
    }
  }
}
