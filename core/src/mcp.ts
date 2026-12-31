import { Program, Stopped } from './program.ts';

/** The version that needs no greeting first, and the ones that do. */
const NOW = '2026-07-28';
const BEFORE = ['2025-11-25', '2025-06-18', '2025-03-26'];
const CLIENT = { name: 'Paper Aero', version: '1.0.0' };

const LIST_MS = 15_000;
const CALL_MS = 60_000;
/** A program that needs a greeting may say nothing at all to a question before it. The first time, it may have to be downloaded. */
const PROBE_MS = 5_000;
const START_MS = 90_000;
const MOST_BYTES = 4_000_000;
const MOST_LISTS = 10;
const LATE = 'It took too long to answer.';
const UNSUPPORTED = -32022;
const HEADER_NAME = /^[!#$%&'*+.^_`|~\w-]+$/;

export interface McpTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  /** What the server says about itself. It's a promise, not a proof. */
  readsOnly: boolean;
  destroys: boolean;
}

export class McpError extends Error {
  constructor(
    message: string,
    /** False only when it surely didn't happen. */
    readonly mayHaveHappened = false,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** What it said when it wanted someone to sign in: where it explains how, and what for. */
export interface Challenge {
  metadata: string | null;
  scope: string | null;
}

/** It let nobody in, and there was no key to refuse. */
export class NotSignedIn extends McpError {
  constructor(readonly challenge: Challenge) {
    super('It needs a key.');
  }
}

/** A way in that changes over time, unlike a key. */
export interface Access {
  token(): Promise<string>;
  /** Gets a new one after this one was refused. Throws when that isn't possible. */
  renew(refused: string): Promise<void>;
  needsMore(scope: string | null): void;
}

type Fields = Record<string, unknown>;
type Era = { version: string; greeted: boolean; session: string | null };
interface Answer {
  status: number;
  session: string | null;
  result: Fields | null;
  error: { code: number; message: string; supported: string[] } | null;
}

/** Talks to one server, at an address or as a program on this computer. Knows today's protocol, and the one with a greeting that most servers still speak. */
export class Mcp {
  private era: Promise<Era> | null = null;
  private count = 0;
  private readonly headersOf = new Map<string, Map<string, string[]>>();

  constructor(
    private readonly at: string | Program,
    private readonly key: string | Access | null,
    private readonly callMs = CALL_MS,
  ) {}

  close(): void {
    if (this.at instanceof Program) this.at.close();
    this.era = null;
  }

  /** Makes sure of the way in without asking for anything. */
  async signedIn(): Promise<void> {
    if (this.key !== null && typeof this.key !== 'string') await this.key.token();
  }

  /** What it offers. Tools whose description breaks the protocol's rules are left out. */
  async tools(signal?: AbortSignal): Promise<McpTool[]> {
    const found: McpTool[] = [];
    let cursor: unknown;
    for (let page = 0; page < MOST_LISTS; page++) {
      const result = await this.ask('tools/list', cursor === undefined ? {} : { cursor }, LIST_MS, signal);
      if (!Array.isArray(result['tools'])) throw new McpError('That address answered, but not with a list of tools.');
      for (const each of result['tools'] as unknown[]) {
        const { name, description, inputSchema, annotations } = fields(each);
        const schema = fields(inputSchema);
        const headers = headersIn(schema);
        if (typeof name !== 'string' || !name || !headers) continue;
        this.headersOf.set(name, headers);
        const hints = fields(annotations);
        found.push({
          name,
          description: typeof description === 'string' ? description : '',
          schema: { ...schema, type: 'object' },
          readsOnly: hints['readOnlyHint'] === true,
          destroys: hints['readOnlyHint'] !== true && hints['destructiveHint'] === true,
        });
      }
      cursor = result['nextCursor'];
      if (typeof cursor !== 'string' || !cursor) break;
    }
    return found;
  }

  /** Does one thing, once. When it's unclear whether it happened, the error says so and nothing is tried again. */
  async call(name: string, input: Fields, signal?: AbortSignal): Promise<{ said: string; worked: boolean; data?: Fields }> {
    if (!this.headersOf.has(name)) await this.tools(signal);
    const headers = Object.fromEntries(
      [...(this.headersOf.get(name) ?? [])].flatMap(([header, path]) => {
        const value = path.reduce<unknown>((at, step) => fields(at)[step], input);
        return ['string', 'number', 'boolean'].includes(typeof value) ? [[`mcp-param-${header}`, headerValue(String(value))]] : [];
      }),
    );
    const result = await this.ask('tools/call', { name, arguments: input }, this.callMs, signal, { 'mcp-name': headerValue(name), ...headers });
    if (result['resultType'] === 'input_required') return { said: 'It wants something from the person first, which can’t be passed on from here yet. It didn’t happen.', worked: false };
    const data = result['structuredContent'];
    return { said: asWords(result), worked: result['isError'] !== true, ...(data !== undefined && { data: fields(data) }) };
  }

  private async ask(method: string, params: Fields, ms: number, signal?: AbortSignal, headers: Record<string, string> = {}): Promise<Fields> {
    this.era ??= this.meet(signal).catch((error: unknown) => {
      this.era = null;
      throw error;
    });
    const era = await this.era;
    const answer = await this.send(era, method, params, ms, signal, headers);
    if (answer.status === 404 && era.session) {
      // It forgot this conversation, so it did nothing. Greet it again.
      this.era = null;
      return this.ask(method, params, ms, signal, headers);
    }
    if (answer.error) throw new McpError(answer.error.message, false, answer.error.code);
    if (!answer.result) throw new McpError(`It answered with an error, ${answer.status}.`, answer.status >= 500);
    return answer.result;
  }

  /** Finds out which protocol it speaks, by asking for something harmless. */
  private async meet(signal?: AbortSignal): Promise<Era> {
    const now: Era = { version: NOW, greeted: false, session: null };
    const isProgram = this.at instanceof Program;
    const first = isProgram ? await this.discover(now, signal) : await this.send(now, 'tools/list', {}, LIST_MS, signal);
    const known = first.result?.['supportedVersions'];
    if (first.result && (!Array.isArray(known) || known.includes(NOW))) return now;
    if (first.error?.code === UNSUPPORTED && first.error.supported.length && !first.error.supported.some((version) => BEFORE.includes(version))) {
      throw new McpError('It speaks a version of the protocol that isn’t known here.');
    }
    const greeting = { protocolVersion: BEFORE[0], capabilities: {}, clientInfo: CLIENT };
    const { status, session, result, error } = await this.send({ version: BEFORE[0]!, greeted: true, session: null }, 'initialize', greeting, isProgram ? START_MS : LIST_MS, signal);
    // It was still starting when it was asked the first time.
    if (!result && isProgram && (await this.discover(now, signal)).result) return now;
    if (!result) {
      const said = error?.message ?? first.error?.message;
      throw new McpError(said ? `It said: ${said}` : `That address isn’t a plug-in, or it’s not working. It answered ${status}.`);
    }
    const version = String(result['protocolVersion']);
    if (!BEFORE.includes(version)) throw new McpError('It speaks a version of the protocol that isn’t known here.');
    const era = { version, greeted: true, session };
    await this.send(era, 'notifications/initialized', null, LIST_MS, signal);
    return era;
  }

  /** One that is silent speaks an older version, or is still starting. */
  private async discover(now: Era, signal?: AbortSignal): Promise<Answer> {
    return this.send(now, 'server/discover', {}, PROBE_MS, signal).catch((error: unknown) => {
      if (!(error instanceof McpError) || error.message !== LATE) throw error;
      return { status: 200, session: null, result: null, error: null };
    });
  }

  private async send(era: Era, method: string, params: Fields | null, ms: number, signal?: AbortSignal, more: Record<string, string> = {}, isAgain = false): Promise<Answer> {
    const id = params ? ++this.count : undefined;
    const meta = {
      'io.modelcontextprotocol/protocolVersion': era.version,
      'io.modelcontextprotocol/clientInfo': CLIENT,
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const acts = method === 'tools/call';
    const message = { jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params ? { params: era.greeted ? params : { ...params, _meta: meta } } : {}) };
    if (this.at instanceof Program) return this.sendTo(this.at, era, id, message, ms, acts, signal);
    const access = typeof this.key === 'object' ? this.key : null;
    const key = access ? await access.token() : (this.key as string | null);
    signal?.throwIfAborted();
    const late = AbortSignal.timeout(ms);
    try {
      const response = await fetch(this.at, {
        method: 'POST',
        // Following it would take the key somewhere they never agreed to.
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, late]) : late,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(method === 'initialize' ? {} : { 'mcp-protocol-version': era.version }),
          ...(era.greeted ? {} : { 'mcp-method': method, ...more }),
          ...(era.session ? { 'mcp-session-id': era.session } : {}),
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(message),
      });
      const { status } = response;
      const session = response.headers.get('mcp-session-id');
      if (status === 401 || status === 403) {
        await response.body?.cancel();
        const challenge = challengeIn(response.headers.get('www-authenticate') ?? '');
        if (!key) throw new NotSignedIn(challenge);
        if (!access) throw new McpError('It refused the key.');
        if (status === 401 && !isAgain) {
          await access.renew(key);
          return await this.send(era, method, params, ms, signal, more, true);
        }
        if (status === 403 && challenge.error === 'insufficient_scope') {
          access.needsMore(challenge.scope);
          throw new McpError('It needs you to allow more. Sign in again under Plug-ins.');
        }
        throw new McpError(status === 401 ? 'It refused your sign-in.' : 'It doesn’t let you do that.');
      }
      if (status >= 300 && status < 400) throw new McpError('It sends you on to another address. Use that address instead.');
      if (id === undefined) {
        await response.body?.cancel();
        return { status, session, result: null, error: null };
      }
      return { status, session, ...(await answerIn(response, id, acts)) };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof McpError) throw error;
      const refused = ['ConnectionRefused', 'ECONNREFUSED', 'FailedToOpenSocket', 'ENOTFOUND'].includes(String((error as { code?: unknown }).code));
      throw new McpError(late.aborted ? LATE : refused ? 'Nothing answers at that address.' : 'The connection broke.', acts && !refused);
    }
  }

  private async sendTo(program: Program, era: Era, id: number | undefined, message: object, ms: number, acts: boolean, signal?: AbortSignal): Promise<Answer> {
    const late = AbortSignal.timeout(ms);
    try {
      const { session } = program;
      const nothing = { status: 200, session, result: null, error: null };
      // It was started again since it was greeted.
      if (era.session && era.session !== session) return { ...nothing, status: 404 };
      if (id === undefined) return (program.tell(message), nothing);
      const line = await program.ask(id, message, signal ? AbortSignal.any([signal, late]) : late);
      return { ...nothing, ...answerFrom(line, id) };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof Stopped) throw new McpError(error.message, acts && error.mayHaveHappened);
      throw new McpError(late.aborted ? LATE : 'The connection broke.', acts);
    }
  }
}

