import { dlopen } from 'bun:ffi';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { addedError, changeOf, commandOf, firstError, lineOf, noteOf, plainly, partsFor, partsOf, type Checked, type Part } from './check.ts';
import type { After, Ask, Capability, Guest, House, Use } from './capability.ts';
import type { System, Task } from './computers.ts';
import { findFiles, sentSize, type FileNow, type PastChange } from './step-files.ts';
import { asText } from './form.ts';
import { systemHere } from './here.ts';
import type { Tool } from './model.ts';
import { bringPackages, compilersAtHome, hasPackages, takePackages, toolSettings, toolsPaths, whyNotCopied } from './packages.ts';
import { Copy, Mirror, remoteOf, type Offer, type Pack, type Project } from './project.ts';
import { keyIn, type LeftOut } from './record.ts';
import { hostOf, ReviewProblem, type Hub, type Review } from './review.ts';
import type { Worker } from './workers.ts';

export interface WorkshopOptions {
  /** Each worker that builds gets a folder of its own in here, and can touch nothing else. */
  folder: string;
  /** How long a command may run, asked for again each time. */
  longestMs?: () => number;
  /** Whether the project's installed packages and the compilers in the person's home may be used, asked for again each time. */
  withPackages?: () => boolean;
  /** The command the person picked to check the project with, or empty to go by the project's own files. Asked for again each time. */
  checkWith?: () => string;
  /** The least time a project's own check gets. For tests. */
  checkMs?: number;
  /** Work on this project, in a copy of its own, instead of starting from nothing. */
  project?: Project;
  /** What GitHub is asked with. For tests. */
  hub?: Hub;
}

/** What a project's folder can do for workers, also for one whose own copy is on another computer. */
export interface Shop extends Capability {
  known(worker: Worker): Promise<string[]>;
  pack(worker: Worker, known: string[]): Promise<Pack | null>;
  /** Runs a command on what is in the pack, in a folder kept for that. */
  tryOut(worker: Worker, pack: Pack, command: string, signal: AbortSignal): Promise<string>;
}

/**
 * The command line that runs `command` shut in to one folder. `reads` is what it may read besides that, and `path` is
 * where it finds programs. That may name folders the worker can write to, so it's only for inside the walls.
 */
type Shut = (inside: string, command: string, path: string, reads: string[], guest?: Guest) => string[];

const TIMEOUT_MS = 120_000;
/** As it's told to whoever has to work within it. */
export const inMinutes = (ms: number): string => `${Math.round(ms / 60_000)} minutes`;
const CHECK_TIMEOUT_MS = 600_000;
const MOST_OUTPUT = 5_000;
/** Enough of what a check prints to tell which errors are new. */
const MOST_COMPARED = 1_000_000;
const MOST_READ = 9_000;
const MOST_FILE = 200_000;
const MOST_LISTED = 3_000;
const MOST_SEEN = 50_000;
const MOST_FOUND = 60;
const MOST_GUIDE = 3_000;
const GUIDES = ['AGENTS.md', 'CLAUDE.md'];
const MOST_NAMED = 8;
const TRIED_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const NOT_LISTED = new Set(['node_modules', '.git', '.build', '.tmp', 'dist', 'target']);

/** Some models can't write a long file inside a tool call: the call comes out broken, every time. In plain words it always works. */
const FILE_IN_WORDS = `Write the file in your answer instead of calling write_file, exactly like this, and it is saved:
FILE: src/main.ts
all of the file
END FILE`;

class Refused extends Error {}

const text = (description: string) => ({ type: 'string', description });
const tool = (name: string, description: string, properties: Record<string, object>, required: string[]): Tool => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const PATH_IN = 'Where it is in your folder, such as src/main.ts';
const toolsFor = (longestMs: number) => [
  // Some models can't write a call that takes nothing, so this one always takes something.
  tool('list_files', 'See the files in your folder.', { path: text('Which folder in it. "." for all of it.') }, ['path']),
  tool('search_files', 'Find words in the files of your folder. Gives each file, line number and line.', { words: text('The exact words, not a pattern'), path: text('Which folder or file to look in. "." for all of it.') }, ['words']),
  tool('read_file', 'Read a file, with line numbers.', { path: text(PATH_IN), from_line: { type: 'integer' } }, ['path']),
  tool('write_file', 'Create a file, or replace all of it.', { path: text(PATH_IN), text: text('All of the file') }, ['path', 'text']),
  tool(
    'change_file',
    'Replace one piece of a file. Better than write_file for a small change.',
    { path: text(PATH_IN), old: text('The exact words there now, without line numbers. They must appear once.'), new: text('What to put there') },
    ['path', 'old', 'new'],
  ),
  tool('run', `Run a shell command in your folder and see what it prints. It has no network and is stopped after ${inMinutes(longestMs)}.`, { command: text('One command line') }, ['command']),
];

/** Swift shuts macros and packages in by itself, and that can't be done twice. */
export const SWIFT_SHUT_IN = 'Swift on a Mac: use `swiftc -disable-sandbox` and `swift build --disable-sandbox --build-system native`. Without those, macros and packages fail here. Warnings about folders in ~/Library, saved copies of the package file or that build system mean nothing.';

/** On Linux a worker has a network of its own with nothing else on it. On a Mac there's only the one everything shares. */
const NO_PORTS = 'On this Mac no program of yours can open a port, not even for itself. A test that starts a server fails here with "Operation not permitted", and that says nothing about the code: don’t change the test for it, and say in your record that it couldn’t run here.';

/** The part of a check that didn't work, and what it printed. */
interface Stopped {
  at: number;
  output: string;
  late: boolean;
}

/** What a check that fails says about the work, next to how it was without it. */
function compared(before: Stopped | null, now: Stopped): Pick<Checked, 'how' | 'said' | 'isAdded'> {
  if (!before) return { how: 'failed', said: firstError(now.output) };
  // It got further than before, so what it met there may have been wrong all along.
  if (now.at > before.at) return { how: 'before', said: firstError(now.output) };
  const added = now.at < before.at ? firstError(now.output) : addedError(before.output, now.output);
  return added === null ? { how: 'before', said: firstError(now.output) } : { how: 'failed', said: added, isAdded: true };
}

/** Whether this computer has a way to shut commands in. */
export const canShut = (): boolean => findShut() !== null;

