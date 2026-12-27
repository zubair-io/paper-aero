import { readFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** A file as a model would get it: how many characters it takes of what the model can hold. */
export interface Sized {
  path: string;
  size: number;
}

export interface Files {
  /** How many there are to pick from. */
  count: number;
  /** The likeliest first. All of them when there are few. */
  found: Sized[];
}

/** A file now. No text when it's too long to hand over, and no size when it isn't there. */
export interface FileNow {
  path: string;
  size: number | null;
  text: string | null;
}

/** A change from the project's history: what it was called, and the files it was in. */
export interface PastChange {
  title: string;
  paths: string[];
}

/** What one step works with. */
export interface StepFiles {
  change: string[];
  make: string[];
  /** Only to look at, the most needed first. */
  read: string[];
  /** Belongs to the same work, and has a step of its own because it didn't fit in here. */
  apart: string[];
}

const MOST_FOUND = 40;
const MOST_TERMS = 60;
const MOST_FILE = 200_000;
const MOST_SEARCHED = 100_000_000;
const AT_ONCE = 32;
/** What a file nobody has written yet is taken to need: about a hundred lines. */
export const NEW_FILE = 3_500;
/** Part of the room stays free for looking at something else as well. */
const FOR_CHANGES = 0.75;
/** How many of the past changes that are most like the work are looked at. */
const MOST_ALIKE = 20;
/** Dampens the lead of the first few in a ranking when two are put together. */
const EVEN_OUT = 30;
const NOT_WRITTEN = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|Package\.resolved|[^/]+\.(min\.(js|css)|map|snap|svg))$/i;
const COMMON = new Set(
  'the and for with from this that then them they their have has had was were are you your not but all any can will would should could into when what which who how its about make makes made making use uses used using add adds change changes work works working step steps part parts file files folder project code app new own one two only also than more most after before where there here just like need needs want wants let get gets set does done test tests'.split(' '),
);

/** Characters as they are sent, where a quote and a new line take two. */
export const sentSize = (text: string): number => JSON.stringify(text).length;

/** The start of each word that says something, and how much it counts. The first text counts most. */
function termsIn(texts: string[]): Map<string, number> {
  const terms = new Map<string, number>();
  texts.forEach((text, i) => {
    for (const [word] of text.matchAll(/[\p{L}\p{N}_]{3,}/gu)) {
      for (const piece of [word, ...word.split(/_|(?<=\p{Ll})(?=\p{Lu})/u)]) {
        const plain = piece.toLowerCase();
        const stem = plain.length > 5 ? plain.replace(/(ing|ers?|ed|es|s)$/, '') : plain.replace(/s$/, '');
        if (stem.length < 3 || COMMON.has(plain) || /^\d+$/.test(stem) || (!terms.has(stem) && terms.size >= MOST_TERMS)) continue;
        terms.set(stem, Math.max(terms.get(stem) ?? 0, i === 0 ? 3 : 1));
      }
    }
  });
  return terms;
}

/**
 * The files these texts point to. A file that is named comes first. The others are ranked in two ways that are put
 * together: by the words in their path and text, where a word that is in few files counts more, and by the past
 * changes with a title like these texts.
 */
