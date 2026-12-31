export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export type Turn =
  | { role: 'system' | 'user'; content: string | Part[] }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface Tool {
  type: 'function';
  function: { name: string; description: string; parameters: object };
}

export interface Reply {
  toolCalls: ToolCall[];
  tokensIn: number;
  tokensOut: number;
  /** It ran out of room before it was done. Half a tool call is worth nothing, so there are none then. */
  cut?: boolean;
}

/** How much a model that reasons should think before it speaks. Only sent where it's understood. */
export type Effort = 'none' | 'low' | 'medium' | 'high';

export interface Model {
  readonly name: string;
  reply(
    turns: Turn[],
    tools: Tool[],
    signal: AbortSignal,
    onText: (text: string) => void,
    effort?: Effort,
    /** The most tokens it may write. Left out when that's up to the provider. */
    most?: number,
  ): Promise<Reply>;
}

export class ModelError extends Error {
  constructor(
    message: string,
    readonly temporary: boolean,
    /** The plan behind this model has run out for now. */
    readonly usedUp = false,
  ) {
    super(message);
  }
}

/** More was sent than the model has room for. The same thing sent shorter can work. */
export class TooLong extends ModelError {
  constructor() {
    super('There was more to read than this model has room for.', false);
  }
}

/** The model tried to use a tool, but not in a way its provider or we could read. Asking again usually works. */
export class Unreadable extends ModelError {
  constructor(message = 'The model sent a step I couldn’t read.') {
    super(message, true);
  }
}

/** The model went on and on. What it said is worth little, and everything else that needs the model waited for it. */
export class Endless extends Unreadable {
  constructor() {
    super('The model didn’t come to an end, so I stopped it.');
  }
}

const TOO_LONG = /context (length|window|size)|maximum context|prompt is (too long|longer)|too many (input )?tokens|exceeds? .{0,40}\btokens\b/i;
const NOT_READ = /\bpars(e|ing)\b.*\b(call|function|tool)|\b(tool|function)[ _]calls?\b.*\b(pars|malformed|invalid|missing)/i;

/**
 * Some models write a tool call into their words, as "to=run.run{…}<|eot|>". People should never see that.
 * Words that could be the start of one are held back until it's clear.
 */
export function withoutCalls(tools: string[], onText: (text: string) => void) {
  const call = new RegExp(`(^|\\s)to=(?:functions\\.)?(?:${tools.join('|') || '(?!)'})\\b`);
  let held = '';
  let leaked = false;
  const send = (text: string) => text && onText(text);
  return {
    write(text: string): void {
      if (leaked) return;
      held = (held + text).replace(/<\|\w+\|>/g, '');
      const at = held.search(call);
      if (at !== -1) {
        leaked = true;
        return void send(held.slice(0, at));
      }
      const unsure = held.search(/(^|\s)(t|to|to=[\w.]*)$|<(\|\w{0,30}\|?)?$/);
      const clear = unsure === -1 ? held : held.slice(0, unsure);
      held = held.slice(clear.length);
      send(clear);
    },
    /** Sends what was held back. Says whether a call was left in the words. */
    end(): boolean {
      if (!leaked) send(held);
      held = '';
      return leaked;
    },
  };
}

/** Some 25,000 tokens, or nine minutes on a good Mac. Nothing Paper Aero asks for in one go is that long. */
const MOST_CHARS = 100_000;
/** This much of the same thing over and over is no answer any more. */
const LOOP_CHARS = 6_000;
const LONGEST_LAP = 1_000;
const LOOK_EVERY = 1_000;

/** Listens to all a model puts out, thinking included, and throws when there will be no end to it. */
export function untilEndless(): (text: string) => void {
  let total = 0;
  let looked = 0;
  let latest = '';
  return (text) => {
    total += text.length;
    latest = (latest + text).slice(-LOOP_CHARS);
    if (total > MOST_CHARS) throw new Endless();
    if (total - looked < LOOK_EVERY || latest.length < LOOP_CHARS) return;
    looked = total;
    if (goesRound(latest)) throw new Endless();
  };
}

function goesRound(text: string): boolean {
  const end = text.slice(-100);
  const lap = text.length - end.length - text.lastIndexOf(end, text.length - end.length - 1);
  return lap <= LONGEST_LAP && text.slice(lap) === text.slice(0, -lap);
}

