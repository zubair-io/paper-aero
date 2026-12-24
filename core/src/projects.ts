import type { Database } from 'bun:sqlite';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import type { Capability } from './capability.ts';
import type { Computers, LentProject, OtherComputer, Task } from './computers.ts';
import { ModelError } from './model.ts';
import { projectAt, remoteOf } from './project.ts';
import type { Worker } from './workers.ts';
import { canShut, describeShop, toolsHere, workshop } from './workshop.ts';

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
}

interface Place {
  project: string;
  computer: string;
  folder: string;
  listed: number;
}

export class ProjectProblem extends Error {}

/** The computer this home runs on. */
export const HOME = 'home';
export const NOT_ON = 'Projects aren’t switched on here.';
export const NO_WALLS = 'Commands can’t be shut in on this computer, so workers can’t change projects here. Linux needs bubblewrap for that.';

const DEEPEST = 3;
const MOST_LOOKED_AT = 3_000;
const MOST_FOUND = 300;
const NOT_LOOKED_IN = new Set(['node_modules', 'dist', 'target', 'build', 'Library']);

/**
 * Which projects there are, and which folder each one is in on each computer. Workers can change those, each in a copy
 * of its own on the computer it began on.
 */
export class Projects {
  /** By folder on this computer: what to work with there, or why that can't be done. */
  private shops = new Map<string, Capability | string>();
  private able: Capability[] = [];