/** What a worker is told of a folder to work in. It's the same for one on another computer, with the tools that are there. */
export function describeShop(project: string | undefined, tools: string[], system: System, longestMs = TIMEOUT_MS, withPackages = false, remote: string | null = null): Omit<Capability, 'use'> {
  const place = hostOf(remote);
  return {
    name: project ? `project:${project}` : 'build',
    summary: project
      ? `change the code of ${project}. Hand over the change just as they asked for it. ${place ? `When it’s done, Paper Aero itself opens a ${wordFor(place)} with it and gives them the link, or asks them first where it can’t. No worker can open one, so never say that one is doing it, and never give a link you didn’t get` : 'When it’s done, Paper Aero asks them whether to save it in their folder. This project isn’t on GitHub or GitLab, so there can’t be a pull request for it: say so if they want one, and never promise one'}`
      : 'write and run code in a folder of its own, to build and test an app, a tool or a script',
    about: `${project ? `You work on ${project}. Your folder holds a copy of it, made from its newest version. When your work is done, Paper Aero ${place ? `opens a ${wordFor(place)} with every change you made to it, or asks the person whether to save them in their folder. You can’t do either` : 'asks the person whether to save every change you made to it in their folder. You can’t do that, and there can’t be a pull request for this project'}, so don’t say that you did or will. Change its files where they are, never in a second copy beside them. Leave nothing in there that doesn't belong. Look at how it's laid out and written, and follow that. Git isn't there, and you don't need it.` : 'You have a folder of your own that stays between parts.'} You can write and run code with your tools. Commands run in it, without a network, so nothing can be downloaded or installed: use only what is on this computer (${tools.join(', ') || 'a plain shell'}).${withPackages ? ' The packages the project has installed are in your folder too: node_modules, and the crates its Cargo.lock names. If the work needs one that isn’t there, don’t work around it: say in your record which one, so that the person can install it.' : ''}
Build small, then run it, then build on it. Look at what a command printed before you decide it worked. Measure when a number is asked for.
A test you made with the same numbers and beliefs as the code proves nothing, because both can be wrong together. For anything that follows a published format, protocol or formula, look its constants up first if you can. Then test against something you didn't make: a file already on this computer, a file made by another program here, or another program that reads the same thing. If there is nothing like that, say in your record that it was only tested against files of your own making.${system === 'mac' ? `\n${NO_PORTS}` : ''}${system === 'mac' && tools.includes('swiftc') ? `\n${SWIFT_SHUT_IN}` : ''}`,
    ...(project && { aboutLooking: `You can read the code of ${project}: your folder holds a copy of it, made from its last commit, or from the files as they were when it isn’t in git. You can’t change it or run anything, so say what you found and where, with the file and line.` }),
    tools: toolsFor(longestMs),
    looks: ['list_files', 'search_files', 'read_file'],
    readsOutside: false,
    handsOn: true,
    isPrivate: project !== undefined,
    doing: (input) => {
      if (typeof input['command'] === 'string') return `Running ${input['command'].replace(/\s+/g, ' ').slice(0, 60)}`;
      if (typeof input['words'] === 'string') return `Looking for ${input['words'].replace(/\s+/g, ' ').slice(0, 60)}`;
      if (typeof input['path'] !== 'string' || input['path'] === '.') return 'Looking at its files';
      return `${'text' in input || 'new' in input ? 'Writing' : 'Reading'} ${input['path'].slice(0, 60)}`;
    },
    inWords: FILE_IN_WORDS,
    fromWords: filesIn,
  };
}

/**
 * Lets a worker write and run code. Commands are shut in by the operating system: they can change only
 * the worker's folder, can't read the person's files, and have no network. Null where there's no way to do that.
 */
