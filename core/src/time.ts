/** What the clock on the wall shows there, written down as if it were UTC, so days can be counted without the zone. */
export function wallOf(at: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((each) => each.type === type)!.value);
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
}

/** When the clock there shows this. A time the clock skips in spring is an hour later, and of one it shows twice it's the first. */
export function instantOf(wall: number, tz: string): number {
  const offset = (at: number) => wallOf(at, tz) - at;
  const day = 24 * 3_600_000;
  const [before, after] = [offset(wall - day), offset(wall + day)];
  const early = wall - before;
  return offset(early) === before ? early : offset(wall - after) === after ? wall - after : early;
}

export function describeTime(now: Date, tz: string): string {
  const time = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: tz }).format(now);
  return `${time} (${tz})`;
}
