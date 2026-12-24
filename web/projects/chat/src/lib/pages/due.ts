import type { Later } from '../core/types';

const REPEATS: Record<NonNullable<Later['repeat']>, string> = {
  hourly: 'every hour',
  daily: 'every day',
  weekdays: 'every weekday',
  weekly: 'every week',
  monthly: 'every month',
};

export function describeRepeat(repeat: NonNullable<Later['repeat']>): string {
  return REPEATS[repeat];
}

/** When something will happen: `Today, 5:30 PM`. */
export function describeDue(at: Date, now: Date): string {
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((midnight(at) - midnight(now)) / 86_400_000);
  if (days <= 0) return `Today, ${time}`;
  if (days === 1) return `Tomorrow, ${time}`;
  const date = at.toLocaleDateString([], {
    weekday: 'long',
    ...(days < 7 ? {} : { day: 'numeric', month: 'long' }),
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
  return `${date}, ${time}`;
}