export function workshop(options: WorkshopOptions & { project: Project }): Shop | null;
export function workshop(options: WorkshopOptions): Capability | null;
export function workshop({ folder, longestMs = () => TIMEOUT_MS, checkMs = CHECK_TIMEOUT_MS, withPackages = () => false, checkWith = () => '', project, hub }: WorkshopOptions): Capability | null {
  const shut = findShut();
  if (!shut) return null;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const root = realpathSync(folder);
  const ran = new Map<string, string[]>();
  /** How its files were when a step began. */
  const before = new Map<string, Map<string, string>>();
  /** The last command of each, when it didn’t work. */
  const failed = new Map<string, string>();

  const noteRun = (worker: Worker, command: string, how: string) => {
    const before = failed.get(worker.id);
    if (how === 'worked' && !isSeveral(command)) failed.delete(worker.id);
    else if (how === 'worked') before && failed.set(worker.id, before.replace(/^The last command/, 'One of the last commands'));
    else failed.set(worker.id, `The last command it ran ${how}: ${command.replace(/\s+/g, ' ').slice(0, 120)}`);
    ran.set(worker.id, [...(ran.get(worker.id) ?? []), `- ${asRun(command, how)}`]);
  };

  const placeOf = (worker: Worker) => {
    const place = join(root, `${worker.number}-${slug(worker.title)}`);
    const already = readdirSync(root).find((name) => name.startsWith(`${worker.number}-`));
    const path = already ? join(root, already) : place;
    mkdirSync(join(path, '.tmp'), { recursive: true });
    return path;
  };

  const copies = new Map<string, { copy: Copy; opened: Promise<void> }>();
  const copyFor = async (worker: Worker): Promise<Copy> => {
    const place = placeOf(worker);
    const known = copies.get(worker.id);
    const copy = known?.copy ?? new Copy(project!, join(root, '.history', basename(place)), place, hub);
    const opened = known?.opened ?? copy.open();
    copies.set(worker.id, { copy, opened });
    await opened.catch((error: unknown) => {
      copies.delete(worker.id);
      throw error;
    });
    return copy;
  };

  const fitting = new Map<string, Promise<string>>();
  /**
   * Puts the installed packages in a copy, or takes them out again when they may not be used any more. One at a time for
   * each copy. Work can go on without them, so this never fails: it gives what to say about it, or nothing.
   */
  const fit = ({ place, history }: Copy | Mirror): Promise<string> => {
    const next = (fitting.get(place) ?? Promise.resolve('')).then(async () => {
      const may = withPackages();
      try {
        if (may) await bringPackages(project!, place, history, ON_PATH);
        else if (hasPackages(history)) await takePackages(place, history);
        return '';
      } catch (error) {
        console.error('Installed packages couldn’t be copied or taken out:', error);
        return may ? `The project’s installed packages couldn’t be copied, because ${whyNotCopied(error)}.` : '';
      }
    });
    fitting.set(place, next);
    return next;
  };

  /** Kept apart from workers' own copies, and cleared away when it wasn't used for a week. */
  const mirrorFor = (worker: Worker): Mirror => {
    const all = join(root, '.elsewhere');
    const at = join(all, new Bun.CryptoHasher('sha256').update(worker.id).digest('hex').slice(0, 16));
    const place = join(at, 'files');
    mkdirSync(join(place, '.tmp'), { recursive: true, mode: 0o700 });
    utimesSync(at, new Date(), new Date());
    readdirSync(all).map((name) => join(all, name)).filter((each) => Date.now() - statSync(each).mtimeMs > TRIED_FOR_MS).forEach((each) => rmSync(each, { recursive: true, force: true }));
    return new Mirror(project!, join(at, 'history'), place);
  };

  const runIn = async (place: string, command: string, signal: AbortSignal, most = longestMs(), printed = MOST_OUTPUT) => {
    if (!command) throw new Refused('There was no command.');
    const reads = withPackages() ? compilersAtHome(ON_PATH).reads : [];
    const { code, output, late } = await run(shut(place, command, pathInside(place, withPackages()), reads), place, most, signal, withPackages(), undefined, printed);
    const how = late ? 'was stopped because it took too long' : code === 0 ? 'worked' : `failed with ${code}`;
    return { how, output, late, said: `It ${how}.\n${output || '(It printed nothing.)'}` };
  };

  /** What came of each check, by the commit and the command it was run with. */
  const checks = new Map<string, Checked>();
  /** Where a check stops on the project as it was, by the commit it was made from and the command. Null when it passes. */
  const failedBefore = new Map<string, Stopped | null>();

  /** How the project is checked, going by the files as they were before the work, or as they are in `at`. */
  const checkFor = async (copy: Copy, at?: string): Promise<Part[]> => {
    const picked = checkWith();
    return picked ? [{ folder: '', line: picked }] : partsOf((path) => copy.fileIn(path, at), await copy.paths(at), systemHere());
  };

  /** Runs one after the other, up to the first that doesn't work. Null when all of them do. */
  const runParts = async (place: string, parts: Part[], signal: AbortSignal, most: number): Promise<Stopped | null> => {
    const end = Date.now() + most;
    for (const [at, part] of parts.entries()) {
      const { how, output, late } = await runIn(place, lineOf(part), signal, Math.max(1, end - Date.now()), MOST_COMPARED);
      if (how !== 'worked') return { at, output, late };
    }
    return null;
  };

  /**
   * Runs the project's own check on exactly what would go in, in a folder the worker can't reach. The command is the one
   * from before the work. When it fails, it's run without the work as well, because only then does it say something, and
   * when that fails too, only what the work added counts.
   */
  const checkOf = async (worker: Worker, signal: AbortSignal): Promise<Checked | null> => {
    const copy = await copyFor(worker);
    const most = Math.max(checkMs, longestMs());
    const all = await checkFor(copy);
    let command = commandOf(all);
    if (!command) return { how: 'none', command, said: '' };
    try {
      const base = await copy.base();
      const mirror = mirrorFor(worker);
      // It stays on this computer, so it may be of any size.
      const pack = await copy.pack(await mirror.known(), Infinity);
      if (!pack) return { how: 'unable', command, said: 'The project’s history was changed meanwhile.' };
      const parts = partsFor(all, await copy.changedIn(pack.commit));
      command = commandOf(parts);
      if (!parts.length) return { how: 'none', command, said: `Only some folders of this project say how they’re checked, and this changes nothing in them: ${[...new Set(all.map(({ folder }) => folder))].join(', ')}.` };
      const key = `${worker.id} ${pack.commit} ${command}`;
      const known = checks.get(key);
      if (known) return known;
      await mirror.become(pack);
      const lacks = await fit(mirror);
      const stopped = await runParts(mirror.place, parts, signal, most);
      if (lacks && stopped) return { how: 'unable', command, said: lacks };
      // One that only took too long isn't kept, because the person may give it more time.
      if (stopped?.late) return { how: 'unable', command, said: `It took more than ${inMinutes(most)}.` };
      const keyBefore = `${worker.id} ${base} ${command}`;
      if (stopped && !failedBefore.has(keyBefore)) {
        await mirror.show(base);
        const without = await runParts(mirror.place, parts, signal, most);
        if (without?.late) return { how: 'unable', command, said: `It fails, but without this work it took more than ${inMinutes(most)}, so it can’t be told whether this work broke it.` };
        failedBefore.set(keyBefore, without);
      }
      const checked = stopped ? { command, ...compared(failedBefore.get(keyBefore) ?? null, stopped) } : { how: 'passed' as const, command, said: '' };
      checks.set(key, checked);
      return checked;
    } catch (error) {
      if (signal.aborted) throw error;
      return { how: 'unable', command, said: error instanceof Error ? error.message.replaceAll(root, '') : 'unknown reason' };
    }
  };

  /** The project's past changes, by the commit a copy was made from. It's only a help in finding files, so without it the work goes on. */
  const pasts = new Map<string, Promise<PastChange[]>>();
  const pastOf = async (copy: Copy): Promise<PastChange[]> => {
    const base = await copy.base();
    const past = pasts.get(base) ?? copy.past().catch(() => []);
    pasts.clear();
    pasts.set(base, past);
    return past;
  };

  /** Tidying up is never a reason for the work to fail. */
  const clear = async (worker: Worker, copy: Copy, commit?: string) => {
    if (await copy.clear(commit).catch(() => false)) copies.delete(worker.id);
  };

  /** Its copy, without packages it may not have any more. New ones only come in at the start of a step. */
  const ready = async (worker: Worker) => {
    const copy = await copyFor(worker);
    if (!withPackages() && hasPackages(copy.history)) await fit(copy);
  };

  const act = async (name: string, input: Record<string, unknown>, worker: Worker, signal: AbortSignal): Promise<string> => {
    if (project) await ready(worker);
    const place = placeOf(worker);
    switch (name) {
      case 'list_files': {
        const under = folderIn(place, input['path']);
        return list(place, under) || (under ? 'There are no files in there.' : 'Your folder is empty.');
      }
      case 'search_files': {
        const words = asText(input['words']);
        if (!words || words.includes('\n')) throw new Refused('Send the words to look for, all from one line.');
        const under = folderIn(place, input['path']) || '.';
        if (!existsSync(join(place, under))) throw new Refused('There is no such folder or file.');
        const line = `grep -rHnIiF ${[...NOT_LISTED].map((name) => `--exclude-dir=${name}`).join(' ')} -e ${quoted(words)} -- ${quoted(under)} | cut -c1-240 | head -${MOST_FOUND + 1}`;
        const { output, late } = await run(shut(place, line, pathInside(place), []), place, TIMEOUT_MS, signal);
        const found = output.split('\n').filter(Boolean).map((line) => line.replace(/^\.\//, ''));
        const more = found.length > MOST_FOUND ? '\n[There is more. Look for longer words, or in one folder.]' : late ? '\n[It took too long, so there may be more.]' : '';
        return `${found.slice(0, MOST_FOUND).join('\n') || 'Those words aren’t in there.'}${more}`;
      }
      case 'read_file':
        return numbered(read(within(place, input['path'])), Number(input['from_line']) || 1);
      case 'write_file': {
        const path = within(place, input['path']);
        if (typeof input['text'] !== 'string') throw new Refused('Send the whole file as text.');
        save(path, input['text']);
        return `Saved ${relative(place, path)}, ${input['text'].split('\n').length} lines.`;
      }
      case 'change_file': {
        const path = within(place, input['path']);
        const now = read(path);
        const { old, new: next } = input;
        if (typeof old !== 'string' || typeof next !== 'string' || !old) throw new Refused('Send both old and new.');
        const times = now.split(old).length - 1;
        if (times !== 1) throw new Refused(times ? `That appears ${times} times. Include more of what is around it.` : 'That isn’t in the file. Read it again and copy the words exactly.');
        save(path, now.replace(old, () => next));
        return `Changed ${relative(place, path)}.`;
      }
      case 'run': {
        const command = asText(input['command']);
        if (!command.trim()) throw new Refused('Nothing was run: the command is missing. Send all of it.');
        const { how, said } = await runIn(place, command, signal);
        noteRun(worker, command, how);
        return said;
      }
      default:
        throw new Refused('There is no such tool.');
    }
  };

  return {
    ...describeShop(project?.name, toolsHere(withPackages()), systemHere(), longestMs(), withPackages(), project && !project.record ? remoteOf(project.path) : null),
    async use(name, input, { worker, signal }) {
      try {
        return await act(name, input, worker, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof Refused) return error.message;
        return `That didn’t work: ${error instanceof Error ? error.message.replaceAll(root, '') : 'unknown reason'}`;
      }
    },
    async now(worker, guide) {
      const lacks = project ? await fit(await copyFor(worker)) : '';
      const without = lacks && `${lacks} Go on without them where you can, and say in your record what couldn’t be tested.`;
      const place = placeOf(worker);
      before.set(worker.id, versions(place));
      const missing = project?.record ? notShown(await project.record.leftOut()) : '';
      if (guide !== undefined) return [without, missing, project ? guideIn(place, Math.min(guide, MOST_GUIDE)) : ''].filter(Boolean).join('\n\n');
      const files = list(place);
      return [without, files ? `Your folder now:\n${files}` : 'Your folder is empty.', missing, project ? guideIn(place) : ''].filter(Boolean).join('\n\n');
    },
    async filesFor(worker, texts) {
      if (project) await copyFor(worker);
      const place = placeOf(worker);
      return findFiles(place, seen(place), texts, project ? await pastOf(await copyFor(worker)) : []);
    },
    async filesNow(worker, paths, room) {
      if (project) await copyFor(worker);
      const place = placeOf(worker);
      return paths.map((path): FileNow => {
        try {
          const words = read(within(place, path));
          const size = sentSize(words);
          return { path, size, text: size <= room ? words : null };
        } catch {
          // Too big or not text is still there. Leading out of the folder counts as not there.
          return { path, size: sizeIn(place, path), text: null };
        }
      });
    },
    async house(worker) {
      if (project) await fit(await copyFor(worker));
      const place = placeOf(worker);
      return { start: (guest) => host(shut, place, guest, withPackages()), ran: (command, how) => noteRun(worker, command, how), longestMs: longestMs() };
    },
    receipt(worker) {
      const lines = ran.get(worker.id) ?? [];
      ran.delete(worker.id);
      const files = seen(placeOf(worker)).length;
      const changes = whatChanged(before.get(worker.id), versions(placeOf(worker)));
      before.delete(worker.id);
      const shown = lines.slice(-8);
      const failed = lines.filter((line) => !SAYS_IT_WORKED.test(line)).length;
      const count = `${lines.length} ${lines.length === 1 ? 'command' : 'commands'}${failed ? `, ${failed} failed` : ''}`;
      return [
        `<details>\n<summary>${lines.length ? `What it ran: ${count}` : 'It ran nothing in this part'}</summary>`,
        ...(shown.length < lines.length ? [`The last ${shown.length}:`] : []),
        ...(shown.length ? [shown.join('\n')] : []),
        ...(changes ? [changes] : []),
        project ? `Its copy of ${project.name} is cleared away once the change is in.` : `${files} ${files === 1 ? 'file' : 'files'} in \`${placeOf(worker)}\`.`,
        '</details>',
      ].join('\n\n');
    },
    ...(project && {
      check: checkOf,
      known: async (worker: Worker) => mirrorFor(worker).known(),
      pack: async (worker: Worker, known: string[]) => (await copyFor(worker)).pack(known),
      async tryOut(worker: Worker, pack: Pack, command: string, signal: AbortSignal) {
        const mirror = mirrorFor(worker);
        await mirror.become(pack);
        const lacks = await fit(mirror);
        return [(await runIn(mirror.place, command, signal)).said, lacks].filter(Boolean).join('\n');
      },
      async whenDone(worker: Worker, signal = new AbortController().signal): Promise<Ask | null> {
        const copy = await copyFor(worker);
        const offer = await copy.offer(worker.title, worker.summary ?? '');
        if (!offer) await clear(worker, copy);
        if (!offer) return null;
        const wrong = failed.get(worker.id);
        const checked = await checkOf(worker, signal);
        const { review } = copy;
        const next = partsFor(await checkFor(copy, offer.commit), await copy.changedIn(offer.commit));
        const changes = checked ? changeOf(checked.command, commandOf(next)) : '';
        if (review) return proposing(project, review, offer, worker, checked, [changes, wrong ?? ''].filter(Boolean));
        const ask = asking(project, offer);
        const instead = copy.noReview ? [`There’s no pull request for this, because ${copy.noReview}.`] : [];
        return { ...ask, mind: [...instead, ...ask.mind, ...(checked ? [noteOf(checked)] : []), changes, wrong ?? ''].filter(Boolean) };
      },
      async afterYes(input: Record<string, unknown>, { worker }: Use): Promise<After> {
        const copy = await copyFor(worker);
        const { commit, base, branch } = input as Pick<Offer, 'commit' | 'base' | 'branch'>;
        const { review } = copy;
        if (review) {
          const { body, notes } = input as { body: string; notes: string[] };
          const sent = await copy.propose({ commit, base, title: worker.title, body }).catch((error: unknown) => {
            if (error instanceof ReviewProblem) return error.message;
            throw error;
          });
          if (typeof sent === 'string') return { said: `The work is done, but I couldn’t open the ${wordFor(review)}: ${sent}`, blocked: true };
          if (sent.went === 'moved') {
            const on = review.link ? 'The branch of this work' : review.main;
            return upToDate(await copy.catchUp(), `${on} changed meanwhile, and that clashes with this. I’m bringing the work up to date first.`, on);
          }
          await clear(worker, copy, commit);
          return { said: [sent.isNew ? `Ready for you to review: ${linkTo(sent.review)}` : `Added to ${linkTo(sent.review)}, ready for you to review`, listOf(notes)].filter(Boolean).join('\n\n'), review: { name: nameOf(sent.review), link: sent.review.link! } };
        }
        const merged = await copy.merge({ commit, base, branch });
        if (merged.went === 'in') await clear(worker, copy, commit);
        if (merged.went === 'in') return { said: `Saved in ${project.name}${branch && `, on ${branch}`}${project.record ? '' : `, as ${commit.slice(0, 8)}`}.` };
        if (merged.went === 'half') return { said: `Something stopped it halfway, and not all of it could be undone. ${merged.why}`, blocked: true };
        if (merged.went === 'blocked') return { said: `Nothing was changed. ${project.record ? 'It couldn’t be saved' : 'Git wouldn’t take it'}: ${merged.why}`, blocked: true };
        return upToDate(await copy.catchUp(), `${project.name} changed since I asked, so nothing was saved yet. I’m bringing my work up to date and will ask again.`, project.name);
      },
    }),
  };
}

/** What a computer answers to a kind of task that was made after it. Older ones say exactly this. */
export const TOO_OLD = 'This computer’s Paper Aero is too old for that.';

/** Does a task that came for a worker, whether it's on this computer or not. */
export async function carryOut(shop: Shop, task: Task, worker: Worker, signal: AbortSignal): Promise<unknown> {
  switch (task.do) {
    case 'use':
      return shop.use(task.tool, task.input, { worker, signal });
    case 'now':
      return shop.now!(worker, task.guide);
    case 'filesFor':
      return shop.filesFor!(worker, task.texts);
    case 'filesNow':
      return shop.filesNow!(worker, task.paths, task.room);
    case 'check':
      return shop.check!(worker, signal);
    case 'receipt':
      return shop.receipt!(worker);
    case 'whenDone':
      return shop.whenDone!(worker, signal);
    case 'afterYes':
      return shop.afterYes!(task.input, { worker, signal });
    case 'known':
      return shop.known(worker);
    case 'pack':
      return shop.pack(worker, task.known);
    case 'try':
      return shop.tryOut(worker, task.pack, task.command, signal);
    default:
      throw new Error(TOO_OLD);
  }
}

export const asCode = (command: string): string => `\`${command.replace(/\s+/g, ' ').replaceAll('`', "'").slice(0, 120)}\``;

const BY_ITS_END = 'worked, going by its last command';
const SAYS_IT_WORKED = new RegExp(` (?:worked|${BY_ITS_END})$`);
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1(.*)\n[^]*?\n\s*\2(?=\n|$)/g;
const NO_COMMANDS = /\\['"]|(?<=^|\s)#[^\n]*|'[^']*'|"(?:\\.|[^"\\])*"/g;
/** Commands inside a command, which it hides, or one turned round. */
const HIDES = /\$\(|`|(?:^|[\s/])(?:ba|z|da)?sh\s+(?:-\w*c\b|<<)|^\s*!/;
/**
 * Whether it may be more than one command, so that an earlier one can fail without the whole of it failing. It doesn't
 * read all that a shell can, so where it isn't sure it says yes.
 */
export const isSeveral = (command: string): boolean =>
  HIDES.test(command) || /[;|\n]|(?<![&>])&(?![&>])/.test(command.trim().replace(HEREDOC, '$3').replace(NO_COMMANDS, '""').trim());

/** A command and what came of it, for the person. */
export const asRun = (command: string, how: string): string => `${asCode(command)} ${how === 'worked' && isSeveral(command) ? BY_ITS_END : how}`;

/** So that a worker doesn't take what is missing for something to make. */
function notShown(leftOut: LeftOut[]): string {
  if (!leftOut.length) return '';
  const some = leftOut.slice(0, 20).map(({ path }) => path);
  return `These are in their folder and not in your copy, because they look like keys or backups or can’t be copied. Never make files with these names: ${some.join(', ')}${leftOut.length > some.length ? ` and ${leftOut.length - some.length} more` : ''}.`;
}

const upToDate = (clashes: string[], said: string, what: string): After => ({
  said,
  task: `${what} changed while you worked. Your folder now holds the newest version with your changes on top. ${clashes.length ? `Both changed these, and they now hold both versions between <<<<<<< and >>>>>>> marks. Keep what each was for and take the marks out: ${clashes.join(', ')}.` : 'Nothing clashed.'} Run the tests again and put right what broke.`,
});

const wordFor = ({ kind }: Pick<Review, 'kind'>): string => (kind === 'gitlab' ? 'merge request' : 'pull request');
const nameOf = (review: Review): string => `${wordFor(review).replace(/^./, (first) => first.toUpperCase())}${review.number ? ` ${review.number}` : ''} in ${review.path.split('/').at(-1)}`;
const linkTo = (review: Review): string => `[${nameOf(review)}](${review.link})`;
const listOf = (notes: string[]): string => notes.map((note) => `- ${note}`).join('\n');
const some = (paths: string[]): string => `${paths.slice(0, 8).join(', ')}${paths.length > 8 ? ` and ${paths.length - 8} more` : ''}`;

/** What starts by itself on the other side as soon as a branch is there, before anybody has looked at it. */
const STARTS_THERE = /^(\.github\/(workflows|actions)\/|\.gitlab-ci\.yml$|\.gitlab\/)/i;

/**
 * A pull request changes nothing until the person merges it, so it needs no yes. What does have an effect right away, or
 * isn't ready to be looked at, is asked about first.
 */
function proposing(project: Project, review: Review, { commit, base, branch, files, diff, runs, left, tests }: Offer, { title, summary }: Worker, checked: Checked | null, more: string[]): Ask {
  const starts = runs.filter((path) => STARTS_THERE.test(path));
  const added = diff.split('\n').filter((line) => line.startsWith('+')).join('\n');
  const failed = checked?.how === 'failed' || (checked?.how !== 'passed' && more.some((each) => each.startsWith('The last command')));
  const why = [
    ...(starts.length ? [`This changes what ${review.host} runs by itself, as soon as the ${wordFor(review)} is there: ${some(starts)}`] : []),
    ...(keyIn(`${title}\n${summary ?? ''}\n${added}`) ? ['Something in it looks like a key or a password, and others may be able to see it there'] : []),
    ...(checked?.how === 'failed' ? [noteOf(checked)] : []),
  ];
  const notes = (say: (checked: Checked) => string) => [
    ...(checked && !['failed', 'passed'].includes(checked.how) ? [checked.how === 'none' && !checked.said ? 'Paper Aero didn’t test it, because this project has no check. You can set one under Connections.' : say(checked)] : []),
    ...(tests.length ? [`It changes tests that were there: ${some(tests)}`] : []),
    ...(left.length ? [`Left out. ${left.slice(0, 8).join('; ')}`] : []),
    ...(review.unshared && !review.link ? [`Your folder has ${review.unshared === 1 ? 'a commit that isn’t' : `${review.unshared} commits that aren’t`} on ${review.host}, so this was made without ${review.unshared === 1 ? 'it' : 'them'}, from the newest ${review.main}.`] : []),
    ...more,
  ];
  const passed = checked?.how === 'passed' ? noteOf(checked) : '';
  const body = [summary ?? '', listOf([passed, ...why, ...notes(noteOf).filter((note) => !note.startsWith('Your folder'))].filter(Boolean)), 'Made by a worker in Paper Aero.'].filter(Boolean).join('\n\n');
  const changes = files === 1 ? '1 changed file' : `${files} changed files`;
  return {
    question: review.link ? `Add ${changes} to the ${wordFor(review)} for ${project.name}?` : `Open a ${wordFor(review)} with ${changes} for ${project.name}?`,
    detail: `${title}\n\n${body}\n\n${diff}`,
    mind: [...why, ...notes(noteOf)],
    yes: review.link ? 'Add them' : `Open ${wordFor(review)}`,
    no: 'Not now',
    input: { commit, base, branch, body, notes: [...why, ...notes(plainly)] },
    ...(!why.length && !failed && { proposes: true }),
  };
}

function asking(project: Project, { commit, base, branch, files, diff, runs, left, tests, notText }: Offer): Ask {
  return {
    question: `Save ${files === 1 ? 'this change to 1 file' : `these changes to ${files} files`} in ${project.name}?`,
    detail: diff,
    mind: [
      ...(runs.length ? [`These can run commands by themselves on this computer once they’re saved: ${runs.slice(0, 8).join(', ')}${runs.length > 8 ? ` and ${runs.length - 8} more` : ''}`] : []),
      ...(notText.length ? [`It changes or takes away files that aren’t text or are over 10 MB, and what is in them now isn’t shown here: ${notText.slice(0, 8).join(', ')}${notText.length > 8 ? ` and ${notText.length - 8} more` : ''}`] : []),
      ...(tests.length ? [`It changes tests that were there: ${tests.slice(0, 8).join(', ')}${tests.length > 8 ? ` and ${tests.length - 8} more` : ''}`] : []),
      ...(left.length ? [`Left out. ${left.slice(0, 8).join('; ')}`] : []),
    ],
    yes: 'Save changes',
    no: 'Not now',
    input: { commit, base, branch },
  };
}

const FILE_WRITTEN = /^[*#` \t]*FILE:[ \t]*[*`]*([^\n*`]+?)[*` \t]*\n([\s\S]*?)^[*#` \t]*END[ _]FILE\b.*$/gm;

/** All it said besides the files it wrote. Nothing like the start and end of one is left, because copying that would save an empty file. */
export const withoutFiles = (said: string): string => said.replace(FILE_WRITTEN, (_, path: string) => `(${path} is in the folder.)`);

export function filesIn(said: string): { tool: string; input: { path: string; text: string } }[] {
  return [...said.matchAll(FILE_WRITTEN)].map(([, path, body]) => {
    const fenced = /^\s*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/.exec(body!);
    return { tool: 'write_file', input: { path: path!, text: (fenced ? fenced[2]! : body!).replace(/\n*$/, '\n') } };
  });
}

function slug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'work';
}

