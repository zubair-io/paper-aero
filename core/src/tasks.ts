import { McpError, type McpTool } from './mcp.ts';

type Fields = Record<string, unknown>;

/** Where tasks are: the site, and what they're in there, such as `ada/boat`. */
export interface TaskPlace {
  site: string;
  in: string;
}

/**
 * Somewhere tasks can be kept, such as GitLab. Each knows what is particular to its own kind, and offers that as tools.
 * The app around Paper Aero can hand in others.
 */
export interface TaskProvider {
  id: string;
  name: string;
  /** A link to a place there, to show what one looks like. */
  example: string;
  /** Which key it takes, for the person. */
  keyHelp: string;
  /** For the worker that has it: what is particular to it. */
  about: string;
  tools: McpTool[];
  /** Where a link leads, with whatever comes after the place left out. Null when it isn't one of its own. */
  placeAt(link: URL): TaskPlace | null;
  linkTo(place: TaskPlace): string;
  /** Where its requests go, and what says who is asking. */
  api(site: string, key: string): { base: string; headers: Record<string, string> };
  /** Makes sure the place is there and can be seen. */
  look(place: TaskPlace, api: TaskApi): Promise<void>;
  /** Does one of its tools. What it gives back says how things really are now, from the answer and not from what was asked. */
  use(tool: string, input: Fields, place: TaskPlace, api: TaskApi): Promise<string>;
}

/** It couldn't be done the way it was asked, and nothing was changed. */
export class TaskProblem extends Error {}

const TIMEOUT_MS = 30_000;
const MOST_BYTES = 4_000_000;
const MOST_REASON = 400;

/** Asks one site, with the key, and never goes anywhere else. */
export class TaskApi {
  constructor(
    private readonly base: string,
    private readonly headers: Record<string, string>,
    private readonly signal?: AbortSignal,
  ) {}

  get(path: string, query: Record<string, string | number | undefined> = {}): Promise<unknown> {
    const wanted = Object.entries(query).flatMap(([name, value]) => (value === undefined || value === '' ? [] : [[name, String(value)] as [string, string]]));
    return this.ask('GET', wanted.length ? `${path}?${new URLSearchParams(wanted)}` : path);
  }

  async ask(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: object): Promise<unknown> {
    const changes = method !== 'GET';
    const late = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const response = await fetch(`${this.base}${path}`, {
        method,
        // Following it would take the key somewhere they never agreed to.
        redirect: 'manual',
        signal: this.signal ? AbortSignal.any([this.signal, late]) : late,
        headers: { accept: 'application/json', 'user-agent': 'Paper Aero', ...this.headers, ...(body && { 'content-type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      });
      const text = await wordsOf(response, changes);
      if (response.ok) return text ? asJson(text, changes) : null;
      throw new McpError(whyNot(response, text), changes && response.status >= 500, response.status);
    } catch (error) {
      if (this.signal?.aborted) throw this.signal.reason;
      if (error instanceof McpError) throw error;
      const refused = ['ConnectionRefused', 'ECONNREFUSED', 'FailedToOpenSocket', 'ENOTFOUND'].includes(String((error as { code?: unknown }).code));
      throw new McpError(late.aborted ? 'It took too long to answer.' : refused ? 'Nothing answers at that address.' : 'The connection broke.', changes && !refused);
    }
  }
}

/** A place for tasks, spoken to the same way as any other plug-in. */
export class TaskClient {
  constructor(
    private readonly provider: TaskProvider,
    private readonly place: TaskPlace,
    private readonly key: string,
  ) {}

  close(): void {}
  async signedIn(): Promise<void> {}

  async tools(): Promise<McpTool[]> {
    await this.provider.look(this.place, this.api());
    return this.provider.tools;
  }

  /** `in` is one of the places the person picked, on the same site. */
  async call(name: string, { in: within, ...input }: Fields, signal?: AbortSignal): Promise<{ said: string; worked: boolean }> {
    const place = typeof within === 'string' ? { ...this.place, in: within } : this.place;
    try {
      return { said: await this.provider.use(name, input, place, this.api(signal)), worked: true };
    } catch (error) {
      if (error instanceof TaskProblem) return { said: `${error.message} Nothing was changed.`, worked: false };
      throw error;
    }
  }

  private api(signal?: AbortSignal): TaskApi {
    const { base, headers } = this.provider.api(this.place.site, this.key);
    return new TaskApi(base, headers, signal);
  }
}

async function wordsOf(response: Response, changes: boolean): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MOST_BYTES) throw new McpError('It sent back far too much.', changes);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

function asJson(text: string, changes: boolean): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new McpError('It answered with something that can’t be read.', changes);
  }
}

function whyNot({ status, headers }: Response, text: string): string {
  const said = reasonIn(text);
  const words = said && ` It said: ${said}`;
  if (status === 401) return 'It refused the key. It may have run out, or been taken back.';
  if (status === 429 || (status === 403 && headers.get('x-ratelimit-remaining') === '0')) return 'It was asked too often. Try again later.';
  if (status === 403) return `The key isn’t allowed to do that.${words}`;
  if (status === 404) return 'That isn’t there, or the key can’t see it.';
  if (status >= 300 && status < 400) return 'That has moved to another address. Its link has to be put in again, under Plug-ins.';
  return `It answered with an error, ${status}.${words}`;
}

/** Each site puts its reason somewhere else. */
function reasonIn(text: string): string {
  try {
    const { message, error, errors } = fields(JSON.parse(text));
    const said = [message ?? error, errors].filter(Boolean).map((each) => (typeof each === 'string' ? each : JSON.stringify(each)));
    return said.join(' ').slice(0, MOST_REASON);
  } catch {
    return '';
  }
}

export const fields = (value: unknown): Fields => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {});
export const list = (value: unknown): Fields[] => (Array.isArray(value) ? value.map(fields) : []);
export const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '');
/** Models give a list, or one text with commas. */
export const names = (value: unknown): string[] => (Array.isArray(value) ? value.map(text) : text(value).split(',').map((each) => each.trim())).filter(Boolean);