interface Chunk {
  choices?: {
    delta?: {
      content?: string | null;
      /** What it thinks before it speaks, by the two names providers have for it. */
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { message?: string };
}

const SILENCE_MS = 300_000;

/** Any provider that speaks the OpenAI chat completions format: OpenAI, Ollama, OpenRouter and others. */
export class CompatibleModel implements Model {
  constructor(
    private readonly url: string,
    private readonly key: string | undefined,
    readonly name: string,
    private readonly takesEffort = false,
  ) {}

  async reply(
    turns: Turn[],
    tools: Tool[],
    signal: AbortSignal,
    onText: (text: string) => void,
    effort?: Effort,
    most?: number,
  ): Promise<Reply> {
    const silence = new AbortController();
    let timer = setTimeout(() => silence.abort(), SILENCE_MS);
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => silence.abort(), SILENCE_MS);
    };
    try {
      const response = await fetch(`${this.url.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        // Following one could take the key, or the request, somewhere nobody chose.
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          ...(this.key ? { authorization: `Bearer ${this.key}` } : {}),
        },
        body: JSON.stringify({
          model: this.name,
          messages: turns,
          ...(tools.length ? { tools } : {}),
          ...(effort && this.takesEffort ? { reasoning_effort: effort } : {}),
          ...(most ? { max_tokens: most } : {}),
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal: AbortSignal.any([signal, silence.signal]),
      });
      if (!response.ok || !response.body) {
        const said = (await response.text()).slice(0, 500);
        console.error(`Model answered ${response.status}: ${said}`);
        if (tools.length && response.status !== 429 && NOT_READ.test(said)) throw new Unreadable();
        if ((response.status === 400 || response.status === 413) && TOO_LONG.test(said)) throw new TooLong();
        const usedUp = response.status === 402 || (response.status === 429 && /quota|usage limit|billing|credit/i.test(said));
        throw new ModelError(
          usedUp ? 'The plan for this model has run out for now.' : describeStatus(response.status),
          !usedUp && (response.status === 429 || response.status >= 500),
          usedUp,
        );
      }
      return await this.read(response.body, tools, onText, heard);
    } catch (error) {
      if (signal.aborted || error instanceof ModelError) throw error;
      if (silence.signal.aborted) throw new ModelError('The model stopped responding.', true);
      console.error('Model request failed:', error);
      throw new ModelError("I couldn't reach the model.", true);
    } finally {
      clearTimeout(timer);
    }
  }

  private async read(
    body: ReadableStream<Uint8Array>,
    tools: Tool[],
    onText: (text: string) => void,
    heard: () => void,
  ): Promise<Reply> {
    const calls: ToolCall[] = [];
    const words = withoutCalls(tools.map(({ function: { name } }) => name), onText);
    let usage = { tokensIn: 0, tokensOut: 0 };
    let finished = false;
    let cut = false;
    const listen = untilEndless();
    for await (const data of serverEvents(body)) {
      heard();
      if (data === '[DONE]') {
        finished = true;
        break;
      }
      const chunk = JSON.parse(data) as Chunk;
      if (chunk.error) {
        const said = chunk.error.message ?? '';
        console.error('Model reported an error:', said);
        if (tools.length && NOT_READ.test(said)) throw new Unreadable();
        if (TOO_LONG.test(said)) throw new TooLong();
        throw new ModelError(said ? `The model’s provider said: “${said.slice(0, 300)}”` : 'The model reported an error.', false);
      }
      if (chunk.usage) {
        usage = { tokensIn: chunk.usage.prompt_tokens ?? 0, tokensOut: chunk.usage.completion_tokens ?? 0 };
      }
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason) finished = true;
      cut ||= choice?.finish_reason === 'length';
      listen(choice?.delta?.reasoning ?? choice?.delta?.reasoning_content ?? '');
      listen(choice?.delta?.content ?? '');
      if (choice?.delta?.content) words.write(choice.delta.content);
      for (const part of choice?.delta?.tool_calls ?? []) {
        const call = (calls[part.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        call.id ||= part.id ?? '';
        call.function.name += part.function?.name ?? '';
        call.function.arguments += part.function?.arguments ?? '';
        listen(part.function?.arguments ?? '');
      }
    }
    if (!finished) throw new ModelError('The answer was cut off.', true);
    const leaked = words.end();
    if (cut) return { toolCalls: [], ...usage, cut };
    const toolCalls = calls.filter(Boolean);
    if (leaked && !toolCalls.length) throw new Unreadable();
    return { toolCalls, ...usage };
  }
}

export async function* serverEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buffer.startsWith('data:')) yield buffer.slice(5).trim();
}

function describeStatus(status: number): string {
  if (status === 401 || status === 403) return 'The model refused the key it was given.';
  if (status === 404) return "The model provider doesn't know this model.";
  if (status === 413) return 'That was too much for the model to read at once.';
  if (status === 429) return 'The model is busy, or its limit has been reached.';
  return `The model returned an error (${status}).`;
}
