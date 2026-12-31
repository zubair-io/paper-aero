import type { Database } from 'bun:sqlite';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import type { Capability } from './capability.ts';
import { commandOf } from './check.ts';
import type { Answers, Computers, LentProject, OtherComputer, Task } from './computers.ts';
import { Folders, remoteFor, repositoriesIn, RECORDS, type Look } from './folders.ts';
import { asText } from './form.ts';
import type { Levels } from './levels.ts';
import { systemHere } from './here.ts';
import { ModelError, type Tool } from './model.ts';
import { partsNow, type Project } from './project.ts';
import { hasOwnRole, pickRole, roleIn, type Role } from './roles.ts';
import type { Worker } from './workers.ts';
import { asRun, canShut, carryOut, describeShop, isSeveral, SWIFT_SHUT_IN, toolsHere, TOO_OLD, workshop, type Shop } from './workshop.ts';

export interface ProjectsOptions {
  /** Where workers' copies are kept. */
  copies: string;
  /** Folders of projects that are always there, because whoever set this app up said so. */
  listed?: string[];
  /** Folders to look for more projects in. Only what is inside them can be added from a page. */
  within?: string[];
  /** Any folder can be added too, by a device where the person picks it themselves (`mayPick`). */
  anywhere?: boolean;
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
  /** What does the steps of work on it. Empty for Paper Aero's own way. */
  harness: string;
  /** How many minutes a worker's command may run on this computer. */
  minutes: number;
  /** How much workers may do in work on it. */
  role: Role;
  /** Which of those were picked for this project. The others are as they are everywhere. */
  own: { harness: boolean; minutes: boolean; role: boolean };
  /** Whether work on it may use the packages and compilers that are installed on this computer. */
  packages: boolean;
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

const HARNESS = 'harness';
const MINUTES = 'minutes';
const PACKAGES = 'packages ';
const CHECK = 'check ';
/** As much as a command for a check may be. */
const MOST_CHECK = 2_000;
/** How long a command of a worker may run. The first is for a project where nothing was picked. */
export const MAY_RUN = [2, 10, 30, 60];
const MINUTE_MS = 60_000;

/** A computer that doesn't know this yet does without. */
const unlessTooOld = (error: unknown): null => {
  if (error instanceof ModelError && error.message === TOO_OLD) return null;
  throw error;
};

/**
 * Which projects there are, and which folder each one is in on each computer. Workers can change those, each in a copy
 * of its own on the computer it began on.
 */
export class Projects {
  /** By folder on this computer: what to work with there, or why that can't be done. */
  private shops = new Map<string, Shop | string>();
  /** What was run on other computers since the last receipt, and the last thing on each. */
  private readonly tried = new Map<string, Tried[]>();
  private readonly last = new Map<string, Map<string, Tried>>();
  private able: Capability[] = [];
  /** Null when the app around this one has no place for workers to work in. */
  private readonly folders: Folders | null;