/** A path inside the folder, even if a command left a link there that leads out of it. */
function within(place: string, given: unknown): string {
  const path = resolve(place, asText(given).replace(/^\/+/, ''));
  if (path === place || !path.startsWith(place + sep)) throw new Refused('Paths are inside your folder, such as src/main.ts.');
  let there = path;
  while (!present(there)) there = dirname(there);
  const real = existsSync(there) ? realpathSync(there) : '';
  if (real !== place && !real.startsWith(place + sep)) throw new Refused('That leads out of your folder.');
  return path;
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function read(path: string): string {
  if (!existsSync(path)) throw new Refused('There is no such file.');
  const about = statSync(path);
  if (!about.isFile()) throw new Refused('That isn’t a file.');
  if (about.size > MOST_FILE) throw new Refused(`It’s ${about.size} bytes, too big to read whole. Use a command such as head.`);
  const words = readFileSync(path, 'utf8');
  if (words.includes('\0')) throw new Refused(`It isn’t text. It’s ${about.size} bytes.`);
  return words;
}

function sizeIn(place: string, path: string): number | null {
  try {
    const about = statSync(within(place, path));
    return about.isFile() ? about.size : null;
  } catch {
    return null;
  }
}

function save(path: string, words: string): void {
  if (words.length > MOST_FILE) throw new Refused('That’s too big for one file.');
  if (existsSync(path) && !statSync(path).isFile()) throw new Refused('Something else has that name.');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, words);
}

