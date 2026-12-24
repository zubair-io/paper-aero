import { withRoomToAnswer } from './harness.ts';
import { SteppedAside } from './lane.ts';
import { ModelError, TooLong, Unreadable, type Part, type Reply, type Tool, type ToolCall, type Turn } from './model.ts';

/** The one model that another harness may use, reached through this program so that its limits, turns and key stay here. */
export interface ToModel {
  /** How much it can have in mind, in tokens. */
  context: number;
  ask(turns: Turn[], tools: Tool[], signal: AbortSignal, onText: (text: string) => void): Promise<Reply>;
}

export interface Door {
  /** Where it listens, unless that is a file. */
  port: number | null;
  /** What to send as the key. It opens this door and nothing else. */
  pass: string;
  /** What stopped the model from answering, if that wasn't the harness's own doing. */
  readonly trouble: unknown;
  /** It was asked as often as it may be, so it answers no more. */
  readonly spent: boolean;
  /** Offers the model no tools the next time. Without any, no call can come out broken. */
  putToolsAway(): void;
  close(): void;
}

/** So that nobody on the way takes the silence of a slow model for a broken line. */
const STILL_HERE_MS = 10_000;
const MOST_UNREAD = 1;
const MOST_SENT = 32 * 1024 * 1024;
/** Harnesses know by such words that they sent too much, and shorten it. */
const TOO_LONG = 'This model’s maximum context length was exceeded: the prompt is too long.';

/**
 * Speaks the format of OpenAI's chat completions to a harness, and asks the one model it's for. Whatever else a harness
 * asks for isn't there. It listens on a file, or on a port of this computer only. Any command the harness runs can find
 * the key and ask too, so `most` counts every request, and nothing goes through that a provider would open or look up.
 * After `until` the model is asked nothing more.
 */
export function openDoor(model: ToModel, file: string | null, most: number, until?: AbortSignal): Door {
  const pass = crypto.randomUUID();
  const closed = new AbortController();
  let trouble: unknown = null;
  let asked = 0;
  let withoutTools = false;
  let saidTooLong = false;

  const ask = async (turns: Turn[], tools: Tool[], signal: AbortSignal): Promise<Reply & { text: string }> => {
    for (let unread = 0; ; ) {
      signal.throwIfAborted();
      let text = '';
      try {
        const reply = { ...(await model.ask(turns, tools, signal, (more) => (text += more))), text };
        // Writing down what to keep, a harness offers no tools.
        if (tools.length) saidTooLong = false;
        return reply;
      } catch (error) {
        if (error instanceof SteppedAside) continue;
        // The same again would break off in the same place. Told this, a harness shortens it, but not twice for one answer.
        // One that finds nothing to shorten stops there, so the broken call stays known as its trouble.
        if (error instanceof Unreadable && !saidTooLong && JSON.stringify([turns, tools]).length > withRoomToAnswer(model.context)) {
          saidTooLong = true;
          trouble = error;
          throw new TooLong();
        }
        if (error instanceof Unreadable && ++unread <= MOST_UNREAD) continue;
        throw error;
      }
    }
  };

  const server = Bun.serve({
    ...(file === null ? { hostname: '127.0.0.1', port: 0, idleTimeout: 0 } : { unix: file }),
    maxRequestBodySize: MOST_SENT,
    async fetch(request: Request) {
      if (request.headers.get('authorization') !== `Bearer ${pass}`) return refusal(401, 'That isn’t the key for this.');
      if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/chat/completions')) return refusal(404, 'There is nothing here.');
      const body = (await request.json().catch(() => null)) as { messages?: unknown; tools?: unknown } | null;
      if (!Array.isArray(body?.messages)) return refusal(400, 'There are no messages in that.');
      if (++asked > most) return refusal(403, 'This step has used up its turns.');
      const turns = body.messages.map((message) => turnFrom(message as Sent));
      const sent = Array.isArray(body.tools) ? body.tools.flatMap(toolFrom) : [];
      const tools = withoutTools ? [] : sent;
      if (sent.length) withoutTools = false;
      trouble = null;
      const gone = new AbortController();
      const signal = AbortSignal.any([closed.signal, gone.signal, ...(until ? [until] : [])]);
      const words = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(out) {
            const send = (line: string) => signal.aborted || out.enqueue(words.encode(`${line}\n\n`));
            const still = setInterval(() => send(': still here'), STILL_HERE_MS);
            send(': here');
            try {
              const reply = await ask(turns, tools, signal);
              chunksOf(reply).forEach((chunk) => send(`data: ${JSON.stringify(chunk)}`));
              send('data: [DONE]');
            } catch (error) {
              if (!signal.aborted && !(error instanceof TooLong)) trouble = error;
              const message = error instanceof TooLong ? TOO_LONG : error instanceof ModelError ? error.message : 'The model couldn’t answer.';
              send(`data: ${JSON.stringify({ error: { message, type: 'invalid_request_error', ...(error instanceof TooLong && { code: 'context_length_exceeded' }) } })}`);
            } finally {
              clearInterval(still);
              if (!signal.aborted) out.close();
            }
          },
          cancel: () => gone.abort(),
        }),
        { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } },
      );
    },
  });

  return {
    port: server.port ?? null,
    pass,
    get trouble() {
      return trouble;
    },
    get spent() {
      return asked > most;
    },
    putToolsAway() {
      withoutTools = true;
    },
    close() {
      closed.abort();
      void server.stop(true);
    },
  };
}

