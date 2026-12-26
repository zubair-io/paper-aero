import variant from '@jitl/quickjs-ng-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant, type QuickJSDeferredPromise } from 'quickjs-emscripten-core';

/**
 * Runs one script a model wrote, as a program of its own, so that one that hangs can be ended. The script runs in an engine
 * inside this one that has no files, no network and no way to start anything. All it can do is ask the other end for a tool.
 */

export interface Begin {
  script: string;
  /** What each tool is called in the script, and what it's really called. */
  tools: Record<string, string>;
  most: number;
}
export type Answer = { id: number; said: string } | { id: number; refused: string };
export type Heard = { id: number; tool: string; input: string } | { ended: string; worked: boolean };

const MOST_MEMORY = 64_000_000;
const MOST_STACK = 256_000;
const LONGEST_MS = 5_000;

const AROUND = `
const lines = [];
const plain = (_, value) => value instanceof Map ? Object.fromEntries(value) : value instanceof Set ? [...value] : typeof value === 'bigint' ? String(value) : value;
const shown = (value) => typeof value === 'string' ? value : JSON.stringify(value, plain) ?? String(value);
const log = (...values) => { lines.push(values.map(shown).join(' ')); };
globalThis.console = { log, info: log, warn: log, error: log, debug: log };
const call = globalThis.call;
delete globalThis.call;
const names = JSON.parse(TOOLS);
globalThis.tools = new Proxy({}, {
  get: (_, name) => async (input = {}) => {
    const tool = names[name];
    if (!tool) throw new Error('There is no tool ' + String(name) + ' in a script. There are: ' + [...new Set(Object.keys(names))].join(', ') + '.');
    const said = await call(tool, JSON.stringify(input) ?? '{}');
    if (!/^\\s*[[{]/.test(said)) return said;
    try { return JSON.parse(said); } catch { return said; }
  },
});
// Models leave the \`tools.\` out now and then.
for (const name of Object.keys(names)) globalThis[name] ??= tools[name];
// They also read JSON a second time.
const parse = JSON.parse;
JSON.parse = (text, ...more) => text && typeof text === 'object' ? text : parse(text, ...more);
const placeOf = (error) => { const line = /script\\.js:(\\d+)/.exec(error?.stack ?? '')?.[1]; return line > 1 ? ' (line ' + (line - 1) + ')' : ''; };
globalThis.finish = (value, error, failed) => {
  if (error?.name === 'InternalError' && error.message === 'interrupted') error = new Error('it took too long.');
  const last = failed ? 'The script stopped: ' + (error?.name && error.name !== 'Error' ? error.name + ': ' : '') + (error?.message ?? shown(error)) + placeOf(error) : value === undefined ? '' : shown(value);
  return [...lines, last].filter(Boolean).join('\\n');
};
`;

if (process.send) {
  const tell = (heard: Heard) => process.send!(heard);
  const quick = await newQuickJSWASMModuleFromVariant(variant);
  process.once('message', ({ script, tools, most }: Begin) => {
    const runtime = quick.newRuntime();
    runtime.setMemoryLimit(MOST_MEMORY);
    runtime.setMaxStackSize(MOST_STACK);
    let spent = 0;
    let since = 0;
    runtime.setInterruptHandler(() => spent + performance.now() - since > LONGEST_MS);
    const vm = runtime.newContext();
    const waiting = new Map<number, QuickJSDeferredPromise>();
    let calls = 0;

    vm.newFunction('call', (tool, input) => {
      const id = ++calls;
      const promise = vm.newPromise();
      waiting.set(id, promise);
      tell({ id, tool: vm.getString(tool), input: vm.getString(input) });
      return promise.handle;
    }).consume((call) => vm.setProp(vm.global, 'call', call));
    vm.newString(JSON.stringify(tools)).consume((names) => vm.setProp(vm.global, 'TOOLS', names));
    vm.unwrapResult(vm.evalCode(`(() => {${AROUND}})()`)).dispose();
    const finish = vm.getProp(vm.global, 'finish');

    const end = (value: Parameters<typeof vm.callFunction>[2], failed: boolean) => {
      since = performance.now();
      spent = 0;
      const result = vm.callFunction(finish, vm.undefined, failed ? vm.undefined : value, failed ? value : vm.undefined, failed ? vm.true : vm.false);
      const said = result.error ? 'What the script gave back couldn’t be shown.' : vm.getString(result.value);
      tell({ ended: said.length > most ? `${said.slice(0, most)}… [shortened. Give back less to see all of it]` : said, worked: !failed && !result.error });
    };
    /** Goes on until the script waits for a tool, or is over. */
    const run = (act: () => void) => {
      since = performance.now();
      act();
      const jobs = runtime.executePendingJobs();
      spent += performance.now() - since;
      if (jobs.error) return end(jobs.error, true);
      if (!over) return;
      const state = vm.getPromiseState(over);
      if (state.type === 'fulfilled') end(state.value, false);
      else if (state.type === 'rejected') end(state.error, true);
      else if (!waiting.size) end(vm.newError('It waits for something that never comes.'), true);
    };
    const parses = (code: string): boolean => {
      const read = vm.evalCode(`() => ${code}`, 'script.js');
      (read.error ?? read.value).dispose();
      return !read.error;
    };
    let over: ReturnType<typeof vm.newObject> | null = null;
    process.on('message', (answer: Answer) => {
      const promise = waiting.get(answer.id);
      if (!promise) return;
      waiting.delete(answer.id);
      run(() => ('refused' in answer ? vm.newError(answer.refused).consume((error) => promise.reject(error)) : vm.newString(answer.said).consume((said) => promise.resolve(said))));
    });
    run(() => {
      const body = `(async () => {\n${script}\n})()`;
      // Some write a whole function where only what is in it was asked for. Left alone, that would do nothing and say nothing.
      const whole = `(async () => { const made = (\n${script.replace(/[;\s]+$/, '')}\n); return typeof made === 'function' ? made() : made; })()`;
      const isWhole = /^\s*(async\b|function\b|\()/.test(script) && parses(whole);
      const started = vm.evalCode(isWhole ? whole : body, 'script.js');
      if (started.error) return void end(started.error, true);
      over = started.value;
    });
  });
}