export async function findFiles(place: string, all: string[], texts: string[], past: PastChange[] = []): Promise<Files> {
  const terms = termsIn(texts);
  const names = [...terms.keys()];
  const said = texts.join('\n');
  const looksFor = names.length ? new RegExp(names.map((name) => name.replace(/[^\p{L}\p{N}_]/gu, '')).join('|'), 'giu') : null;
  const isNamed = (path: string) => said.includes(path) || (basename(path).includes('.') && new RegExp(String.raw`(^|[^\w.-])${RegExp.escape(basename(path))}(?![\w-])`).test(said));
  const inName = (path: string) => names.filter((name) => path.toLowerCase().includes(name));
  const files = all
    .filter((path) => !NOT_WRITTEN.test(path))
    .map((path) => ({ path, bytes: statSync(join(place, path), { throwIfNoEntry: false })?.size ?? 0, named: isNamed(path), inName: inName(path), size: 0, times: new Map<string, number>() }))
    .filter(({ bytes }) => bytes <= MOST_FILE)
    .toSorted((a, b) => Number(b.named) - Number(a.named) || b.inName.length - a.inName.length);

  let left = MOST_SEARCHED;
  const texty: typeof files = [];
  for (let i = 0; i < files.length; i += AT_ONCE) {
    const some = files.slice(i, i + AT_ONCE);
    const read = await Promise.all(some.map(async (file) => ((left -= file.bytes) < 0 ? null : readFile(join(place, file.path), 'utf8').catch(() => '\0'))));
    some.forEach((file, j) => {
      const text = read[j];
      if (text?.includes('\0')) return;
      texty.push(file);
      file.size = text == null ? file.bytes : sentSize(text);
      if (text && looksFor) for (const [match] of text.matchAll(looksFor)) file.times.set(match.toLowerCase(), (file.times.get(match.toLowerCase()) ?? 0) + 1);
    });
  }

  const rare = new Map(names.map((name) => [name, Math.log(1 + texty.length / (1 + texty.filter(({ times, inName }) => times.has(name) || inName.includes(name)).length))]));
  const byWords = ({ path, inName, times, size }: (typeof files)[number]) =>
    names.reduce((sum, name) => {
      const count = times.get(name) ?? 0;
      const inPath = !inName.includes(name) ? 0 : basename(path).toLowerCase().includes(name) ? 2.5 : 1;
      return sum + terms.get(name)! * rare.get(name)! * (inPath + count / (count + 1 + size / 20_000));
    }, 0);
  const before = byPast(past, terms);
  const words = placesOf(texty.map((file) => [file.path, byWords(file)]));
  const changes = placesOf(texty.map(({ path }) => [path, before.get(path) ?? 0]));
  const worth = ({ path, named }: (typeof files)[number]) => (named ? 1 : 0) + (words.get(path) ?? 0) + (changes.get(path) ?? 0);
  const ranked = texty.map((file) => ({ file, worth: worth(file) })).filter((each) => each.worth > 0 || texty.length <= MOST_FOUND);
  return {
    count: texty.length,
    found: ranked.toSorted((a, b) => b.worth - a.worth || a.file.path.localeCompare(b.file.path)).slice(0, MOST_FOUND).map(({ file: { path, size } }) => ({ path, size })),
  };
}

/** How much the past changes most like these words point to each file. */
function byPast(past: PastChange[], terms: Map<string, number>): Map<string, number> {
  const titles = past.map(({ title, paths }) => ({ title: title.toLowerCase(), paths }));
  const rare = new Map([...terms.keys()].map((name) => [name, Math.log(1 + titles.length / (1 + titles.filter(({ title }) => title.includes(name)).length))]));
  const alike = titles
    .map(({ title, paths }) => ({ paths, worth: [...terms].reduce((sum, [name, counts]) => sum + (title.includes(name) ? counts * rare.get(name)! : 0), 0) }))
    .filter(({ worth }) => worth > 0)
    .toSorted((a, b) => b.worth - a.worth)
    .slice(0, MOST_ALIKE);
  const found = new Map<string, number>();
  for (const { paths, worth } of alike) for (const path of paths) found.set(path, (found.get(path) ?? 0) + worth / Math.sqrt(paths.length));
  return found;
}

/** What a place in a ranking is worth, so that two rankings can be added up. All of them together stay under one. */
const placesOf = (worth: [string, number][]): Map<string, number> =>
  new Map(worth.filter(([, each]) => each > 0).toSorted(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([path], i) => [path, 1 / (EVEN_OUT + i)]));

