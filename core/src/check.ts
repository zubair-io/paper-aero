import type { System } from './computers.ts';

/**
 * What came of running a project's own check on a worker's copy. `before` means that it fails without the work too, so
 * it says nothing about it.
 */
export interface Checked {
  how: 'passed' | 'failed' | 'before' | 'unable' | 'none';
  command: string;
  /** The first error, or why it couldn't be run. */
  said: string;
  /** It failed before the work too, and what is said is what the work added. */
  isAdded?: true;
  /** It's Paper Aero's own way of trying what was made, so there is no project that says how. */
  isOurs?: true;
}

/** One command of a project's check, and the folder it's for. The folder is empty for the whole project. */
export interface Part {
  folder: string;
  line: string;
  /** It's a script from a `package.json`, so it finds the programs of the installed packages. */
  isScript?: true;
}

/** A project can say here how it's checked, as a command line. */
export const CHECK_FILE = '.paper-aero/check';
const MOST_COMMAND = 2_000;
const MOST_ERROR = 1_500;
const LINES_BEFORE = 2;
const LINES_AFTER = 25;
const AN_ERROR = /\berror\b|\bfail(ed|ure|s)?\b|\bpanicked\b|\bexception\b|\bnot ok\b|[✗✘✕]|Traceback|\w+Error\b/i;
/** A line that only counts errors, which says nothing of which ones they are. */
const COUNTS = /\b\d+ (previous |tests? )?(errors?|fail(ed|ures?|s)?)\b/i;
/** Rust says on the next line where an error is. */
const WHERE = /^\s*-->/;
const COLOURS = /\u001b\[[\d;]*m/g;
/** Differs from one run to the next without meaning anything: a temporary place, an id, a line number, a time. */
const VARIES = /\/(tmp|var\/folders)\/\S+|\b(?=[a-f]*\d)[\da-f]{7,}\b|\d+(\.\d+)?/gi;
const SAYS_HOW = new Set(['package.json', 'Cargo.toml', 'Package.swift', 'go.mod', 'Makefile', 'pytest.ini', 'pyproject.toml']);
/** What is in these belongs to someone else, was made by a build, or is only there to be tried on. */
const NOT_ITS_OWN = new Set(['node_modules', 'vendor', 'third_party', 'dist', 'build', 'target', 'fixtures', 'examples', 'templates']);
const DEEPEST = 4;
const MOST_FOLDERS = 40;
/** Counting that none went wrong isn't an error. */
const NO_ERROR = /\b(0|no) (errors?|fail(ed|ures?|s)?)\b/i;
const ONLY_TELLS = /no test specified/i;

type Read = (path: string) => Promise<string | null>;

/**
 * How the project checks itself, going by its own files. `read` gives a file as it was before the work, or null, and
 * `paths` are all there were. When nothing at the top says how, the nearest folders that do each count for what is in
 * them.
 */
export async function partsOf(read: Read, paths: string[], system: System): Promise<Part[]> {
  const top = await linesIn(read, system);
  if (top.length) return top.map((line) => ({ folder: '', ...line }));
  const folders = [...new Set(paths.filter((path) => path.includes('/') && SAYS_HOW.has(path.slice(path.lastIndexOf('/') + 1))).map((path) => path.slice(0, path.lastIndexOf('/'))))]
    .filter((folder) => folder.split('/').length <= DEEPEST && !folder.split('/').some((name) => name.startsWith('.') || NOT_ITS_OWN.has(name.toLowerCase())))
    .toSorted((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const there = new Set(paths);
  const parts: Part[] = [];
  for (const folder of folders.slice(0, MOST_FOLDERS)) {
    // A folder that says how it's checked speaks for the ones inside it.
    if (parts.some((part) => folder.startsWith(`${part.folder}/`))) continue;
    const lines = await linesIn(async (path) => (there.has(`${folder}/${path}`) ? read(`${folder}/${path}`) : null), system);
    parts.push(...lines.map((line) => ({ folder, ...line })));
  }
  return parts;
}

/** The parts that say something about a change to these files. */
export const partsFor = (parts: Part[], changed: string[]): Part[] => parts.filter(({ folder }) => !folder || changed.some((path) => path.startsWith(`${folder}/`)));

const quoted = (folder: string): string => (/^[\w./-]+$/.test(folder) ? folder : `'${folder.replaceAll("'", "'\\''")}'`);

/** The command line that runs one part, from the top of the project. */
export const lineOf = ({ folder, line, isScript }: Part): string => `${folder && `cd ./${quoted(folder)} || exit 1; `}${isScript ? 'export PATH="$PWD/node_modules/.bin:$PATH"; ' : ''}${line}`;

/** All of them as one command, the way a person would type it. */
export function commandOf(parts: Part[]): string {
  const folders = [...new Set(parts.map(({ folder }) => folder))];
  return folders.map((folder) => {
    const lines = parts.filter((part) => part.folder === folder).map(({ line }) => line).join(' && ');
    return folder ? `(cd ${quoted(folder)} && ${lines})` : lines;
  }).join(' && ');
}

async function linesIn(read: Read, system: System): Promise<Omit<Part, 'folder'>[]> {
  const said = (await read(CHECK_FILE))?.trim();
  if (said) return [{ line: said.slice(0, MOST_COMMAND) }];
  const pack = await read('package.json');
  if (pack !== null) {
    const scripts = scriptsIn(pack);
    const lines = ['typecheck', 'test'].map((name) => scripts[name]).filter((line): line is string => typeof line === 'string' && line.trim() !== '' && !ONLY_TELLS.test(line));
    // The scripts as they were, and not by name, because the work may have changed what the name stands for.
    if (lines.length) return lines.map((line) => ({ line: `(${line})`, isScript: true }));
  }
  const line = await otherLineIn(read, system);
  return line ? [{ line }] : [];
}

async function otherLineIn(read: Read, system: System): Promise<string | null> {
  if ((await read('Cargo.toml')) !== null) return 'cargo test --offline --quiet';
  const swift = await read('Package.swift');
  if (swift !== null) {
    const how = system === 'mac' ? ' --disable-sandbox --build-system native' : '';
    return swift.includes('.testTarget') ? `swift test${how}` : `swift build${how}`;
  }
  if ((await read('go.mod')) !== null) return 'go vet ./... && go test ./...';
  const make = (await read('Makefile')) ?? '';
  const target = ['check', 'test'].find((name) => new RegExp(`^${name}[ \\t]*:(?!=)`, 'm').test(make));
  if (target) return `make ${target}`;
  if ((await read('pytest.ini')) !== null || /\bpytest\b/.test((await read('pyproject.toml')) ?? '')) return 'python3 -m pytest -q';
  return null;
}

function scriptsIn(pack: string): Record<string, unknown> {
  try {
    const { scripts } = JSON.parse(pack) as { scripts?: unknown };
    return typeof scripts === 'object' && scripts !== null ? (scripts as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The rest usually follows from the first, and a small model does better with one. */
export function firstError(output: string): string {
  const lines = output.split('\n');
  const at = lines.findIndex(isError);
  return at === -1 ? output.slice(-MOST_ERROR).trim() : around(lines, at);
}

const isError = (line: string): boolean => AN_ERROR.test(line) && !NO_ERROR.test(line);
const around = (lines: string[], at: number): string => lines.slice(Math.max(0, at - LINES_BEFORE), at + LINES_AFTER).join('\n').slice(0, MOST_ERROR).trim();

/** The first error that the work added, or null when each one was there before. It's an error's words that count, because the line it's on moves. */
export function addedError(before: string, after: string): string | null {
  const lines = after.replace(COLOURS, '').split('\n');
  const left = new Map<string, number>();
  errorsIn(before.replace(COLOURS, '').split('\n')).forEach(({ words }) => left.set(words, (left.get(words) ?? 0) + 1));
  for (const { words, at } of errorsIn(lines)) {
    const count = left.get(words) ?? 0;
    if (!count) return around(lines, at);
    left.set(words, count - 1);
  }
  return null;
}

const errorsIn = (lines: string[]): { words: string; at: number }[] =>
  lines.flatMap((line, at) => (isError(line) && !COUNTS.test(line) ? [{ words: `${line}${WHERE.test(lines[at + 1] ?? '') ? lines[at + 1] : ''}`.replace(VARIES, '#').replace(/\s+/g, ' ').trim(), at }] : []));

const inCode = (command: string): string => `\`${command.replace(/^export PATH=\S+; /, '').replace(/\s+/g, ' ').replaceAll('`', "'").slice(0, 120)}\``;

/**
 * Whether what a check says is about this file. Swift writes the module and then the file, and a check that runs in a
 * folder writes paths from there, so the last folder and the name are enough.
 */
export const isNamedIn = (path: string, said: string): boolean => said.toLowerCase().includes(path.toLowerCase().split('/').slice(-2).join('/'));

/** For the record of a step. Empty when there is nothing to say. */
export function recordOf({ how, command, said, isOurs, isAdded }: Checked): string {
  if (isOurs) return how === 'passed' ? `Paper Aero tried ${command} itself: it starts, and its tests pass.` : `Paper Aero tried ${command} itself, and it isn’t ready: ${said.split('\n')[0]}`;
  if (how === 'none') return '';
  const ran = `Paper Aero ran the project’s own check, ${inCode(command)}`;
  if (how === 'passed') return `${ran}, and it passed.`;
  if (how === 'failed') return `${ran}, and it failed${isAdded ? ' with something that wasn’t wrong before' : ''}: ${said.split('\n').find((line) => AN_ERROR.test(line))?.trim().slice(0, 200) ?? 'see what it prints'}`;
  if (how === 'before') return `${ran}. It fails without this work too, and nothing in it stands out as new.`;
  return `The project’s own check, ${inCode(command)}, couldn’t be run to its end: ${said}`;
}

/** For the person, beside what was changed. */
export function noteOf(checked: Checked): string {
  const { how, command, said, isAdded } = checked;
  if (how === 'none' && said) return `Nothing was checked by Paper Aero itself. ${said}`;
  if (how === 'none') return `Nothing was checked by Paper Aero itself, because this project doesn’t say how. A command would, picked on the Connections page or written in ${CHECK_FILE}.`;
  if (how === 'failed') return `This breaks the project’s own check, ${inCode(command)}, which ${isAdded ? 'fails without it too, but not with this' : 'passes without it'}. ${said.slice(0, 600)}`;
  return recordOf(checked);
}

/** The same in a few words, for the conversation. The command and what it printed are beside the change. */
export function plainly(checked: Checked): string {
  if (checked.how === 'before') return 'The project’s own tests couldn’t confirm it, because they fail on this computer without the change too.';
  if (checked.how === 'unable') return 'The project’s own tests couldn’t confirm it, because they couldn’t be run to their end.';
  return noteOf(checked);
}

/** For the person, when the work changes what every later piece of work is judged by. */
export function changeOf(before: string, after: string): string {
  if (before === after) return '';
  const now = after ? inCode(after) : 'nothing';
  return `It changes how all later work on this project is checked: ${now} instead of ${before ? inCode(before) : 'nothing'}.`;
}

/** For the worker, to put it right. */
export const faultOf = ({ command, said, isOurs, isAdded }: Checked): string =>
  isOurs ? `Paper Aero tried ${command} itself, and it isn't ready. This is wrong:\n"""\n${said}\n"""` : `Paper Aero ran the project's own check on your folder: ${inCode(command)}. ${isAdded ? 'It failed before your changes too, so leave the other errors alone. This one wasn\'t there before:' : 'It fails with your changes and passes without them. This came first:'}\n"""\n${said}\n"""`;
