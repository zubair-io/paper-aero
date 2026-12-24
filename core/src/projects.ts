import type { Database } from 'bun:sqlite';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import type { Capability } from './capability.ts';
import { projectAt, remoteOf } from './project.ts';
import { canShut, workshop } from './workshop.ts';

export interface ProjectsOptions {
  /** Where workers' copies are kept. */
  copies: string;
  /** Folders of projects that are always there, because whoever set this app up said so. */
  listed?: string[];
  /** Folders to look for more projects in. Only what is inside them can be added from a page. */
  within?: string[];
}

export interface ProjectPlace {
  computer: string;
  folder: string;
  works: boolean;
  /** Why workers can't use it there, as a sentence. */
  why: string | null;
  fromSettings: boolean;
}

export interface KnownProject {
  id: string;
  name: string;
  /** Where it's shared, such as github.com/ada/calculator. */
  remote: string | null;
  places: ProjectPlace[];
}

interface Row {
  id: string;
  name: string;
  remote: string | null;
  folder: string;
  listed: number;
}

export class ProjectProblem extends Error {}

/** The computer this home runs on. */
export const HOME = 'home';
export const NO_WALLS = 'Commands can’t be shut in on this computer, so workers can’t change projects here. Linux needs bubblewrap for that.';

const DEEPEST = 3;
const MOST_LOOKED_AT = 3_000;
const MOST_FOUND = 300;
const NOT_LOOKED_IN = new Set(['node_modules', 'dist', 'target', 'build', 'Library']);

/** Which projects there are and which folder each one is in. Workers can change those, each in a copy of its own. */
export class Projects {
  private shops = new Map<string, Capability | string>();

  constructor(
    private readonly db: Database,
    private readonly options: ProjectsOptions | null,
  ) {
    if (!options) return;
    const listed = (options.listed ?? []).flatMap((folder) => projectAt(folder) ?? []);
    db.transaction(() => {
      const kept = new Set(listed.map(({ path }) => path));
      this.rows().filter(({ listed, folder }) => listed && !kept.has(folder)).forEach(({ id }) => this.forget(id));
      listed.forEach(({ path }) => this.enter(path, true));
    })();
    this.refresh();
  }

  /** False when the app around this one has no place for workers to work in. */
  get isOn(): boolean {
    return this.options !== null;
  }

  get mayLook(): boolean {
    return Boolean(this.options?.within?.length);
  }

  /** What a worker can be given: one for each project that can be used now. */
  capabilities(): Capability[] {
    return [...this.shops.values()].filter((shop) => typeof shop !== 'string');
  }

  all(): KnownProject[] {
    this.refresh();
    return this.rows().map(({ id, name, remote, folder, listed }) => {
      const shop = this.shops.get(id);
      return { id, name, remote, places: [{ computer: HOME, folder, works: typeof shop === 'object', why: typeof shop === 'string' ? shop : null, fromSettings: listed === 1 }] };
    });
  }

  /** Projects in the folders that may be looked in, that aren't there yet. */
  found(): { folder: string; name: string }[] {
    const known = new Set(this.rows().map(({ folder }) => folder));
    const found: string[] = [];
    let level = this.parents();
    let looked = 0;
    for (let depth = 0; depth <= DEEPEST && level.length; depth++) {
      const next: string[] = [];
      for (const folder of level) {
        if (++looked > MOST_LOOKED_AT || found.length >= MOST_FOUND) break;
        const inside = foldersIn(folder);
        // A second working folder of the same repository has a file there instead, and isn't another project.
        if (inside.includes('.git')) found.push(folder);
        else next.push(...inside.filter((name) => !name.startsWith('.') && !NOT_LOOKED_IN.has(name)).map((name) => join(folder, name)));
      }
      level = next;
    }
    return [...new Set(found)].filter((folder) => !known.has(folder)).map((folder) => ({ folder, name: basename(folder) })).sort((a, b) => a.name.localeCompare(b.name));
  }

  add(folder: string): void {
    const path = existsSync(folder) ? realpathSync(folder) : null;
    if (!path || !this.isAllowed(path)) throw new ProjectProblem('That folder isn’t in a place Paper Aero may look for projects. Name the folder it’s in under PROJECTS_IN in the app’s settings, start the app again, and then add it.');
    if (projectAt(path)?.path !== path) throw new ProjectProblem('That isn’t the top folder of a git repository with a commit in it, so workers can’t change it.');
    this.enter(path, false);
    this.refresh();
  }

  /** The folder itself is left as it is. */
  remove(id: string): void {
    const row = this.rows().find((each) => each.id === id);
    if (!row) throw new ProjectProblem('That project isn’t there any more.');
    if (row.listed) throw new ProjectProblem('That project is in the settings of the app, so it has to be taken out there.');
    this.forget(id);
    this.refresh();
  }

  private enter(path: string, listed: boolean): void {
    const known = this.rows().find(({ folder }) => folder === path);
    if (known) {
      if (listed) this.db.query('UPDATE projects SET listed = 1 WHERE id = ?').run(known.id);
      return;
    }
    this.db
      .query('INSERT INTO projects (id, name, remote, folder, listed, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), this.freeName(path), remoteOf(path), path, listed ? 1 : 0, Date.now());
  }

  private forget(id: string): void {
    this.db.query('DELETE FROM projects WHERE id = ?').run(id);
  }

  /** Workers are given a project by its name, so no two have the same. */
  private freeName(path: string): string {
    const taken = new Set(this.rows().map(({ name }) => name.toLowerCase()));
    const plain = basename(path);
    const candidates = [plain, `${basename(dirname(path))}-${plain}`, ...Array.from({ length: taken.size + 1 }, (_, i) => `${plain}-${i + 2}`)];
    return candidates.find((name) => !taken.has(name.toLowerCase()))!;
  }

  private refresh(): void {
    const rows = this.options ? this.rows() : [];
    this.shops = new Map(rows.map((row) => [row.id, this.shopFor(row)]));
  }

  private shopFor({ id, name, folder, listed }: Row): Capability | string {
    if (!canShut()) return NO_WALLS;
    if (!existsSync(folder)) return 'Its folder isn’t there now.';
    if (!listed && !this.isAllowed(folder)) return 'Its folder isn’t in a place Paper Aero may use any more.';
    if (projectAt(folder)?.path !== folder) return 'Its folder isn’t a git repository with a commit in it any more.';
    const before = this.shops.get(id);
    return typeof before === 'object' ? before : workshop({ folder: join(this.options!.copies, id), project: { name, path: folder } })!;
  }

  private isAllowed(path: string): boolean {
    return this.parents().some((parent) => path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep));
  }

  private parents(): string[] {
    return (this.options?.within ?? []).filter((folder) => existsSync(folder)).map((folder) => realpathSync(folder));
  }

  private rows(): Row[] {
    return this.db.query('SELECT id, name, remote, folder, listed FROM projects ORDER BY name COLLATE NOCASE').all() as Row[];
  }
}

function foldersIn(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name);
  } catch {
    // Not every folder may be read.
    return [];
  }
}