  constructor(
    private readonly db: Database,
    private readonly computers: Computers,
    private readonly options: ProjectsOptions | null,
    private readonly name: string,
    private readonly levels: Levels,
  ) {
    this.folders = options && new Folders(join(options.copies, RECORDS));
    const listed = (options?.listed ?? []).flatMap((folder) => this.folders!.addListed(folder) ?? []);
    db.transaction(() => {
      const kept = new Set(listed.map(({ path }) => path));
      this.places(HOME).filter(({ listed, folder }) => listed && !kept.has(folder)).forEach((place) => this.forget(place));
      listed.forEach((project) => this.enterHere(project, true));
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

  /** Whether folders are picked in the app on this computer, and not from what is in `within`. */
  get arePicked(): boolean {
    return this.options?.anywhere === true;
  }

  /** Why there is no project at all, for the person to read. Empty when there is one, or no computer to have one on. */
  whyNone(): string {
    if (this.rows().length) return '';
    const others = this.computers.all().filter(({ isIn }) => isIn);
    const there = others.find(({ on }) => on) ?? others[0];
    if (there) return `${there.name} is connected, but no folder on it is shared with me, so I can’t change any code or files there. Add the folder on ${there.name}, under Connections in the app that connects it, and then ask me again.`;
    return this.isOn ? 'No project has been added yet, so I can’t change any code or files of yours. Add one on the Connections page, and then ask me again.' : '';
  }

  /** The same, for a model that could otherwise start work that has nothing to work on. */
  notYet(): string {
    const why = this.whyNone();
    return why && `Workers can’t reach any project of theirs now. If they want something fixed or changed in a project, a repository or its code, start nothing and tell them this: ${why}`;
  }

  /** What a worker can be given: one for each project there is a computer for. */
  capabilities(): Capability[] {
    return this.able;
  }

  all(): KnownProject[] {
    this.refresh();
    const others = this.computers.all();
    const places = this.places();
    return this.rows().map((row) => ({ ...row, harness: this.harnessOf(row.id), minutes: this.minutesOf(row.id), role: roleIn(this.levels, row.id), own: { harness: this.levels.own(row.id, HARNESS) !== null, minutes: this.levels.own(row.id, MINUTES) !== null, role: hasOwnRole(this.levels, row.id) }, packages: this.mayUsePackages(row.id), places: places.filter(({ project }) => project === row.id).map((place) => this.about(place, others)) }));
  }

  /** Projects in the folders that may be looked in, that aren't there yet. */
  found(): { folder: string; name: string }[] {
    const known = new Set(this.places(HOME).map(({ folder }) => folder));
    return repositoriesIn(this.parents()).filter((folder) => !known.has(folder)).map((folder) => ({ folder, name: basename(folder) }));
  }

  /** What workers would get of a folder, before it's added. */
  look(folder: string, bring: string[], mayPick = false): Promise<Look> {
    return this.pickable(folder, mayPick).look(folder, bring);
  }

  async add(folder: string, bring: string[] = [], mayPick = false): Promise<void> {
    const folders = this.pickable(folder, mayPick);
    const { folder: path } = await folders.look(folder, bring);
    // It can be the repository around the one that was picked.
    this.pickable(path, mayPick);
    this.enterHere(await folders.add(path, bring), false);
    this.refresh();
  }

  private pickable(folder: string, mayPick: boolean): Folders {
    if (!this.folders) throw new ProjectProblem(NOT_ON);
    if (this.arePicked && mayPick) return this.folders;
    if (this.arePicked && !this.mayLook) throw new ProjectProblem('Projects are added in the Paper Aero app on this computer, where you pick the folder yourself.');
    if (!existsSync(folder) || !this.isAllowed(realpathSync(folder))) throw new ProjectProblem('That folder isn’t in a place Paper Aero may look for projects. Name the folder it’s in under PROJECTS_IN in the app’s settings, start the app again, and then add it.');
    return this.folders;
  }

  /** What holds for projects that have no pick of their own. */
  everywhere(): { harness: string; minutes: number; role: Role } {
    return { harness: this.harnessOf(null), minutes: this.minutesOf(null), role: roleIn(this.levels, null) };
  }

  /** Picks what does the steps of work, on one project or on all of them. Empty is Paper Aero's own way, and null takes the pick back. */
  use(id: string | null, harness: string | null): void {
    this.pick(id, HARNESS, harness);
  }

  /** Picks how long a command may run in work on one project, or on all of them. Null takes the pick back. */
  allow(id: string | null, minutes: number | null): void {
    if (minutes !== null && !MAY_RUN.includes(minutes)) throw new ProjectProblem(`Pick one of ${MAY_RUN.join(', ')} minutes.`);
    this.pick(id, MINUTES, minutes === null ? null : String(minutes));
  }

  /** Picks how much workers may do in work on one project, or in all work. Null takes the pick back. */
  hold(id: string | null, role: Role | null): void {
    if (id !== null && !this.has(id)) throw new ProjectProblem('That project isn’t there any more.');
    pickRole(this.levels, id, role);
  }

  /** Lets work on a project use its installed packages and the compilers in the person's home, or takes that back. */
  share(id: string, packages: boolean): void {
    this.checkIsHere(id, packages);
    this.db.query('DELETE FROM settings WHERE name = ?').run(PACKAGES + id);
    if (packages) this.db.query("INSERT INTO settings VALUES (?, 'yes')").run(PACKAGES + id);
    this.refresh();
  }

  /** How a project on this computer is checked: the command someone picked, and what its own files say. */
  async check(id: string): Promise<{ picked: string | null; found: string }> {
    this.checkIsHere(id, true);
    const { folder } = this.places(HOME).find(({ project }) => project === id)!;
    const here = this.folders?.at(folder);
    return { picked: this.pickedCheck(id), found: here ? await partsNow(here, systemHere()).then(commandOf, () => '') : '' };
  }

  /** Picks the command a project is checked with. Null goes back to what its own files say. */
  checkWith(id: string, command: string | null): void {
    this.checkIsHere(id, true);
    const line = command?.trim() ?? '';
    if (line.length > MOST_CHECK) throw new ProjectProblem('That command is too long. Put it in a script in the project, and give the command that runs it.');
    this.db.query('DELETE FROM settings WHERE name = ?').run(CHECK + id);
    if (line) this.db.query('INSERT INTO settings VALUES (?, ?)').run(CHECK + id, line);
  }

  private pickedCheck(id: string): string | null {
    return (this.db.query('SELECT value FROM settings WHERE name = ?').get(CHECK + id) as { value: string } | null)?.value ?? null;
  }

  private pick(id: string | null, what: string, value: string | null): void {
    if (id !== null) this.checkIsHere(id, Boolean(value));
    this.levels.pick(id, what, value);
    this.refresh();
  }

  private checkIsHere(id: string, onThisComputer: boolean): void {
    if (!this.has(id)) throw new ProjectProblem('That project isn’t there any more.');
    if (onThisComputer && !this.places(HOME).some(({ project }) => project === id)) throw new ProjectProblem('That only works for a project on the computer Paper Aero runs on.');
  }

  names(): Pick<KnownProject, 'id' | 'name'>[] {
    return this.rows().map(({ id, name }) => ({ id, name }));
  }

  has(id: string): boolean {
    return this.rows().some((row) => row.id === id);
  }

  private harnessOf(id: string | null): string {
    return this.levels.nearest(id, HARNESS) ?? '';
  }

  private minutesOf(id: string | null): number {
    return Number(this.levels.nearest(id, MINUTES) ?? MAY_RUN[0]);
  }

  private mayUsePackages(id: string): boolean {
    return this.db.query('SELECT 1 FROM settings WHERE name = ?').get(PACKAGES + id) !== null;
  }

  /** The folder itself is left as it is. */
  remove(id: string, computer: string): void {
    const place = this.places(computer).find(({ project }) => project === id);
    if (!place) throw new ProjectProblem('That project isn’t there any more.');
    if (computer !== HOME) throw new ProjectProblem('That folder was picked on the other computer, so it has to be taken away there.');
    if (place.listed) throw new ProjectProblem('That project is in the settings of the app, so it has to be taken out there.');
    this.db.transaction(() => this.forget(place))();
    this.folders?.remove(place.folder);
    this.refresh();
  }

  /** Looks again at what every computer has, and what can be used. */
  refresh(): void {
    const others = this.computers.all().filter(({ isIn }) => isIn);
    this.db.transaction(() => {
      // Someone may have shared it since it was added, and it's that address another computer is matched by.
      this.places(HOME).forEach(({ folder, project }) => {
        const here = this.folders?.at(folder);
        if (here) this.db.query('UPDATE projects SET remote = ? WHERE id = ?').run(remoteFor(here), project);
      });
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

  private capability({ id, name, remote }: Row, places: Place[], others: OtherComputer[]): Capability | null {
    const usable = places.filter((place) => this.about(place, others).works);
    const inOrder = [...usable.filter(({ computer }) => computer === HOME), ...usable.filter(({ computer }) => computer !== HOME)];
    // One on a computer that is off stays, so that work on it can say so and go on later.
    const [first] = [...inOrder, ...places.filter(({ computer }) => computer !== HOME)];
    if (!first) return null;
    const there = others.find(({ id }) => id === first.computer);
    const packages = !there && this.mayUsePackages(id);
    const { summary, about, tools, doing, ...rest } = describeShop(name, there?.tools ?? toolsHere(packages), there?.system ?? systemHere(), there ? undefined : this.minutesOf(id) * MINUTE_MS, packages, remote);
    const where = there ? (usable.length ? ` It is on ${there.name}, another computer of theirs` : ` It can’t be changed now: ${whyNot(there, first.folder)} Tell them that instead of starting`) : '';
    const names = this.namesOf(places, others);
    const also = inOrder.length > 1 ? inOrder : [];
    const at = (worker: Worker) => this.placeOf(worker, places, first);
    const elsewhere = also.map((place) => {
      const other = others.find(({ id }) => id === place.computer);
      return `${names.get(place.computer)} (${SYSTEM_NAMES[other?.system ?? systemHere()]}, with ${(other?.tools ?? toolsHere()).join(', ') || 'a plain shell'})`;
    });
    const off = places.filter((place) => !usable.includes(place)).map(({ computer }) => names.get(computer));
    return {
      ...rest,
      summary: `${summary}${where && `.${where}`}${also.length ? `. It can be tested on ${also.map(({ computer }) => names.get(computer)).join(' and ')} in the same work` : ''}`,
      about: [
        about,
        ...(there ? [`All of this happens on ${there.name}, a computer with ${SYSTEM_NAMES[there.system]}.`] : []),
        ...(also.length ? [`This project is on several computers: ${elsewhere.join('; ')}. run_on runs a command on another one of them, on your folder just as it is now, so there is nothing to copy. When you're done here, run the tests on each of the others too, unless the change can't behave differently there. Put what breaks right in your own folder and run it there again. Say in your record on which computers it was tested.`] : []),
        ...(this.hasSwiftElsewhere(also, first, others) ? [SWIFT_SHUT_IN] : []),
        ...(off.length && usable.length ? [`It is also on ${off.join(' and ')}, which can't be used now, so say that it wasn't tested there.`] : []),
      ].join('\n'),
      tools: also.length ? [...tools, runOn(also.map(({ computer }) => names.get(computer)!))] : tools,
      doing: (input) => `${doing(input)}${typeof input['computer'] === 'string' && typeof input['command'] === 'string' ? ` on ${input['computer'].slice(0, 60)}` : ''}`,
      use: async (tool, input, { worker, signal }) =>
        tool === RUN_ON ? this.tryOn(also.find(({ computer }) => names.get(computer) === input['computer']), names, at(worker), worker, asText(input['command']), signal) : this.have(at(worker), worker, { do: 'use', tool, input }, signal),
      now: async (worker, guide) => this.have(at(worker), worker, { do: 'now', ...(guide !== undefined && { guide }) }),
      filesFor: async (worker, texts) => this.have(at(worker), worker, { do: 'filesFor', texts }).catch(unlessTooOld),
      filesNow: async (worker, paths, room) => this.have(at(worker), worker, { do: 'filesNow', paths, room }),
      check: async (worker, signal) => this.have(at(worker), worker, { do: 'check' }, signal).catch(unlessTooOld),
      house: async (worker) => {
        const { computer, folder } = at(worker);
        const shop = this.shops.get(folder);
        return computer === HOME && typeof shop === 'object' ? shop.house!(worker) : null;
      },
      project: id,
      // What holds for every project is about the ones here. On another computer only Paper Aero's own way works.
      harness: there ? (this.levels.own(id, HARNESS) ?? '') : this.harnessOf(id),
      receipt: async (worker) => {
        const own = await this.have(at(worker), worker, { do: 'receipt' });
        const tried = this.tried.get(worker.id)?.splice(0) ?? [];
        return tried.length ? `${own.replace('It ran nothing in this part', 'It ran nothing else in this part')}\n\n<details>\n<summary>What it ran on other computers</summary>\n\n${tried.map(({ on, command, how }) => `- ${on}: ${asRun(command, how)}`).join('\n')}\n\n</details>` : own;
      },
      whenDone: async (worker, signal) => {
        const ask = await this.have(at(worker), worker, { do: 'whenDone' }, signal);
        const failed = [...(this.last.get(worker.id)?.values() ?? [])].filter(({ how }) => how !== 'worked');
        return ask && { ...ask, mind: [...ask.mind, ...failed.map(({ on, command, how, isOlder }) => `${isOlder ? 'One of the last things' : 'The last thing'} it ran on ${on} ${how}: ${command.replace(/\s+/g, ' ').slice(0, 120)}`)] };
      },
      afterYes: async (input, { worker, signal }) => {
        const place = at(worker);
        const after = this.have(place, worker, { do: 'afterYes', input }, signal);
        // The question stays, so a yes to a computer that is off can be given again.
        return place.computer === HOME ? after : after.catch((error: unknown) => {
          if (signal.aborted || !(error instanceof ModelError)) throw error;
          return { said: error.message, blocked: true };
        });
      },
    };
  }

  private hasSwiftElsewhere(places: Place[], first: Place, others: OtherComputer[]): boolean {
    return places.some(({ computer }) => {
      const { system, tools } = others.find(({ id }) => id === computer) ?? { system: systemHere(), tools: toolsHere() };
      return computer !== first.computer && system === 'mac' && tools.includes('swiftc');
    });
  }

  /** Has it done where the folder is. */
  private async have<T extends Task>({ computer, folder }: Pick<Place, 'computer' | 'folder'>, worker: Worker, task: T, signal = new AbortController().signal): Promise<Answers[T['do']]> {
    if (computer !== HOME) return this.computers.ask(computer, folder, worker, task, signal);
    const shop = this.shops.get(folder);
    if (typeof shop !== 'object') throw new ModelError(`I can’t work on that project. ${shop ?? 'Its folder was taken away.'}`, false);
    return (await carryOut(shop, task, worker, signal)) as Answers[T['do']];
  }

  /** What goes wrong here is told to the worker, because its own work can go on without this. */
  private async tryOn(there: Place | undefined, names: Map<string, string>, own: Pick<Place, 'computer' | 'folder'>, worker: Worker, command: string, signal: AbortSignal): Promise<string> {
    if (!there) return `There is no such computer to run it on. Use one of these: ${[...names.values()].join(', ')}.`;
    if (there.computer === own.computer) return 'Your own folder is on that computer, so use run.';
    if (!command) return 'There was no command.';
    const on = names.get(there.computer)!;
    try {
      const known = await this.have(there, worker, { do: 'known' }, signal);
      const pack = await this.have(own, worker, { do: 'pack', known }, signal);
      if (!pack) return `Nothing was run. The project on ${on} shares no commit with this one, so it may be another project, or far behind.`;
      const said = await this.have(there, worker, { do: 'try', pack, command }, signal);
      const how = /^It (.+)\.$/m.exec(said)?.[1] ?? 'ended';
      const run = { on, command, how };
      this.tried.set(worker.id, [...(this.tried.get(worker.id) ?? []), run]);
      const before = this.last.get(worker.id)?.get(there.computer);
      const stillFailed = how === 'worked' && isSeveral(command) && before && before.how !== 'worked';
      this.last.set(worker.id, new Map(this.last.get(worker.id)).set(there.computer, stillFailed ? { ...before, isOlder: true } : run));
      return `On ${on}: ${said}`;
    } catch (error) {
      if (signal.aborted) throw error;
      return `Nothing can be said of ${on}: ${error instanceof Error ? error.message : 'it didn’t work.'} Don’t say it was tested there.`;
    }
  }

  /** What to call each computer that has it. No two are called the same, because a worker picks one by its name. */
  private namesOf(places: Place[], others: OtherComputer[]): Map<string, string> {
    return places.reduce((names, { computer }) => {
      const plain = computer === HOME ? this.name : (others.find(({ id }) => id === computer)?.name ?? 'Another computer');
      const taken = new Set(names.values());
      const free = [plain, ...places.map((_, i) => `${plain} ${i + 2}`)].find((each) => !taken.has(each))!;
      return new Map(names).set(computer, free);
    }, new Map<string, string>());
  }

  /** A worker's copy is on one computer, so it stays with that one. */
  private placeOf({ id }: Worker, places: Place[], first: Place): Pick<Place, 'computer' | 'folder'> {
    const began = this.db.query('SELECT computer, folder FROM worker_places WHERE worker = ?').get(id) as Pick<Place, 'computer' | 'folder'> | null;
    if (began && places.some(({ computer, folder }) => computer === began.computer && folder === began.folder)) return began;
    if (began) throw new ModelError('The folder this work began in was taken away, so it can’t go on.', false);
    this.db.query('INSERT INTO worker_places (worker, computer, folder) VALUES (?, ?, ?)').run(id, first.computer, first.folder);
    return first;
  }

  private enterHere(project: Project, listed: boolean): void {
    this.enter(HOME, { folder: project.path, name: project.name, remote: remoteFor(project) }, listed);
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
    const unused = this.db.query('DELETE FROM settings WHERE substr(name, 1, length(?1)) = ?1 AND substr(name, length(?1) + 1) NOT IN (SELECT id FROM projects)');
    unused.run(PACKAGES);
    unused.run(CHECK);
    this.levels.tidy();
  }

  /** Workers are given a project by its name, so no two have the same. */
  private freeName(plain: string, folder: string): string {
    const taken = new Set(this.rows().map(({ name }) => name.toLowerCase()));
    const parent = folder.split(/[/\\]/).at(-2);
    const candidates = [plain, ...(parent ? [`${parent}-${plain}`] : []), ...Array.from({ length: taken.size + 1 }, (_, i) => `${plain}-${i + 2}`)];
    return candidates.find((name) => !taken.has(name.toLowerCase()))!;
  }

  private shopFor({ project, folder, listed }: Place): Shop | string {
    if (!this.options || !this.folders) return NOT_ON;
    if (!canShut()) return NO_WALLS;
    if (!existsSync(folder)) return 'Its folder isn’t there now.';
    if (!listed && !this.arePicked && !this.isAllowed(folder)) return 'Its folder isn’t in a place Paper Aero may use any more.';
    const here = this.folders.at(folder);
    if (here?.path !== folder) return 'Its folder isn’t a git repository with a commit in it any more. Take it off and add it again.';
    const before = this.shops.get(folder);
    if (typeof before === 'object') return before;
    const { name } = this.rows().find(({ id }) => id === project)!;
    return workshop({ folder: join(this.options.copies, project), project: { ...here, name }, longestMs: () => this.minutesOf(project) * MINUTE_MS, withPackages: () => this.mayUsePackages(project), checkWith: () => this.pickedCheck(project) ?? '' })!;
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

interface Tried {
  on: string;
  command: string;
  how: string;
  /** Others came after it, but none showed that things work now. */
  isOlder?: true;
}

const RUN_ON = 'run_on';
const runOn = (computers: string[]): Tool => ({
  type: 'function',
  function: {
    name: RUN_ON,
    description: 'Run a shell command on another computer, on your folder just as it is now. What it changes there never comes back. It has no network and is stopped after two minutes.',
    parameters: { type: 'object', properties: { computer: { type: 'string', enum: computers }, command: { type: 'string', description: 'One command line' } }, required: ['computer', 'command'] },
  },
});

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