/** `Bearer resource_metadata="https://…", scope="read write"` */
function challengeIn(header: string): Challenge & { error: string | null } {
  const bearer = /(?:^|,)\s*bearer\s+(.*)$/i.exec(header)?.[1] ?? '';
  const value = (name: string) => {
    const [, quoted, plain] = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^",\\s]+))`, 'i').exec(bearer) ?? [];
    return quoted?.replace(/\\(.)/g, '$1') || plain || null;
  };
  return { metadata: value('resource_metadata'), scope: value('scope'), error: value('error') };
}

/** Reads until the answer to this one question is in, whether it comes on its own or in a stream with other news. */
async function answerIn(response: Response, id: number, acts: boolean): Promise<Pick<Answer, 'result' | 'error'>> {
  const nothing = { result: null, error: null };
  if (!response.body) return nothing;
  const streams = response.headers.get('content-type')?.includes('text/event-stream') ?? false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      size += value?.length ?? 0;
      if (size > MOST_BYTES) throw new McpError('It sent back far too much.', acts);
      text += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (streams) {
        const events = text.split(/\r?\n\r?\n/);
        text = done ? '' : events.pop()!;
        for (const event of events) {
          const answer = answerFrom(event.split(/\r?\n/).flatMap((line) => (line.startsWith('data:') ? [line.slice(5).replace(/^ /, '')] : [])).join('\n'), id);
          if (answer) return answer;
        }
      }
      if (done && streams && response.ok) throw new McpError('It stopped before it answered.', acts);
      if (done) return answerFrom(text, id) ?? nothing;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function answerFrom(text: string, id: number): Pick<Answer, 'result' | 'error'> | null {
  let message: Fields;
  try {
    message = fields(JSON.parse(text));
  } catch {
    return null;
  }
  // An error about a request it couldn't read has no number on it.
  if (message['error'] && (message['id'] === id || message['id'] == null)) {
    const { code, message: said, data } = fields(message['error']);
    const supported = fields(data)['supported'];
    return { result: null, error: { code: Number(code), message: typeof said === 'string' ? said.slice(0, 500) : 'It said no.', supported: Array.isArray(supported) ? supported.map(String) : [] } };
  }
  return message['id'] === id && message['result'] ? { result: fields(message['result']), error: null } : null;
}

function asWords(result: Fields): string {
  const blocks = Array.isArray(result['content']) ? result['content'].map(fields) : [];
  const words = blocks.flatMap((block) => {
    const resource = fields(block['resource']);
    if (block['type'] === 'text') return [String(block['text'] ?? '')];
    if (block['type'] === 'resource_link') return [`${String(block['name'] ?? 'A link')}: ${String(block['uri'] ?? '')}`];
    if (typeof resource['text'] === 'string') return [resource['text']];
    return ['[Something that isn’t text, so it can’t be read here]'];
  });
  if (!words.length && result['structuredContent'] !== undefined) return JSON.stringify(result['structuredContent'], null, 1);
  return words.join('\n\n');
}

/** Which inputs a server wants repeated in headers, or null when it asks for that in a way it mustn't. */
function headersIn(schema: Fields): Map<string, string[]> | null {
  const found = new Map<string, string[]>();
  let allowed = 0;
  const walk = (at: Fields, path: string[]): boolean =>
    Object.entries(fields(at['properties'])).every(([name, value]) => {
      const property = fields(value);
      const header = property['x-mcp-header'];
      if (header === undefined) return walk(property, [...path, name]);
      const isRight = typeof header === 'string' && HEADER_NAME.test(header) && ['string', 'integer', 'boolean'].includes(String(property['type'])) && !found.has(header.toLowerCase());
      if (isRight) found.set(header.toLowerCase(), [...path, name]);
      allowed++;
      return isRight;
    });
  if (!walk(schema, [])) return null;
  const all = JSON.stringify(schema).match(/"x-mcp-header":/g)?.length ?? 0;
  return all === allowed ? found : null;
}

function headerValue(value: string): string {
  const isPlain = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value) && !/^=\?base64\?.*\?=$/.test(value);
  return isPlain ? value : `=?base64?${Buffer.from(value).toString('base64')}?=`;
}

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
}