  constructor(
    private readonly db: Database,
    private readonly computers: Computers,
    private readonly options: ProjectsOptions | null,
  ) {
    const listed = (options?.listed ?? []).flatMap((folder) => projectAt(folder) ?? []);
    db.transaction(() => {
      const kept = new Set(listed.map(({ path }) => path));
      this.places(HOME).filter(({ listed, folder }) => listed && !kept.has(folder)).forEach((place) => this.forget(place));
      listed.forEach(({ path }) => this.enterHere(path, true));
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

  /** What a worker can be given: one for each project there is a computer for. */
  capabilities(): Capability[] {
    return this.able;
  }

  all(): KnownProject[] {
    this.refresh();
    const others = this.computers.all();
    const places = this.places();
    return this.rows().map((row) => ({ ...row, places: places.filter(({ project }) => project === row.id).map((place) => this.about(place, others)) }));
  }

  /** Projects in the folders that may be looked in, that aren't there yet. */
  found(): { folder: string; name: string }[] {
    const known = new Set(this.places(HOME).map(({ folder }) => folder));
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
    this.enterHere(path, false);
    this.refresh();
  }

  /** The folder itself is left as it is. */
  remove(id: string, computer: string): void {
    const place = this.places(computer).find(({ project }) => project === id);
    if (!place) throw new ProjectProblem('That project isn’t there any more.');
    if (computer !== HOME) throw new ProjectProblem('That folder was picked on the other computer, so it has to be taken away there.');
    if (place.listed) throw new ProjectProblem('That project is in the settings of the app, so it has to be taken out there.');
    this.db.transaction(() => this.forget(place))();
    this.refresh();
  }

  /** Looks again at what every computer has, and what can be used. */
  refresh(): void {
    const others = this.computers.all().filter(({ isIn }) => isIn);
    this.db.transaction(() => {
      // Someone may have shared it since it was added, and it's that address another computer is matched by.
      this.places(HOME).filter(({ folder }) => existsSync(folder)).forEach(({ folder, project }) => this.db.query('UPDATE projects SET remote = ? WHERE id = ?').run(remoteOf(folder), project));
      const lent = new Set(others.flatMap(({ id, projects }) => projects.map(({ folder }) => keyOf(id, folder))));
      this.places().filter(({ computer, folder }) => computer !== HOME && !lent.has(keyOf(computer, folder))).forEach((place) => this.forget(place));
      others.forEach(({ id, projects }) => projects.forEach((each) => this.enter(id, each)));
    })();
    const places = this.places();
    this.shops = new Map(places.filter(({ computer }) => computer === HOME).map((place) => [place.folder, this.shopFor(place)]));
    this.able = this.rows().flatMap((row) => this.capability(row, places.filter(({ project }) => project === row.id), others) ?? []);
  }

  private about({ computer, folder, listed }: Place, others: OtherComputer[]): ProjectPlace {
    const why = computer === HOME ? this.shops.get(folder) : whyNot(others.find(({ id }) => id === computer), folder);
    return { computer, folder, works: typeof why !== 'string', why: typeof why === 'string' ? why : null, fromSettings: listed === 1 };
  }

  private capability({ name }: Row, places: Place[], others: OtherComputer[]): Capability | null {
    const usable = places.filter((place) => this.about(place, others).works);
    const inOrder = [...usable.filter(({ computer }) => computer === HOME), ...usable.filter(({ computer }) => computer !== HOME)];
    // One on a computer that is off stays, so that work on it can say so and go on later.
    const [first] = [...inOrder, ...places.filter(({ computer }) => computer !== HOME)];
    if (!first) return null;
    const there = others.find(({ id }) => id === first.computer);
    const { summary, about, ...rest } = describeShop(name, there?.tools ?? toolsHere());
    const where = there ? (usable.length ? ` It is on ${there.name}, another computer of theirs` : ` It can’t be changed now: ${whyNot(there, first.folder)} Tell them that instead of starting`) : '';
    const at = (worker: Worker) => this.placeOf(worker, places, first);
    const ask = <T extends Task>(worker: Worker, task: T, signal?: AbortSignal) => {
      const { computer, folder } = at(worker);
      return this.computers.ask(computer, folder, worker, task, signal);
    };
    const here = (worker: Worker): Capability | null => {
      const { computer, folder } = at(worker);
      if (computer !== HOME) return null;
      const shop = this.shops.get(folder);
      if (typeof shop !== 'object') throw new ModelError(`I can’t work on ${name}. ${shop ?? 'Its folder was taken away.'}`, false);
      return shop;
    };
    return {
      ...rest,
      summary: `${summary}${where && `.${where}`}`,
      about: there ? `${about}\nAll of this happens on ${there.name}, a computer with ${SYSTEM_NAMES[there.system]}.` : about,
      use: async (tool, input, context) => here(context.worker)?.use(tool, input, context) ?? ask(context.worker, { do: 'use', tool, input }, context.signal),
      now: async (worker) => here(worker)?.now!(worker) ?? ask(worker, { do: 'now' }),
      receipt: async (worker) => here(worker)?.receipt!(worker) ?? ask(worker, { do: 'receipt' }),
      whenDone: async (worker) => {
        const shop = here(worker);
        return shop ? shop.whenDone!(worker) : ask(worker, { do: 'whenDone' });
      },
      afterYes: async (input, context) => {
        const shop = here(context.worker);
        if (shop) return shop.afterYes!(input, context);
        // The question stays, so a yes to a computer that is off can be given again.
        return ask(context.worker, { do: 'afterYes', input }, context.signal).catch((error: unknown) => {
          if (context.signal.aborted || !(error instanceof ModelError)) throw error;
          return { said: error.message, blocked: true };
        });
      },
    };
  }

  /** A worker's copy is on one computer, so it stays with that one. */
  private placeOf({ id }: Worker, places: Place[], first: Place): Pick<Place, 'computer' | 'folder'> {
    const began = this.db.query('SELECT computer, folder FROM worker_places WHERE worker = ?').get(id) as Pick<Place, 'computer' | 'folder'> | null;
    if (began && places.some(({ computer, folder }) => computer === began.computer && folder === began.folder)) return began;
    if (began) throw new ModelError('The folder this work began in was taken away, so it can’t go on.', false);
    this.db.query('INSERT INTO worker_places (worker, computer, folder) VALUES (?, ?, ?)').run(id, first.computer, first.folder);
    return first;
  }

  private enterHere(path: string, listed: boolean): void {
    this.enter(HOME, { folder: path, name: basename(path), remote: remoteOf(path) }, listed);
  }

  /** The same remote on another computer is the same project. A second clone on one computer is one of its own. */
  private enter(computer: string, { folder, name, remote }: Pick<LentProject, 'folder' | 'name' | 'remote'>, listed = false): void {
    const places = this.places();
    const known = places.find((each) => each.computer === computer && each.folder === folder);
    if (known) {
      if (listed) this.db.query('UPDATE project_places SET listed = 1 WHERE computer = ? AND folder = ?').run(computer, folder);
      return;
    }
    const isThere = (id: string) => places.some((each) => each.project === id && each.computer === computer);
    const same = remote === null ? undefined : this.rows().find((row) => row.remote?.toLowerCase() === remote.toLowerCase() && !isThere(row.id));
    const project = same?.id ?? crypto.randomUUID();
    if (!same) this.db.query('INSERT INTO projects (id, name, remote, at) VALUES (?, ?, ?, ?)').run(project, this.freeName(name, folder), remote, Date.now());
    this.db.query('INSERT INTO project_places (computer, folder, project, listed) VALUES (?, ?, ?, ?)').run(computer, folder, project, listed ? 1 : 0);
  }

  private forget({ computer, folder }: Place): void {
    this.db.query('DELETE FROM project_places WHERE computer = ? AND folder = ?').run(computer, folder);
    this.db.query('DELETE FROM projects WHERE id NOT IN (SELECT project FROM project_places)').run();
  }

  /** Workers are given a project by its name, so no two have the same. */
  private freeName(plain: string, folder: string): string {
    const taken = new Set(this.rows().map(({ name }) => name.toLowerCase()));
    const parent = folder.split(/[/\\]/).at(-2);
    const candidates = [plain, ...(parent ? [`${parent}-${plain}`] : []), ...Array.from({ length: taken.size + 1 }, (_, i) => `${plain}-${i + 2}`)];
    return candidates.find((name) => !taken.has(name.toLowerCase()))!;
  }

  private shopFor({ project, folder, listed }: Place): Capability | string {
    if (!this.options) return NOT_ON;
    if (!canShut()) return NO_WALLS;
    if (!existsSync(folder)) return 'Its folder isn’t there now.';
    if (!listed && !this.isAllowed(folder)) return 'Its folder isn’t in a place Paper Aero may use any more.';
    if (projectAt(folder)?.path !== folder) return 'Its folder isn’t a git repository with a commit in it any more.';
    const before = this.shops.get(folder);
    if (typeof before === 'object') return before;
    const { name } = this.rows().find(({ id }) => id === project)!;
    return workshop({ folder: join(this.options.copies, project), project: { name, path: folder } })!;
  }

  private isAllowed(path: string): boolean {
    return this.parents().some((parent) => path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep));
  }

  private parents(): string[] {
    return (this.options?.within ?? []).filter((folder) => existsSync(folder)).map((folder) => realpathSync(folder));
  }

  private rows(): Row[] {
    return this.db.query('SELECT id, name, remote FROM projects ORDER BY name COLLATE NOCASE').all() as Row[];
  }

  private places(computer?: string): Place[] {
    const all = this.db.query('SELECT computer, folder, project, listed FROM project_places ORDER BY rowid').all() as Place[];
    return computer === undefined ? all : all.filter((place) => place.computer === computer);
  }
}

const SYSTEM_NAMES = { mac: 'macOS', linux: 'Linux', windows: 'Windows', other: 'a system I don’t know' };
const keyOf = (computer: string, folder: string): string => JSON.stringify([computer, folder]);

/** Null when it can be used. */
function whyNot(there: OtherComputer | undefined, folder: string): string | null {
  if (!there) return 'That computer isn’t connected any more.';
  if (!there.works) return there.why;
  const lent = there.projects.find((each) => each.folder === folder);
  if (!lent?.works) return lent?.why ?? 'Its folder was taken away.';
  return there.on ? null : `${there.name} is off.`;
}

function foldersIn(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name);
  } catch {
    // Not every folder may be read.
    return [];
  }
}
