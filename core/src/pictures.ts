import type { Database } from 'bun:sqlite';
import type { Tool } from './model.ts';

/** A photo that a capability found. The person sees it, and a model only ever gets to name it by `id`. */
export interface Found {
  /** What the capability knows it by. The same photo always has the same one. */
  id: string;
  /** When it was taken by the clock there: 2026-10-08T15:02, or 2026-10-08 when only the day is known. */
  taken?: string;
  place?: string;
  /** What's in it, for someone who can't see it. */
  about?: string;
  width?: number;
  height?: number;
  /** Where the app around Paper Aero shows it: a path on its own address, and what to call that. */
  opens?: { to: string; name: string };
}

/** A photo under an answer, as every device gets it. Its `id` is Paper Aero's own. */
export interface Picture {
  id: string;
  taken: string | null;
  place: string | null;
  about: string | null;
  width: number | null;
  height: number | null;
  opens: { to: string; name: string } | null;
}

export type PictureSize = 'small' | 'large';

export const SHOW_PHOTOS = 'show_photos';
const MOST_SHOWN = 60;
const TAKEN = /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?)?$/;

export const showPhotos: Tool = {
  type: 'function',
  function: {
    name: SHOW_PHOTOS,
    description:
      'Show photos to the person, under what you write. Call this when they asked to see photos, or when a photo is the answer. When every photo that came up fits, only set all: that is much quicker than writing ids. Otherwise give the ids of the photos that fit, as your search gave them, in the order to show them.',
    parameters: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: 'Every photo that came up while you worked on this' },
        ids: { type: 'array', items: { type: 'string' }, description: `At most ${MOST_SHOWN}. With all, the few to leave out.` },
      },
    },
  },
};

const ASKS_TO_SEE = /\b(show|see|look at|pull up|bring up|display)\b[^.?!\n]*\b(photo(graph)?s?|pictures?|pics?|images?|snapshots?)\b/i;

export const NONE_SHOWN =
  '(Not from them: they asked to see photos, and none is shown yet. Call show_photos now, with all when every one fits or else with the ids of those that do, then write your answer again. If none of them fits, only write your answer again.)';

const idsIn = (value: unknown): string[] => (Array.isArray(value) ? value : [value]).flatMap((id) => (typeof id === 'string' || typeof id === 'number' ? String(id).split(/[\s,]+/) : []));

export const asksToSee = (text: string): boolean => ASKS_TO_SEE.test(text);

interface Row extends Omit<Picture, 'opens'> {
  work: string;
  capability: string;
  ref: string;
  opens: string | null;
}

/** Which photos came up in each piece of work, or while Chat answered a question itself, and which of them are shown. The photos themselves stay where they are. */
export class Pictures {
  constructor(private readonly db: Database) {}

  found(work: string, capability: string, photos: Found[]): void {
    const keep = this.db.query(
      `INSERT INTO pictures (id, work, capability, ref, taken, place, about, width, height, opens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (work, capability, ref) DO UPDATE SET taken = excluded.taken, place = excluded.place, about = excluded.about,
         width = excluded.width, height = excluded.height, opens = excluded.opens`,
    );
    this.db.transaction(() =>
      photos.forEach(({ id, taken, place, about, width, height, opens }) =>
        keep.run(crypto.randomUUID(), work, capability, id, taken && TAKEN.test(taken) ? taken.slice(0, 16) : null, place ?? null, about ?? null, width ?? null, height ?? null, opens && isPath(opens.to) ? JSON.stringify(opens) : null),
      ),
    )();
  }

  /** Shows the ones it names, in that order, or all but those, and says what came of it. Only what really came up in this work can be shown. */
  pick(work: string, part: number, input: Record<string, unknown>): string {
    const ids = idsIn(input['ids'] ?? []);
    const wantsAll = input['all'] === true || input['all'] === 'true';
    const all = this.of(work);
    if (!all.length) return 'No photos have come up in this work yet, so none can be shown. Search for them first.';
    const wanted = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    const known = [...new Set(wanted.flatMap((id) => all.find(({ ref }) => sameRef(ref, id)) ?? []))];
    const strange = wanted.filter((id) => !all.some(({ ref }) => sameRef(ref, id)));
    const missed = strange.length ? ` These aren’t ids of photos that came up: ${strange.slice(0, 5).map((id) => JSON.stringify(id.slice(0, 80))).join(', ')}.` : '';
    const fits = wantsAll ? all.filter((each) => !known.includes(each)) : known;
    if (!fits.length) return wantsAll ? 'Nothing is shown, because you left all of them out.' : `Nothing is shown.${missed} Copy the ids exactly as your search gave them.`;
    const shown = fits.slice(0, MOST_SHOWN);
    this.set(part, work, shown);
    const left = fits.length - shown.length;
    return `The person will see ${shown.length === 1 ? 'this photo' : `these ${shown.length} photos`} under your answer.${left ? ` ${left} more didn’t fit, so say that there are more.` : ''}${missed} Don’t list them or link to them: say in a sentence or two what they are, and when they were taken if that isn’t what was asked for.`;
  }

