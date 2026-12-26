import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { ask } from './git.ts';
import { remoteOf, topOf, type Project } from './project.ts';
import { FolderRecord, type LeftOut } from './record.ts';

/** A git repository, and how far it is from what is shared. */
export interface Repository {
  folder: string;
  name: string;
  branch: string;
  /** How many commits it lacks of `than`, going by the last time it was fetched. */
  behind: number;
  than: string;
}

/** What workers would get of a folder, before anyone adds it. */
export interface Look {
  /** What would be added. It isn't the folder that was asked about when that is a part of a repository. */
  folder: string;
  name: string;
  /** Set for a git repository: workers get its last commit. */
  repository: Repository | null;
  /** For a folder that isn't one. */
  files: number;
  bytes: number;
  leftOut: LeftOut[];
  /** How many more are left out than are listed. */
  more: number;
  /** Repositories in the folder, which are projects of their own. */
  inside: Repository[];
}

/** Beside the copies of workers. */
export const RECORDS = '.records';

export class FolderProblem extends Error {}

const DEEPEST = 3;
const MOST_LOOKED_AT = 3_000;
const MOST_FOUND = 300;
const MOST_LISTED = 200;
const MOST_INSIDE = 100;
const NOT_LOOKED_IN = new Set(['node_modules', 'dist', 'target', 'build', 'Library']);
const isInside = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** The folders on this computer that workers may change: git repositories, and folders someone picked, each with a record in `records`. */
export class Folders {
  private readonly known = new Map<string, FolderRecord>();

  constructor(private readonly records: string) {}

  /** What to work on there, or null when it's neither a repository nor a folder that was picked. */
  at(folder: string): Project | null {
    if (!existsSync(folder)) return null;
    const path = realpathSync(folder);
    const record = this.recordOf(path);
    if (record.isOn) return { name: basename(path), path, record };
    return topOf(path) === path ? { name: basename(path), path } : null;
  }

  /** Says what adding it would give workers. `bring` is what the person wants to give them although it was left out. */
  async look(folder: string, bring: string[] = []): Promise<Look> {
    const path = this.check(folder);
    const top = this.repositoryOf(path);
    if (top) return { folder: top, name: basename(top), repository: about(top), files: 0, bytes: 0, leftOut: [], more: 0, inside: [] };
    const { files, bytes, leftOut } = await this.recordOf(path).look(bring).catch(asProblem);
    // What the person can do something about comes first.
    const inOrder = [...leftOut.filter(({ may }) => may), ...leftOut.filter(({ may }) => !may)];
    return { folder: path, name: basename(path), repository: null, files, bytes, leftOut: inOrder.slice(0, MOST_LISTED), more: Math.max(0, inOrder.length - MOST_LISTED), inside: repositoriesIn([path]).filter((each) => each !== path).slice(0, MOST_INSIDE).map(about) };
  }

  /** Makes it a folder that workers may change, and gives what that is. */
  async add(folder: string, bring: string[] = []): Promise<Project> {
    const path = this.check(folder);
    const top = this.repositoryOf(path);
    if (top) return { name: basename(top), path: top };
    const record = this.recordOf(path);
    await record.look(bring).catch(asProblem);
    record.start(bring);
    return { name: basename(path), path, record };
  }

  /** For a folder that is named in the settings, where nobody is there to look first. */
  addListed(folder: string): Project | null {
    if (!existsSync(folder)) return null;
    const path = realpathSync(folder);
    if (!this.at(path) && !this.whyNot(path) && !this.repositoryOf(path)) this.recordOf(path).start([]);
    return this.at(path);
  }

  /** The folder itself is left as it is. */
  remove(folder: string): void {
    this.recordOf(folder).end();
  }

  private check(folder: string): string {
    if (!existsSync(folder) || !isFolder(folder)) throw new FolderProblem('There is no such folder.');
    const path = realpathSync(folder);
    const why = this.whyNot(path);
    if (why) throw new FolderProblem(why);
    return path;
  }

  private whyNot(path: string): string | null {
    if (isInside(realpathSync(homedir()), path)) return 'That holds your whole home folder. Pick a folder inside it.';
    const records = whereItIs(this.records);
    const own = basename(records) === RECORDS ? dirname(records) : records;
    if (isInside(own, path) || isInside(path, own)) return 'Paper Aero keeps its own things in there. Pick another folder.';
    return null;
  }

  /** Someone may keep their whole home in a repository, and nobody means that by picking a folder in it. */
  private repositoryOf(path: string): string | null {
    const top = topOf(path);
    return top && !this.whyNot(top) ? top : null;
  }

  private recordOf(path: string): FolderRecord {
    const record = this.known.get(path) ?? new FolderRecord(path, join(this.records, new Bun.CryptoHasher('sha256').update(path).digest('hex').slice(0, 16)));
    this.known.set(path, record);
    return record;
  }
}

/** The same project on another computer has the same one. A folder without a history of its own has none. */
export const remoteFor = ({ path, record }: Project): string | null => (record ? null : remoteOf(path));

/** Git repositories in these folders, not too deep. One inside another isn't found. */
export function repositoriesIn(folders: string[]): string[] {
  const found: string[] = [];
  let level = folders;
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
  return [...new Set(found)].sort((a, b) => basename(a).localeCompare(basename(b)));
}

function about(folder: string): Repository {
  const branch = ask('-C', folder, 'symbolic-ref', '--short', 'HEAD') ?? '';
  const main = ask('-C', folder, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD') ?? ['origin/main', 'origin/master'].find((each) => ask('-C', folder, 'rev-parse', '--verify', '--quiet', each));
  const behind = main ? Number(ask('-C', folder, 'rev-list', '--count', `HEAD..${main}`) ?? 0) : 0;
  return { folder, name: basename(folder), branch, behind, than: main ? main.replace(/^origin\//, '') : '' };
}

function asProblem(error: unknown): never {
  throw new FolderProblem(error instanceof Error ? error.message : 'That folder can’t be read.');
}

/** The real way to something that may not be there yet. */
function whereItIs(path: string): string {
  const at = resolve(path);
  return existsSync(at) || dirname(at) === at ? realpathSync(at) : join(whereItIs(dirname(at)), basename(at));
}

const isFolder = (folder: string): boolean => {
  try {
    readdirSync(folder);
    return true;
  } catch {
    return false;
  }
};

function foldersIn(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name);
  } catch {
    // Not every folder may be read.
    return [];
  }
}
