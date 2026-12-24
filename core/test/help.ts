import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Capability } from '../src/capability.ts';
import { openHome, type Home } from '../src/home.ts';
import type { HomeOptions } from '../src/home.ts';
import type { Notice } from '../src/notices.ts';
import type { Runner } from '../src/workers.ts';
import type { Model, Reply, Tool, Turn } from '../src/model.ts';

const folders: string[] = [];
const homes: Home[] = [];

export function cleanUp(): void {
  homes.splice(0).forEach((home) => {
    try {
      home.close();
    } catch {
      // The test closed it.
    }
  });
  folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true }));
}

export function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'paper-aero-'));
  folders.push(path);
  return path;
}

export type Script = (turns: Turn[], say: (text: string) => void, signal: AbortSignal, tools: Tool[]) => Promise<Partial<Reply> | void>;

/** A model that only talks. Notes, plans and the rest come back empty. */
export function scripted(script: Script): Model {
  return {
    name: 'scripted',
    async reply(turns, tools, signal, onText) {
      const quiet = tools.some(({ function: { name } }) => name === 'keep_notes' || name === 'follow_up' || name === 'before_start');
      const reply = quiet ? {} : await script(turns, onText, signal, tools);
      return { toolCalls: [], tokensIn: 1, tokensOut: 1, ...reply };
    },
  };
}

/** A model that hears everything, notes and plans included. */
export function everything(script: Script): Model {
  return {
    name: 'scripted',
    async reply(turns, tools, signal, onText) {
      return { toolCalls: [], tokensIn: 1, tokensOut: 1, ...(await script(turns, onText, signal, tools)) };
    },
  };
}

export function openWith(model: Model | null, at = folder(), more: { slots?: number; capabilities?: Capability[]; runner?: Runner; notify?: (notice: Notice) => void; options?: Partial<HomeOptions> } = {}) {
  const home = openHome({
    folder: at,
    retryAfter: [1, 1],
    connect: () => model!,
    ...(more.capabilities ? { capabilities: more.capabilities } : {}),
    ...(more.runner ? { runner: more.runner } : {}),
    ...more.options,
    ...(more.notify ? { notify: more.notify } : {}),
    ...(model
      ? { connections: [{ id: 'test', name: 'Test', url: 'https://model.example/v1', key: null, slots: more.slots ?? 20, models: ['scripted'] }] }
      : {}),
  });
  homes.push(home);
  const say = (text: string, attached: string[] = [], place = 'main') =>
    home.chat.say({ id: crypto.randomUUID(), place, text, files: attached, tz: 'America/New_York' });
  return { ...home, at, say };
}

export function call(name: string, input: object): Partial<Reply> {
  return { toolCalls: [{ id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(input) } }] };
}

export const has = (tools: Tool[], name: string) => tools.some((tool) => tool.function.name === name);

export function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

export async function until(what: string, check: () => unknown, ms = 2_000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await Bun.sleep(2)) {
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
  }
}

/** Everything Paper Aero itself told the model: the rules, and how things stand now. */
export const given = (turns: Turn[]): string =>
  turns
    .filter(({ role, content }) => role === 'system' || (role === 'user' && String(content).startsWith('[Added by Paper Aero')))
    .map(({ content }) => String(content))
    .join('\n\n');