function numbered(words: string, from: number): string {
  const lines = words.split('\n');
  const start = Math.max(1, Math.floor(from));
  let out = '';
  for (let i = start; i <= lines.length; i++) {
    const line = `${i}: ${lines[i - 1]}\n`;
    if (out.length + line.length > MOST_READ && out) return `${out}[It continues. Read from line ${i}. There are ${lines.length} lines.]`;
    out += line.slice(0, MOST_READ);
  }
  return out || 'It ends before that line.';
}

/** Each file it can see, and when and how it was last saved. */
function versions(place: string): Map<string, string> {
  return new Map(
    seen(place).map((path) => {
      const { size, mtimeMs } = statSync(join(place, path));
      return [path, `${size} ${mtimeMs}`];
    }),
  );
}

/** Empty when that can't be known: after a restart, or with more files than are looked at. */
function whatChanged(before: Map<string, string> | undefined, after: Map<string, string>): string {
  if (!before || Math.max(before.size, after.size) >= MOST_SEEN) return '';
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path));
  if (!changed.length) return 'No file changed in this part.';
  const more = changed.length - MOST_NAMED;
  return `Files that changed: ${changed.slice(0, MOST_NAMED).map(asCode).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`;
}

/** Every file, or only the first level of it when that would be too long to read. */
function list(place: string, under = ''): string {
  const paths = seen(place, under);
  const inside = under ? `${under}${sep}` : '';
  const all = paths.map((path) => `${path} (${statSync(join(place, path)).size} bytes)`);
  if (all.join('\n').length <= MOST_LISTED) return all.join('\n');
  const folders = new Map<string, number>();
  const level = paths.flatMap((path, i) => {
    const [first, ...rest] = path.slice(inside.length).split(sep);
    if (!rest.length) return [all[i]!];
    folders.set(first!, (folders.get(first!) ?? 0) + 1);
    return [];
  });
  const lines = [...[...folders].map(([name, count]) => `${inside}${name}${sep} (${count} ${count === 1 ? 'file' : 'files'})`), ...level];
  let room = MOST_LISTED;
  const shown = lines.filter((line) => (room -= line.length + 1) >= 0);
  const left = lines.length - shown.length;
  return `${shown.join('\n')}\n[There are ${paths.length}${paths.length >= MOST_SEEN ? ' or more' : ''} files, so this is only the first level${left ? `, without the last ${left} names` : ''}. list_files shows what is in one folder, and search_files finds words in all of them.]`;
}

