import type { Picture } from './types';

/** “Thursday, 8 October” the way they write it, with the year when it isn't this one. */
export function dayOf({ taken }: Picture, now = new Date()): string {
  const [year, month, day] = (taken?.slice(0, 10) ?? '').split('-').map(Number);
  if (!year || !month || !day) return '';
  return new Date(year, month - 1, day).toLocaleDateString([], {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: year === now.getFullYear() ? undefined : 'numeric',
  });
}

export function timeOf({ taken }: Picture): string {
  const [hour, minute] = (taken?.slice(11) ?? '').split(':').map(Number);
  if (hour === undefined || minute === undefined) return '';
  return new Date(2000, 0, 1, hour, minute).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export const describePhoto = (photo: Picture): string =>
  [photo.about ?? 'Photo', dayOf(photo), photo.place].filter(Boolean).join(', ');
