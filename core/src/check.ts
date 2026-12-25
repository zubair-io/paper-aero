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
  /** It's Paper Aero's own way of trying what was made, so there is no project that says how. */
  isOurs?: true;
}

/** A project can say here how it's checked, as a command line. */
export const CHECK_FILE = '.paper-aero/check';
const MOST_COMMAND = 2_000;
const MOST_ERROR = 1_500;
const LINES_BEFORE = 2;
const LINES_AFTER = 25;
const AN_ERROR = /\berror\b|\bfail(ed|ure|s)?\b|\bpanicked\b|\bexception\b|\bnot ok\b|[✗✘✕]|Traceback|\w+Error\b/i;
/** Counting that none went wrong isn't an error. */
const NO_ERROR = /\b(0|no) (errors?|fail(ed|ures?|s)?)\b/i;
const ONLY_TELLS = /no test specified/i;

/** How the project checks itself, going by its own files. `read` gives a file as it was before the work, or null. */
export async function commandOf(read: (path: string) => Promise<string | null>, system: System): Promise<string | null> {
  const said = (await read(CHECK_FILE))?.trim();
  if (said) return said.slice(0, MOST_COMMAND);
  const pack = await read('package.json');
  if (pack !== null) {
    const scripts = scriptsIn(pack);
    const lines = ['typecheck', 'test'].map((name) => scripts[name]).filter((line): line is string => typeof line === 'string' && line.trim() !== '' && !ONLY_TELLS.test(line));
    // The scripts as they were, and not by name, because the work may have changed what the name stands for.
    if (lines.length) return `export PATH="$PWD/node_modules/.bin:$PATH"; ${lines.map((line) => `(${line})`).join(' && ')}`;
  }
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
  const at = lines.findIndex((line) => AN_ERROR.test(line) && !NO_ERROR.test(line));
  if (at === -1) return output.slice(-MOST_ERROR).trim();
  return lines.slice(Math.max(0, at - LINES_BEFORE), at + LINES_AFTER).join('\n').slice(0, MOST_ERROR).trim();
}

const inCode = (command: string): string => `\`${command.replace(/^export PATH=\S+; /, '').replace(/\s+/g, ' ').replaceAll('`', "'").slice(0, 120)}\``;

/**
 * Whether what a check says is about this file. Swift writes the module and then the file, and a check that runs in a
 * folder writes paths from there, so the last folder and the name are enough.
 */
export const isNamedIn = (path: string, said: string): boolean => said.toLowerCase().includes(path.toLowerCase().split('/').slice(-2).join('/'));

/** For the record of a step. Empty when there is nothing to say. */
export function recordOf({ how, command, said, isOurs }: Checked): string {
  if (isOurs) return how === 'passed' ? `Paper Aero tried ${command} itself: it starts, and its tests pass.` : `Paper Aero tried ${command} itself, and it isn’t ready: ${said.split('\n')[0]}`;
  if (how === 'none') return '';
  const ran = `Paper Aero ran the project’s own check, ${inCode(command)}`;
  if (how === 'passed') return `${ran}, and it passed.`;
  if (how === 'failed') return `${ran}, and it failed: ${said.split('\n').find((line) => AN_ERROR.test(line))?.trim().slice(0, 200) ?? 'see what it prints'}`;
  if (how === 'before') return `${ran}. It fails without this work too, so it proves nothing here.`;
  return `The project’s own check, ${inCode(command)}, couldn’t be run to its end: ${said}`;
}

/** For the person, beside the question whether it may go in. */
export function noteOf(checked: Checked): string {
  const { how, command, said } = checked;
  if (how === 'none') return `Nothing was checked by Paper Aero itself, because this project doesn’t say how. A command in ${CHECK_FILE} would.`;
  if (how === 'failed') return `This breaks the project’s own check, ${inCode(command)}, which passes without it. ${said.slice(0, 600)}`;
  return recordOf(checked);
}

/** For the person, when the work changes what every later piece of work is judged by. */
export function changeOf(before: string, after: string): string {
  if (before === after) return '';
  const now = after ? inCode(after) : 'nothing';
  return `It changes how all later work on this project is checked: ${now} instead of ${before ? inCode(before) : 'nothing'}.`;
}

/** For the worker, to put it right. */
export const faultOf = ({ command, said, isOurs }: Checked): string =>
  isOurs ? `Paper Aero tried ${command} itself, and it isn't ready. This is wrong:\n"""\n${said}\n"""` : `Paper Aero ran the project's own check on your folder: ${inCode(command)}. It fails with your changes and passes without them. This came first:\n"""\n${said}\n"""`;
