import type { Database } from 'bun:sqlite';

/** What holds where no project has its own. */
const EVERYWHERE = '';

/** What the person picked for everything, and what they picked for one project instead. The nearest pick counts. */
export class Levels {
  private changes = 0;

  constructor(private readonly db: Database) {}

  /** Goes up with every change, for whoever keeps something that was worked out from these. */
  get version(): number {
    return this.changes;
  }

  /** What was picked for exactly this project, or for everything with null. Null when nothing was. */
  own(project: string | null, name: string): string | null {
    const row = this.db.query('SELECT value FROM choices WHERE place = ? AND name = ?').get(project ?? EVERYWHERE, name) as { value: string } | null;
    return row?.value ?? null;
  }

  nearest(project: string | null, name: string): string | null {
    return this.own(project, name) ?? this.own(null, name);
  }

  /** Null takes the pick back, so what holds for everything holds here too. */
  pick(project: string | null, name: string, value: string | null): void {
    this.db.query('DELETE FROM choices WHERE place = ? AND name = ?').run(project ?? EVERYWHERE, name);
    if (value !== null) this.db.query('INSERT INTO choices (place, name, value) VALUES (?, ?, ?)').run(project ?? EVERYWHERE, name, value);
    this.changes++;
  }

  /** Every project that has a pick of its own for one of these. */
  projectsWith(names: string[]): string[] {
    const rows = this.db.query('SELECT DISTINCT place FROM choices WHERE place <> ? AND name IN (SELECT value FROM json_each(?))').all(EVERYWHERE, JSON.stringify(names)) as { place: string }[];
    return rows.map(({ place }) => place);
  }

  /** Takes back this pick wherever it was made, or only where it has this value. */
  dropAll(name: string, value?: string): void {
    if (value === undefined) this.db.query('DELETE FROM choices WHERE name = ?').run(name);
    else this.db.query('DELETE FROM choices WHERE name = ? AND value = ?').run(name, value);
    this.changes++;
  }

  /** Takes back every pick whose name starts with this. */
  dropAllBelow(start: string): void {
    this.db.query('DELETE FROM choices WHERE substr(name, 1, length(?1)) = ?1').run(start);
    this.changes++;
  }

  /** Clears what was picked for projects that are gone. A piece of work can have picks too. */
  tidy(): void {
    this.db.query('DELETE FROM choices WHERE place <> ? AND place NOT IN (SELECT id FROM projects) AND place NOT IN (SELECT id FROM workers)').run(EVERYWHERE);
    this.changes++;
  }
}