/** A path as it would be in the folder, or empty when it leads out of it. */
export function pathIn(given: string): string {
  const path = given.trim().replace(/^[`'"]+|[`'"]+$/g, '').replace(/^(\.?\/)+/, '');
  return !path || path.endsWith('/') || path.split('/').includes('..') ? '' : path;
}

/**
 * Puts what has to be changed and made into as few steps as its size allows, in that order. What is only looked at goes
 * wherever there is room left. A file too big for any step gets one of its own, and is read there in pieces.
 */
export function splitUp({ change, make, read }: Omit<StepFiles, 'apart'>, sizeOf: (path: string) => number, room: number, most: number): StepFiles[] {
  const work = [...make, ...change];
  const each = read.length ? room * FOR_CHANGES : room;
  const groups: { paths: string[]; size: number }[] = [];
  for (const path of work) {
    const size = make.includes(path) ? NEW_FILE : sizeOf(path);
    const last = groups.at(-1);
    if (last && (last.size + size <= each || groups.length >= most)) {
      last.paths.push(path);
      last.size += size;
    } else groups.push({ paths: [path], size });
  }
  return (groups.length ? groups : [{ paths: [], size: 0 }]).map(({ paths }, i) => ({
    change: paths.filter((path) => !make.includes(path)),
    make: paths.filter((path) => make.includes(path)),
    // What an earlier step made or changed is what this one most likely builds on.
    read: [...read, ...groups.slice(0, i).flatMap((group) => group.paths)],
    apart: work.filter((path) => !paths.includes(path)),
  }));
}

/** Each step by what it's about and the files it's for, so two never have the same name. */
export function namesOf(title: string, steps: StepFiles[]): string[] {
  const names = steps.map(({ change, make }) => [...make, ...change].map((path) => basename(path)).join(', '));
  return names.map((name, i) => {
    const same = names.indexOf(name) !== names.lastIndexOf(name);
    const paths = [...steps[i]!.make, ...steps[i]!.change];
    const where = same ? `${basename(dirname(paths[0] ?? ''))}/${name}` : name;
    const end = `: ${where}`.slice(0, 50);
    return `${title.slice(0, 78 - end.length)}${end}${same ? ` ${i + 1}` : ''}`;
  });
}

const inFull = ({ path, text }: FileNow): string => `FILE: ${path}\n${text}${text!.endsWith('\n') ? '' : '\n'}END FILE`;

/** The files that most likely answer a question about them: as many as fit in `room` in full, the likeliest first. */
export function showFiles(files: FileNow[], room: number): string {
  let left = room;
  const whole = files.filter(({ size, text }) => text !== null && size !== null && size <= left && (left -= size) >= 0);
  return whole.length ? `The files that most likely have to do with it, as they are now, so don’t read these again:\n\n${whole.map(inFull).join('\n\n')}` : '';
}

const inList = (paths: string[]): string => paths.map((path) => `\`${path}\``).join(', ');

/** What a step is told of its files. Those that fit in `room` are there in full, the ones it changes first. */
export function describeFiles({ change, make, read, apart }: StepFiles, now: FileNow[], room: number): string {
  const files = new Map(now.map((file) => [file.path, file]));
  const isThere = (path: string) => files.get(path)?.size != null;
  let left = room;
  const whole: string[] = [];
  const named: string[] = [];
  for (const path of new Set([...change, ...make, ...read])) {
    const file = files.get(path);
    if (file?.size == null) continue;
    const fits = file.text !== null && file.size <= left;
    if (fits) left -= file.size;
    if (fits) whole.push(inFull(file));
    else named.push(`\`${path}\` (${file.size.toLocaleString('en-US')} characters)`);
  }
  const toMake = make.filter((path) => !isThere(path));
  const others = apart.filter((path) => !read.includes(path));
  return [
    [
      toMake.length ? `Make ${inList(toMake)}.` : '',
      change.length ? `Change ${inList(change)}.` : '',
      others.length ? `Leave ${inList(others)} for now: a later step is for ${others.length > 1 ? 'those' : 'that'}, because it doesn’t all fit in your memory at once.` : '',
    ].filter(Boolean).join(' '),
    whole.length ? `The files for this step, so don’t read them again. What you do to them follows below, and some of it may be in here already:\n\n${whole.join('\n\n')}` : '',
    named.length ? `These are for this step too, and too long to show here. Find the place with search_files and read only that: ${named.join(', ')}.` : '',
  ].filter(Boolean).join('\n\n');
}

const IS_FILE = /^[\w@][\w@./+-]*\.(ts|tsx|js|jsx|mjs|cjs|json|html|css|scss|md|txt|py|rs|go|swift|kt|java|c|h|cc|cpp|hpp|cs|rb|php|sh|sql|toml|ya?ml|xml|csv|wgsl|metal)$/i;

/** The files a text names in `code`, outside its blocks of code. */
export function pathsIn(text: string): string[] {
  const words = text.replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1.*$/gm, '');
  return [...new Set([...words.matchAll(/`([^`\s]+)`/g)].map(([, said]) => said!.replace(/^\.\//, '').replace(/:\d+(-\d+)?$/, '')))].filter((path) => IS_FILE.test(path) && !path.includes('..')).slice(0, 20);
}