/** What the project itself says about working on it. */
function guideIn(place: string, most = MOST_GUIDE): string {
  const name = GUIDES.find((each) => existsSync(join(place, each)));
  if (!name) return '';
  try {
    const words = read(within(place, name)).trim();
    const start = words.slice(0, most);
    const shown = words.length > most ? `${start.slice(0, start.lastIndexOf('\n') + 1 || most).trimEnd()}\n[It goes on. Read the rest with read_file where it matters for this.]` : words;
    return words && `What the project's own ${name} says about working on it. Follow it where you can here:\n"""\n${shown}\n"""`;
  } catch {
    return '';
  }
}

const quoted = (words: string): string => `'${words.replaceAll("'", "'\\''")}'`;

/** Empty for all of it. */
const folderIn = (place: string, given: unknown): string => {
  const path = asText(given).replace(/^\/+/, '');
  return resolve(place, path || '.') === place ? '' : relative(place, within(place, path));
};

function seen(place: string, under = ''): string[] {
  const found: string[] = [];
  const look = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= MOST_SEEN) return;
      const path = join(folder, entry.name);
      if (NOT_LISTED.has(entry.name)) continue;
      if (entry.isDirectory()) look(path);
      else if (entry.isFile()) found.push(relative(place, path));
    }
  };
  const from = join(place, under);
  if (existsSync(from) && statSync(from).isDirectory()) look(from);
  return found;
}