  /** Those whose id or address is in the text, for a model that wrote them down instead of showing them. */
  pickNamed(work: string, part: number, text: string): void {
    if (this.isShown(work, part)) return;
    const named = this.of(work).filter(({ ref, opens }) => isIn(ref, text) || (opens !== null && isIn((JSON.parse(opens) as { to: string }).to, text)));
    if (named.length) this.set(part, work, named.slice(0, MOST_SHOWN));
  }

  /** A part that is written again starts without any. */
  clear(work: string, part: number): void {
    this.db.query('UPDATE pictures SET part = NULL, position = NULL WHERE work = ? AND part = ?').run(work, part);
  }

  /** The parts from this one on are no longer in the plan. */
  clearFrom(work: string, part: number): void {
    this.db.query('UPDATE pictures SET part = NULL, position = NULL WHERE work = ? AND part >= ?').run(work, part);
  }

  hasAny(work: string): boolean {
    return this.db.query('SELECT 1 FROM pictures WHERE work = ? LIMIT 1').get(work) !== null;
  }

  isShown(work: string, part: number): boolean {
    return this.db.query('SELECT 1 FROM pictures WHERE work = ? AND part = ? LIMIT 1').get(work, part) !== null;
  }

  shown(work: string): string[] {
    const rows = this.db.query('SELECT id FROM pictures WHERE work = ? AND part IS NOT NULL ORDER BY part, position').all(work);
    return (rows as { id: string }[]).map(({ id }) => id);
  }

  /** Where to get a photo. Only one that is under an answer can be got at all. */
  source(id: string): { capability: string; ref: string } | null {
    return this.db.query('SELECT capability, ref FROM pictures WHERE id = ? AND EXISTS (SELECT 1 FROM message_pictures WHERE picture = pictures.id)').get(id) as { capability: string; ref: string } | null;
  }

  private of(work: string): Row[] {
    return this.db.query('SELECT * FROM pictures WHERE work = ? ORDER BY rowid').all(work) as Row[];
  }

  private set(part: number, work: string, rows: Row[]): void {
    this.db.transaction(() => {
      this.clear(work, part);
      rows.forEach(({ id }, position) => this.db.query('UPDATE pictures SET part = ?, position = ? WHERE id = ?').run(part, position, id));
    })();
  }
}

/** The photos under one message. */
export function picturesUnder(db: Database, message: string): Picture[] {
  const rows = db
    .query(
      `SELECT p.id, p.taken, p.place, p.about, p.width, p.height, p.opens FROM message_pictures m JOIN pictures p ON p.id = m.picture
       WHERE m.message = ? ORDER BY m.position`,
    )
    .all(message) as Omit<Row, 'work' | 'capability' | 'ref'>[];
  return rows.map(({ opens, ...row }) => ({ ...row, opens: opens ? (JSON.parse(opens) as Picture['opens']) : null }));
}

/** A link only ever stays on the address of the app around Paper Aero. */
const isPath = (to: string): boolean => /^\/(?![/\\])[^\s\\]*$/.test(to);

/** A model may drop the start of an id such as `photos:41`, or keep brackets around it. */
function sameRef(ref: string, said: string): boolean {
  const bare = said.replace(/^[[("'`<]+|[\])"'`>]+$/g, '');
  return bare === ref || (ref.includes(':') && bare === ref.slice(ref.indexOf(':') + 1));
}

/** As a whole: `photos:4` isn't in `photos:41`. */
function isIn(ref: string, text: string): boolean {
  for (let at = text.indexOf(ref); at >= 0; at = text.indexOf(ref, at + 1)) {
    if (!/[\w-]/.test(text[at + ref.length] ?? '') && !/[\w-]/.test(text[at - 1] ?? '')) return true;
  }
  return false;
}
