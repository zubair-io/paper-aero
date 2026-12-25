import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpTool } from './mcp.ts';
import { Program, Stopped, type Launch } from './program.ts';
import { openWayOut, type Reach, type WayOutOptions } from './way-out.ts';
import { alone } from './workshop.ts';

/** All there is to a plug-in that is made here. */
export const PLAN = 'plugin.json';
export const TOOLS = 'tools.ts';
export const TESTS = 'tools.test.ts';
export const NAMES = [PLAN, TOOLS, TESTS] as const;
export type Code = Record<(typeof NAMES)[number], string>;

/** One version of a plug-in, as it was checked, shown and said yes to. */
export interface Version {
  name: string;
  about: string;
  code: Code;
  reach: Reach;
  tools: MadeTool[];
}
export type MadeTool = Pick<McpTool, 'name' | 'description' | 'schema'>;

/** A plug-in that was made here. */
export interface Made {
  /** Where its code is. It can read that, and never change it. */
  folder: string;
  /** The file in there that has its tools. */
  file: string;
  reach: Reach;
}

/**
 * Speaks the protocol, so a plug-in is only its tools. The network is gone in there, so `fetch` hands what it was asked for
 * to the way out. None of this has to hold a plug-in in: one that gets around it still has no other way to go.
 */
const RUNNER = `
const { AERO_DOOR: door, AERO_PORT: port, AERO_PASS: pass, AERO_CODE: code } = process.env;
for (const name of ['AERO_DOOR', 'AERO_PORT', 'AERO_PASS', 'AERO_CODE']) delete process.env[name];
const out = process.stdout.write.bind(process.stdout);
const say = (message) => out(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
for (const how of ['log', 'info', 'debug']) console[how] = console.error;
const MOST_SAID = 200000;
const ask = globalThis.fetch;
const text = (value) => (typeof value === 'string' ? value : (JSON.stringify(value, null, 1) ?? 'Done.')).slice(0, MOST_SAID);

globalThis.fetch = async (input, init) => {
  const wanted = new Request(input, init);
  const { url, method, signal } = wanted;
  const body = method === 'GET' || method === 'HEAD' ? undefined : Buffer.from(await wanted.arrayBuffer()).toString('base64');
  const answer = await ask('http://' + (port ? '127.0.0.1:' + port : 'door') + '/', {
    ...(door ? { unix: door } : {}),
    method: 'POST',
    signal,
    headers: { authorization: 'Bearer ' + pass },
    body: JSON.stringify({ url, method, headers: Object.fromEntries(wanted.headers), body }),
  });
  const { refused, status, headers, body: said } = await answer.json();
  if (refused) throw new Error(refused);
  return new Response([204, 205, 304].includes(status) ? null : Buffer.from(said, 'base64'), { status, headers });
};

const field = (about) => (typeof about === 'string' ? { type: 'string', description: about } : about);
const schemaOf = (input = {}) => ({
  type: 'object',
  properties: Object.fromEntries(Object.entries(input).map(([name, about]) => { const { optional, ...rest } = field(about); return [name, rest]; })),
  required: Object.entries(input).flatMap(([name, about]) => (field(about).optional ? [] : [name])),
});

const { tools = {} } = await import(code);
const answers = {
  'server/discover': () => ({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }),
  'tools/list': () => ({ tools: Object.entries(tools).map(([name, { about, input }]) => ({ name, description: String(about ?? ''), inputSchema: schemaOf(input) })) }),
  'tools/call': async ({ name, arguments: input = {} }) => {
    try {
      if (!Object.hasOwn(tools, name)) throw new Error('There is no such tool.');
      return { content: [{ type: 'text', text: text(await tools[name].run(input)) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: text(String(error?.message ?? error)) }], isError: true };
    }
  },
};

const hear = async (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) return;
  const answer = answers[method];
  if (!answer) return say({ id, error: { code: -32601, message: 'That isn’t offered here.' } });
  say({ id, result: await answer(params) });
};
let left = '';
const decoder = new TextDecoder();
for await (const bytes of Bun.stdin.stream()) {
  const lines = (left + decoder.decode(bytes, { stream: true })).split('\\n');
  left = lines.pop();
  for (const line of lines) if (line.trim()) void hear(line);
}
process.exit(0);
`;

/** Whoever holds the same code runs the same plug-in, so it's kept under what it is. It's never changed once it's there. */
export function placeFor(folder: string, code: Code): string {
  const at = join(folder, createHash('sha256').update(JSON.stringify(NAMES.map((name) => code[name]))).digest('hex').slice(0, 32));
  mkdirSync(at, { recursive: true, mode: 0o700 });
  NAMES.forEach((name) => writeFileSync(join(at, name), code[name]));
  return realpathSync(at);
}

/**
 * Runs a plug-in that was made here. It has no network, sees none of the person's files or keys, can't change its own code
 * and starts no other programs. Each start is in a new, empty folder, so it remembers nothing from the last.
 */
export function runMade({ folder, file, reach }: Made, options: Omit<WayOutOptions, 'file'>): Program {
  return new Program((): Launch => {
    const own = realpathSync(mkdtempSync(join(tmpdir(), 'aero-')));
    const door = process.platform === 'linux' ? join(own, 'door') : null;
    const way = openWayOut(reach, { ...options, file: door });
    const ended = () => {
      way.close();
      rmSync(own, { recursive: true, force: true });
    };
    const code = realpathSync(folder);
    writeFileSync(join(own, 'run.mjs'), RUNNER);
    const launch = alone({
      line: [process.execPath, '--no-install', join(own, 'run.mjs')],
      own,
      reads: [code],
      port: way.port,
      env: { AERO_CODE: join(code, file), AERO_PASS: way.pass, ...(door ? { AERO_DOOR: door } : { AERO_PORT: String(way.port) }) },
    });
    if (launch) return { ...launch, ended };
    ended();
    throw new Stopped('It can’t be shut in on this computer, so it isn’t started.', false);
  });
}