interface Sent {
  role?: string;
  content?: unknown;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

/** Only what a model here is ever sent, so nothing a harness adds reaches a provider. */
function turnFrom({ role, content, tool_calls: calls, tool_call_id: call }: Sent): Turn {
  if (role === 'assistant') return { role, content: textIn(content), ...(calls?.length ? { tool_calls: calls.map(callFrom) } : {}) };
  if (role === 'tool') return { role, tool_call_id: String(call), content: textIn(content) };
  const pictures = Array.isArray(content) ? content.flatMap(pictureFrom) : [];
  return { role: role === 'system' || role === 'developer' ? 'system' : 'user', content: pictures.length ? [{ type: 'text', text: textIn(content) }, ...pictures] : textIn(content) };
}

const callFrom = ({ id, function: { name, arguments: input } }: ToolCall): ToolCall => ({ id: String(id), type: 'function', function: { name: String(name), arguments: String(input) } });

/** Only a tool the harness carries out itself. Some providers have their own that search or open pages, and that would be a way out. */
function toolFrom(sent: Partial<Tool> | null): Tool[] {
  const { name, description, parameters } = sent?.function ?? {};
  if (sent?.type !== 'function' || typeof name !== 'string') return [];
  return [{ type: 'function', function: { name, description: String(description ?? ''), parameters: parameters ?? { type: 'object' } } }];
}

/** Only a picture that is in the request itself. Its provider would fetch one at an address, and what is in the address would be out. */
function pictureFrom(part: { type?: unknown; image_url?: { url?: unknown } } | null): Part[] {
  const url = part?.type === 'image_url' ? part.image_url?.url : null;
  return typeof url === 'string' && /^data:image\//i.test(url) ? [{ type: 'image_url', image_url: { url } }] : [];
}

function textIn(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part: { text?: unknown } | null) => (typeof part?.text === 'string' ? part.text : '')).join('') : '';
}

function chunksOf({ text, toolCalls, tokensIn, tokensOut, cut }: Reply & { text: string }): object[] {
  const chunk = (more: object) => ({ id: 'reply', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'model', ...more });
  const delta = {
    role: 'assistant',
    content: text,
    ...(toolCalls.length ? { tool_calls: toolCalls.map((call, index) => ({ index, ...call })) } : {}),
  };
  return [
    chunk({ choices: [{ index: 0, delta, finish_reason: null }] }),
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: cut ? 'length' : toolCalls.length ? 'tool_calls' : 'stop' }] }),
    chunk({ choices: [], usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, total_tokens: tokensIn + tokensOut } }),
  ];
}

const refusal = (status: number, message: string) => Response.json({ error: { message } }, { status });
