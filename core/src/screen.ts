import { cleaned } from './web.ts';

/** One thing in a window: a button, a field, some words. */
export interface Row {
  /** Null for words that nothing can be done with. */
  number: number | null;
  token: string;
  role: string;
  id: string;
  name: string;
  value: string;
  depth: number;
  isOff: boolean;
  isPicked: boolean;
  isSecret: boolean;
  /** Part of a web page, which someone else wrote. */
  isWeb: boolean;
  canPress: boolean;
  /** Text can be written in it: one line, or as many as it takes. */
  takes: 'line' | 'text' | null;
}

export interface Screen {
  title: string;
  rows: Row[];
  /** There was more in the window than was read. */
  isCut: boolean;
}

type Fields = Record<string, unknown>;

const LINES = new Set(['AXTextField', 'AXSearchField', 'AXComboBox', 'AXSecureTextField']);
const FRAME = new Set(['AXCloseButton', 'AXMinimizeButton', 'AXZoomButton', 'AXFullScreenButton']);
const MOST_VALUE = 6_000;
const MOST_LINE = 300;
const MOST_NAME = 120;
const MOST_SHOWN = 12_000;

const words = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');
const all = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter((each): each is Fields => !!each && typeof each === 'object') : []);
const onOneLine = (text: string, most: number): string => {
  const line = cleaned(text).replace(/\s+/g, ' ').trim();
  return line.length > most ? `${line.slice(0, most)}…` : line;
};

/** What Cua Driver saw in the window, without its frame and the menus of the app. */
export function screenIn(data: Fields): Screen {
  const elements = all(data['elements']);
  const leftOut = new Set<number>();
  elements.forEach((each) => {
    const isMenu = each['role'] === 'AXMenuBar' || leftOut.has(Number(each['parent_index'] ?? -1));
    if (isMenu) leftOut.add(Number(each['element_index']));
  });
  const beside = Map.groupBy(all(data['observations']), (each) => Number(each['parent_index'] ?? -1));
  const loose = (parent: number) => (leftOut.has(parent) ? [] : (beside.get(parent) ?? []).map((each) => rowFrom(each, null)));
  const rows = elements.flatMap((each) => {
    const number = Number(each['element_index']);
    const isFrame = leftOut.has(number) || FRAME.has(words(each['subrole']));
    return isFrame ? [] : [...(each['role'] === 'AXWindow' ? [] : [rowFrom(each, number)]), ...loose(number)];
  });
  return { title: onOneLine(words(data['window_title']) || words(elements.find(({ role }) => role === 'AXWindow')?.['label']), MOST_NAME), rows: [...loose(-1), ...rows], isCut: data['truncated'] === true };
}

function rowFrom(each: Fields, number: number | null): Row {
  const role = words(each['role']);
  const isSecret = each['is_password'] === true || [role, words(each['subrole'])].includes('AXSecureTextField');
  const name = ['label', 'title', 'description', 'placeholder'].map((key) => words(each[key]).trim()).find(Boolean) ?? '';
  const value = isSecret ? '' : words(each['value']);
  return {
    number,
    token: words(each['element_token']),
    role,
    id: words(each['automation_id']),
    // Some fields are called by what is in them.
    name: isSecret && !each['placeholder'] ? 'password' : onOneLine(name === value.trim() && role.startsWith('AXText') ? '' : name, MOST_NAME),
    value,
    depth: Number(each['depth'] ?? 0),
    isOff: each['enabled'] === false,
    isPicked: each['selected'] === true || each['checked'] === true || each['checked'] === 'true',
    isSecret,
    isWeb: each['in_web_content'] === true,
    canPress: Array.isArray(each['actions']) && each['actions'].some((action) => /press|pick|open/i.test(String(action))),
    takes: number === null ? null : role === 'AXTextArea' ? 'text' : LINES.has(role) ? 'line' : null,
  };
}

/** Cua Driver leaves out blank space around a text, so that has to be known from elsewhere before the text is written again. */
export const trimmed = (text: string): string => text.replace(/^\p{White_Space}+/u, '').replace(/\p{White_Space}+$/u, '');

/** Where these words are in the text, the first character and the one after the last. What the model saw was cleaned, so that counts too. */
export function placesIn(value: string, find: string): [number, number][] {
  const from = (text: string, words: string) => {
    const at: number[] = [];
    for (let i = text.indexOf(words); words && i >= 0; i = text.indexOf(words, i + words.length)) at.push(i);
    return at;
  };
  const exact = from(value, find);
  if (exact.length) return exact.map((at) => [at, at + find.length]);
  const starts: number[] = [];
  let [seen, at] = ['', 0];
  for (const letter of value) {
    const shown = cleaned(letter);
    seen += shown;
    for (let i = 0; i < shown.length; i++) starts.push(at);
    at += letter.length;
  }
  starts.push(at);
  const words = cleaned(find);
  return from(seen, words).map((i) => [starts[i]!, starts[i + words.length]!]);
}

/** `AXPopUpButton` is a pop up button. */
export const kindOf = ({ role }: Row): string => role.replace(/^AX/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() || 'thing';

/** For the model: a line for each thing, with the number to use it by. Text that spans lines comes in full, as far as it fits. */
export function described({ rows, isCut }: Screen, lookFor = ''): string {
  const wanted = lookFor.toLowerCase().split(/\s+/).filter(Boolean);
  const isWanted = ({ name, value }: Row) => !wanted.length || wanted.some((word) => `${name} ${value}`.toLowerCase().includes(word));
  const lines = rows.filter(isWanted).flatMap((row) => {
    const kind = row.role === 'AXStaticText' ? '' : kindOf(row);
    const value = row.isSecret ? 'hidden' : row.takes === 'text' ? longValue(row.value) : row.value ? `"${onOneLine(row.value, MOST_LINE)}"` : row.takes ? 'empty' : '';
    // Boxes that only hold others say nothing.
    if (!row.name && !value && !(row.number !== null && row.canPress)) return [];
    const said = [row.number === null ? '-' : `[${row.number}]`, kind, row.name ? `"${row.name}"` : row.canPress && !value && '(no name)', value && (row.name || kind ? `= ${value}` : value), row.isOff && '(off, can’t be used now)', row.isPicked && '(picked)'];
    return [`${'  '.repeat(Math.min(Math.max(0, row.depth - 1), 6))}${said.filter(Boolean).join(' ')}`];
  });
  const text = lines.join('\n');
  const isLong = text.length > MOST_SHOWN;
  return [
    isLong ? text.slice(0, MOST_SHOWN) : text || (wanted.length ? 'Nothing in the window has those words.' : 'Nothing in this window can be read. It may only show a picture.'),
    (isLong || isCut) && '(There is more than this. Use look_for with a few words to find the rest.)',
  ].filter(Boolean).join('\n');
}

function longValue(value: string): string {
  if (!value) return 'empty';
  return value.length > MOST_VALUE ? `"""\n${value.slice(0, MOST_VALUE)}\n""" (cut off here, there are ${value.length} characters in all)` : `"""\n${value}\n"""`;
}