/** The number of a task, also when it was given as `#12`. */
export function numberOf(value: unknown): number {
  const number = Number(text(value).replace(/^#/, ''));
  if (!Number.isSafeInteger(number) || number < 1) throw new TaskProblem('A task is given by its number, such as 12.');
  return number;
}

export const pageOf = (value: unknown): number => Math.min(100, Math.max(1, Math.trunc(Number(value)) || 1));

export function dayOf(value: unknown): string {
  const day = text(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new TaskProblem('A day is given as year, month and day, such as 2027-01-31.');
  return day;
}

/** Both sites make up a label that isn’t there yet, so a slip of the pen would stay in their list for good. */
export function knownLabels(wanted: string[], all: string[]): string[] {
  return wanted.map((label) => {
    const known = all.find((each) => each === label) ?? all.find((each) => each.toLowerCase() === label.toLowerCase());
    if (!known) throw new TaskProblem(`There is no label “${label}”. ${all.length ? `The labels are: ${all.join(', ')}.` : 'There are no labels at all.'}`);
    return known;
  });
}

export const PER_PAGE = 30;
/** Everything on a list that comes in pages. */
export async function everyPage(ask: (page: number) => Promise<unknown>, most = 10): Promise<Fields[]> {
  const found: Fields[] = [];
  for (let page = 1; page <= most; page++) {
    const more = list(await ask(page));
    found.push(...more);
    if (more.length < 100) break;
  }
  return found;
}

/** `#12 Fix the pump (open; labels: bug; due 2027-01-31) https://…` */
export function lineOf({ number, title, state, link, more }: { number: unknown; title: unknown; state: unknown; link: unknown; more: string[] }): string {
  return `#${text(number)} ${text(title)} (${[text(state), ...more].filter(Boolean).join('; ')}) ${text(link)}`.trim();
}

export function pageSaid(lines: string[], page: number, isFull: boolean): string {
  const found = lines.length ? lines.join('\n') : page > 1 ? 'No more tasks.' : 'No tasks like that.';
  return isFull ? `${found}\n(There may be more, on page ${page + 1}.)` : found;
}

/** The first change stands, whatever came of the second, so both are told. */
export async function thenAlso(done: string, also: () => Promise<unknown>, what: string): Promise<string> {
  try {
    await also();
    return `${done}\n${what}: done.`;
  } catch (error) {
    if (!(error instanceof McpError || error instanceof TaskProblem)) throw error;
    const doubt = error instanceof McpError && error.mayHaveHappened ? 'That may or may not have happened.' : 'That was not done.';
    return `${done}\n${what}: ${doubt} ${error.message}`;
  }
}

type Kind = 'string' | 'integer' | 'boolean' | 'array';
interface Given {
  type?: Kind;
  about: string;
  oneOf?: string[];
}

/** One tool, with what it can be given. Those whose name ends with `!` are needed. */
export function tool(name: string, description: string, given: Record<string, string | Given>, does: 'looks' | 'adds' | 'changes'): McpTool {
  const each = Object.entries(given).map(([key, value]): [string, object] => {
    const { type = 'string', about, oneOf } = typeof value === 'string' ? { about: value } : value;
    return [key.replace('!', ''), { type, description: about, ...(type === 'array' && { items: { type: 'string' } }), ...(oneOf && { enum: oneOf }) }];
  });
  const required = Object.keys(given).flatMap((key) => (key.endsWith('!') ? [key.slice(0, -1)] : []));
  return { name, description, schema: { type: 'object', properties: Object.fromEntries(each), ...(required.length && { required }) }, readsOnly: does === 'looks', destroys: does === 'changes' };
}
