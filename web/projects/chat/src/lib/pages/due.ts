import { HttpClient } from '@angular/common/http';
import { effect, inject, signal, type Signal } from '@angular/core';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import type { Later } from '../core/types';

export const KINDS: Record<Later['kind'], string> = { timer: 'Timer', reminder: 'Reminder', work: 'Work' };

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

export function nameLater({ kind, what }: Later): string {
  return what || KINDS[kind];
}

/** What is set for later, soonest first and kept up to date, for a page where it isn't the main thing. */
export function readLaters(): Signal<Later[]> {
  const [http, places, conversation] = [inject(HttpClient), inject(Places), inject(Conversation)];
  const laters = signal<Later[]>([]);
  effect((onCleanup) => {
    conversation.latersChanged();
    const reading = http.get<{ laters: Later[] }>(places.api('/laters')).subscribe({
      next: (now) => laters.set(now.laters),
      error: () => {},
    });
    onCleanup(() => reading.unsubscribe());
  });
  return laters.asReadonly();
}
