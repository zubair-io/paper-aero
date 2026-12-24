import { createHash } from 'node:crypto';
import type { Choice, Desk, Request } from './desk.ts';
import { SteppedAside } from './lane.ts';
import type { Reply, ToolCall } from './model.ts';

export type Fields = Record<string, unknown>;

/**
 * Asks a model to fill in a form instead of talking. Smaller models sometimes write the form out as
 * text, so that's read too. Returns null when nothing usable came back.
 */
export async function fillIn(
  desk: Desk,
  choice: Choice,
  form: { name: string; description: string; fields: Record<string, object>; required: string[] },
  request: Omit<Request, 'tools' | 'onText'>,
): Promise<Fields | null> {
  let said = '';
  const asked: Request = {
    ...request,
    tools: [
      {
        type: 'function',
        function: {
          name: form.name,
          description: form.description,
          parameters: { type: 'object', properties: form.fields, required: form.required },
        },
      },
    ],
    onText: (text) => (said += text),
  };
  const ask = async (): Promise<Reply> => {
    said = '';
    try {
      return await desk.ask(choice, asked);
    } catch (error) {
      if (error instanceof SteppedAside) return ask();
      throw error;
    }
  };
  const reply = await ask();
  const call = reply.toolCalls.find(({ function: { name } }) => name === form.name);
  const filled = call ? readArguments(call) : (findObject(said) ?? {});
  const inner = filled['arguments'] ?? filled['parameters'];
  const fields = inner && typeof inner === 'object' ? (inner as Fields) : filled;
  return form.required.every((name) => name in fields) ? fields : null;
}

export function readArguments(call: ToolCall): Fields {
  try {
    const value: unknown = JSON.parse(call.function.arguments || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
  } catch {
    return {};
  }
}

export function findObject(text: string): Fields | null {
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  if (from === -1 || to <= from) return null;
  try {
    return JSON.parse(text.slice(from, to + 1)) as Fields;
  } catch {
    return null;
  }
}

/** Models send lists as real lists, as one string, or as text that holds a list. */
export function asList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // It was a plain string.
  }
  return [value];
}

export function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

/** Asked for a question or nothing, models also write "None needed", or a question without its mark. */
export function asQuestion(text: string): string {
  if (text.includes('?')) return text;
  const asks = /^(who|what|which|where|when|why|how|do|does|did|is|are|can|could|will|would|should|have|has)\b/i.test(text) && text.split(/\s+/).length > 2;
  return asks ? `${text.replace(/[.\s]+$/, '')}?` : '';
}

/** The same for the same input, in whatever order a model wrote it. */
export function fingerprint(input: Record<string, unknown>): string {
  const sorted = JSON.stringify(input, (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value,
  );
  return createHash('sha256').update(sorted).digest('hex');
}
