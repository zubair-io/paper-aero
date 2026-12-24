import type { Notes, Note } from './notes.ts';
import { MAIN, type FileInfo, type Store } from './store.ts';

export interface Item {
  kind: 'note' | 'message' | 'file';
  id: string;
}

/** What the program put before the model for one answer. Never the model's own claim of what it used. */
export interface Mind {
  items: Item[];
  /** In characters. */
  used: number;
  room: number;
}

export interface InMind {
  /** What the newest answer was about. */
  about: string | null;
  used: number;
  room: number;
  notes: Note[];
  files: FileInfo[];
  /** How many messages it had in full, and where the first of them is. */
  messages: { count: number; from: number; since: number } | null;
  /** Known, but not before it: it comes back when they mention it. */
  aside: Note[];
}

/** Only ids are kept, and only for the newest answer, so what was deleted is really gone. */
export function saveMind(store: Store, answer: string, { items, used, room }: Mind): void {
  store.db
    .query(
      `INSERT INTO mind (place, answer, used, room, items) SELECT place, id, ?, ?, ? FROM messages WHERE id = ?
       ON CONFLICT (place) DO UPDATE SET answer = excluded.answer, used = excluded.used, room = excluded.room, items = excluded.items`,
    )
    .run(Math.round(used), Math.round(room), JSON.stringify(items), answer);
}

export function inMind(store: Store, notes: Notes, place = MAIN): InMind {
  const known = notes.current();
  const row = store.db.query('SELECT answer, used, room, items FROM mind WHERE place = ?').get(place) as { answer: string; used: number; room: number; items: string } | null;
  if (!row) return { about: null, used: 0, room: 0, notes: [], files: [], messages: null, aside: known };
  const items = JSON.parse(row.items) as Item[];
  const of = (kind: Item['kind']) => new Set(items.flatMap((item) => (item.kind === kind ? [item.id] : [])));
  const [there, said] = [of('note'), [...of('message')].flatMap((id) => store.message(id) ?? [])];
  const isThere = ({ id, aside }: Note) => there.has(id) && !aside;
  return {
    about: store.message(row.answer)?.subject ?? null,
    used: row.used,
    room: row.room,
    notes: known.filter(isThere),
    files: [...of('file')].flatMap((id) => {
      const file = store.file(id);
      if (!file) return [];
      const { text: _, ...info } = file;
      return [info];
    }),
    messages: said.length ? { count: said.length, from: Math.min(...said.map(({ ord }) => ord)), since: Math.min(...said.map(({ at }) => at)) } : null,
    aside: known.filter((note) => !isThere(note)),
  };
}