async function run(line: string[], place: string, timeoutMs: number, signal: AbortSignal, withPackages = false, env = surroundings(place, withPackages), most = MOST_OUTPUT) {
  signal.throwIfAborted();
  const child = Bun.spawn(line, { cwd: place, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', detached: true });
  let late = false;
  /** Takes everything it started with it, so nothing is left running. */
  const end = () => endGroup(child.pid);
  const timer = setTimeout(() => ((late = true), end()), timeoutMs);
  signal.addEventListener('abort', end, { once: true });
  try {
    const printed = Promise.all([tail(child.stdout, most), tail(child.stderr, most)]);
    const code = await child.exited;
    end();
    signal.throwIfAborted();
    const output = (await printed).filter(Boolean).join('\n').trim();
    return { code, late, output };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', end);
  }
}

function endGroup(id: number): void {
  try {
    process.kill(-id, 'SIGKILL');
  } catch {
    // It had already ended.
  }
}

/**
 * On a Mac nothing holds together what a shut in program started, once that has a group of its own. What was left behind
 * belongs to nobody (its parent is 1), sits in the worker's folder and is shut in. The last keeps apart what the person
 * started there themselves.
 */
async function endLeftIn(folders: string[]): Promise<void> {
  const list = Bun.spawn(['/usr/sbin/lsof', '-nP', '-a', '-u', String(process.getuid!()), '-d', 'cwd', '-R', '-F', 'pgRn'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 10_000 });
  for (const about of (await new Response(list.stdout).text()).split(/^(?=p\d)/m)) {
    const { id, group, parent, at = '' } = /^p(?<id>\d+)\ng(?<group>\d+)\nR(?<parent>\d+)\n(?:[^n].*\n)*n(?<at>.*)$/m.exec(about)?.groups ?? {};
    if (parent === '1' && Number(group) > 1 && folders.some((folder) => at === folder || at.startsWith(folder + sep)) && isShutIn(Number(id))) endGroup(Number(group));
  }
}

let askMac: ((id: number) => boolean) | null = null;

/** Apple doesn't describe `sandbox_check`. Without an answer from it a program counts as the person's own. */
function isShutIn(id: number): boolean {
  try {
    if (!askMac) {
      const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', { sandbox_check: { args: ['i32', 'ptr', 'i32'], returns: 'i32' } });
      askMac = (each) => symbols.sandbox_check(each, null, 0) === 1;
    }
    return askMac(id);
  } catch {
    return false;
  }
}

/** Starts a program that stays, to be talked to line by line. */
function host(shut: Shut, place: string, guest: Guest, withPackages: boolean): ReturnType<House['start']> {
  const reads = withPackages ? compilersAtHome(ON_PATH).reads : [];
  const child = Bun.spawn(shut(place, `exec ${guest.line.map(quoted).join(' ')}`, pathInside(place, withPackages), reads, guest), { cwd: place, env: { ...surroundings(place, withPackages), ...guest.env }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', detached: true });
  let hasEnded = false;
  const end = () => {
    if (hasEnded) return;
    hasEnded = true;
    endGroup(child.pid);
    if (process.platform === 'darwin') endLeftIn([place, realpathSync(guest.own)]).catch((error: unknown) => console.error('Couldn’t look for what was left running:', error));
  };
  return {
    tell(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      child.stdin.flush();
    },
    async listen(hear) {
      const wrong = tail(child.stderr);
      const decoder = new TextDecoder();
      let rest = '';
      for await (const bytes of child.stdout) {
        const lines = (rest + decoder.decode(bytes, { stream: true })).split('\n');
        rest = lines.pop()!;
        lines.forEach(hear);
      }
      end();
      return (await wrong).trim().split('\n').at(-1)!.slice(0, 300);
    },
    end,
  };
}

/** Keeps the start and the end of what was printed. Errors are usually at one of them. */
async function tail(stream: ReadableStream<Uint8Array>, most = MOST_OUTPUT): Promise<string> {
  const decoder = new TextDecoder();
  const half = most / 2;
  let start = '';
  let rest = '';
  let dropped = 0;
  for await (const bytes of stream) {
    const words = decoder.decode(bytes, { stream: true });
    const room = Math.max(0, half - start.length);
    start += words.slice(0, room);
    rest += words.slice(room);
    if (rest.length > half) {
      dropped += rest.length - half;
      rest = rest.slice(-half);
    }
  }
  return dropped ? `${start}\n[${dropped} characters left out]\n${rest}` : start + rest;
}

/** Inside an app this program is the server itself. It holds all of Bun, and is only that when told so. */
export const AS_BUN = { BUN_BE_BUN: '1' };

const ON_PATH = [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/**
 * Nothing of the server's own surroundings, where keys and secrets live. What puts up the walls starts with these too,
 * outside them, so no folder that a worker can write to may be on this PATH.
 */
function surroundings(place: string, withPackages = false): Record<string, string> {
  // Programs keep caches in their home folder, and nothing in `.tmp` is ever part of a change.
  const common = { ...(withPackages && toolSettings(place)), PATH: ON_PATH.join(':'), HOME: join(place, '.tmp'), TMPDIR: join(place, '.tmp'), LANG: 'en_US.UTF-8', CI: '1' };
  if (process.platform !== 'darwin') return common;
  const { path, sdk } = (xcode ??= findXcode());
  // Swift and clang keep built modules in a system folder otherwise, which is shut to them here.
  return { ...common, CLANG_MODULE_CACHE_PATH: join(place, '.tmp', 'modules'), ...(path && sdk ? { SDKROOT: sdk } : {}) };
}

/** Where a command finds programs once it's shut in. */
function pathInside(place: string, withPackages = false): string {
  const own = withPackages ? toolsPaths(place) : null;
  const { path, sdk } = process.platform === 'darwin' ? (xcode ??= findXcode()) : { path: '', sdk: '' };
  return [...(own ? [own.first] : []), ...(path && sdk ? [path] : []), ...ON_PATH, ...(own ? [own.last] : [])].join(':');
}

let xcode: { path: string; sdk: string } | null = null;

/** Where Xcode's own programs are. Without this they're looked up again for each command, which prints errors when shut in. */
function findXcode(): { path: string; sdk: string } {
  const ask = (...line: string[]) => {
    try {
      const { success, stdout } = Bun.spawnSync(line, { stderr: 'ignore' });
      return success ? stdout.toString().trim() : '';
    } catch {
      return '';
    }
  };
  const path = join(ask('/usr/bin/xcode-select', '-p'), 'Toolchains/XcodeDefault.xctoolchain/usr/bin');
  return existsSync(path) ? { path, sdk: ask('/usr/bin/xcrun', '--show-sdk-path') } : { path: '', sdk: '' };
}

export function toolsHere(withPackages = false): string[] {
  const names = ['bun', 'node', 'python3', 'swiftc', 'clang', 'gcc', 'cargo', 'go'];
  const atHome = withPackages ? compilersAtHome(ON_PATH).names : [];
  return names.filter((name) => atHome.includes(name) || Bun.which(name, { PATH: ON_PATH.join(':') }));
}

/** How to start a program that works for nobody's folder, shut in with only its own. Null where nothing can be shut in. */
export function alone(guest: Omit<Guest, 'isAlone'>): { line: string[]; cwd: string; env: Record<string, string> } | null {
  const shut = findShut();
  const { own, env } = guest;
  return shut && { line: shut(own, `exec ${guest.line.map(quoted).join(' ')}`, ON_PATH.join(':'), [], { ...guest, isAlone: true }), cwd: own, env: { PATH: ON_PATH.join(':'), HOME: own, TMPDIR: own, LANG: 'en_US.UTF-8', ...AS_BUN, ...env } };
}

/** Runs a program to its end that way, in a new and empty folder. */
export async function tryAlone(line: string[], reads: string[], timeoutMs: number, signal: AbortSignal): Promise<{ worked: boolean; output: string }> {
  const own = realpathSync(mkdtempSync(join(tmpdir(), 'aero-')));
  try {
    const launch = alone({ line, own, reads, port: null, env: {} });
    if (!launch) return { worked: false, output: 'It can’t be shut in on this computer.' };
    const { code, late, output } = await run(launch.line, launch.cwd, timeoutMs, signal, false, launch.env);
    return { worked: code === 0 && !late, output: late ? `It was stopped because it took too long.\n${output}` : output };
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
}

let known: Shut | null = null;

/** Looked for again until there is one, so it's enough to install it. */
const findShut = (): Shut | null => (known ??= tryShut());

function tryShut(): Shut | null {
  const works = (shut: Shut, probe: string) => {
    try {
      return Bun.spawnSync(shut(probe, 'exit 0', ON_PATH.join(':'), []), { cwd: probe, env: surroundings(probe), stdout: 'ignore', stderr: 'ignore' }).success;
    } catch {
      return false;
    }
  };
  // By its full path, so that nothing with the same name is ever started instead of it.
  const bwrap = process.platform === 'linux' ? Bun.which('bwrap', { PATH: ON_PATH.join(':') }) : null;
  const shut = process.platform === 'darwin' ? onMac : bwrap ? onLinux(bwrap) : null;
  return shut && works(shut, realpathSync('/tmp')) ? shut : null;
}

/** Sets the PATH by itself inside the walls. */
const shell = (command: string, path: string) => ['/usr/bin/env', `PATH=${path}`, '/bin/sh', '-c', command];

const onLinux = (bwrap: string): Shut => (inside, command, path, reads, guest) => {
  const runtime = realpathSync(process.execPath);
  const system = ['/bin', '/sbin', '/lib', '/lib64'].flatMap((path) => {
    if (!existsSync(path)) return [];
    return lstatSync(path).isSymbolicLink() ? ['--symlink', `usr/${basename(realpathSync(path))}`, path] : ['--ro-bind', path, path];
  });
  return [
    bwrap, '--unshare-all', '--die-with-parent', '--new-session',
    '--ro-bind', '/usr', '/usr', ...system,
    '--ro-bind-try', '/etc/alternatives', '/etc/alternatives',
    '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', runtime, join(dirname(process.execPath), basename(runtime)),
    ...reads.flatMap((path) => ['--ro-bind', path, path]),
    ...(guest ? [...guest.reads.flatMap((path) => ['--ro-bind', path, path]), '--bind', guest.own, guest.own] : []),
    '--bind', inside, inside, '--chdir', inside,
    ...shell(command, path),
  ];
};

const onMac: Shut = (inside, command, path, reads, guest) => ['/usr/bin/sandbox-exec', '-p', macRules(inside, reads, guest), ...shell(command, path)];

/**
 * The last rule that fits is the one that counts. What a program was started with, keys and all, can be read in two ways
 * on a Mac, and either is enough, so both are shut.
 */
function macRules(inside: string, reads: string[], guest?: Guest): string {
  const quoted = (path: string) => JSON.stringify(path);
  const above = [inside, ...reads, ...(guest ? [guest.own, ...guest.reads] : [])].flatMap(foldersAbove);
  return `(version 1)
(allow default)
(deny network*)
(deny appleevent-send)
(deny mach-lookup)
(allow mach-lookup
  (global-name "com.apple.system.logger")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.opendirectoryd.membership"))
(deny signal)
(allow signal (target same-sandbox))
(deny sysctl-read (sysctl-name-prefix "kern.procargs"))
(deny process-info-pidinfo)
(allow process-info-pidinfo (target self))
(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/Network") (subpath "/private/var/folders") (subpath "/private/tmp") (subpath "/private/var/root"))
(deny file-write*)
(allow file-read* (literal ${quoted(realpathSync(process.execPath))}) (literal ${quoted(process.execPath)}))
(allow file-read-metadata ${above.concat(dirname(process.execPath)).map((path) => `(literal ${quoted(path)})`).join(' ')})
(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))
(allow file-read* file-write* (subpath ${quoted(inside)}))${reads.length ? `
(allow file-read* ${reads.map((path) => `(subpath ${quoted(path)})`).join(' ')})` : ''}${guest ? `
(allow file-read* ${guest.reads.map((path) => `(subpath ${quoted(path)})`).join(' ')})
(allow file-read* file-write* (subpath ${quoted(guest.own)}))${guest.port === null ? '' : `
(allow network-outbound (remote ip "localhost:${guest.port}"))`}${guest.isAlone ? `
(deny process-fork)` : ''}` : ''}`;
}

function foldersAbove(path: string): string[] {
  const above = dirname(path);
  return above === '/' || above === path ? [] : [above, ...foldersAbove(above)];
}
