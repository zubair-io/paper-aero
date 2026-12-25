import { join } from 'node:path';
import type { Fields } from './form.ts';
import { Lane, LATER } from './lane.ts';
import type { Tool } from './model.ts';
import type { Answer, Begin, Heard } from './script-inside.ts';

export const RUN_SCRIPT = 'run_script';
/** What is shown of what a script gave back, in characters. It is there to give back little. */
const MOST_SHOWN = 8_000;
const MOST_CALLS = 200;
const AT_ONCE = 4;
/** In all, the tools it calls included. */
const LONGEST_MS = 120_000;
/** Nothing heard for this long, while no tool was working for it. */
const SILENT_MS = 10_000;

/** Said to the script, which can go on. Any other error ends the step, as it would for a call outside a script. */
export class Refused extends Error {}

/** `calendar__list_events` stays as it is. A name with a dash in it can't be written after a dot. */
const inScript = (name: string): string => name.replace(/\W/g, '_');

export const scriptTool = (names: string[]): Tool => ({
  type: 'function',
  function: {
    name: RUN_SCRIPT,
    description: `Run a small JavaScript script that calls your tools, works the answer out and gives back only that. Use it when you would make three calls or more, or have to count, add up, sort or compare what they give: a script doesn't miscount. In it, \`await tools.${inScript(names[0]!)}({…})\` makes a call with the same input as outside, and gives the text it gives you, or an object if that is JSON. In a script: ${names.map(inScript).join(', ')}. Several at once: \`await Promise.all(…)\`. If you haven't seen what a tool's text looks like, call it once by itself first. Then take what you need out of the texts inside the script, with a regular expression for example, and \`return\` the answer and the few lines or numbers it rests on, never whole texts: reading those is what the script saves you. Each script starts empty: nothing is left from an earlier one, so do it all in one. When it has given you the answer, you have it, so go on without fetching it again.`,
    parameters: { type: 'object', properties: { script: { type: 'string', description: 'The body of an async function' } }, required: ['script'] },
  },
});

/** Runs a script and answers its calls with `use`. The words are for the model to read, and hold what the tools gave. */
export async function runScript(script: string, names: string[], use: (tool: string, input: Fields) => Promise<string>, signal: AbortSignal, tz: string): Promise<{ said: string; worked: boolean }> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<{ said: string; worked: boolean }>();
  const stopped = new AbortController();
  const running = AbortSignal.any([signal, stopped.signal]);
  const lane = new Lane(AT_ONCE);
  let calls = 0;
  let open = 0;
  let silent: ReturnType<typeof setTimeout> | undefined;
  const stop = (why: string) => resolve({ said: `The script was stopped: ${why}`, worked: false });
  const listen = () => {
    clearTimeout(silent);
    if (!open) silent = setTimeout(() => stop('it took too long.'), SILENT_MS);
  };
  const call = async ({ id, tool, input }: Extract<Heard, { id: number }>): Promise<Answer> => {
    if (!names.includes(tool)) return { id, refused: 'That can’t be used in a script.' };
    if (++calls > MOST_CALLS) return { id, refused: `A script can make ${MOST_CALLS} calls at most.` };
    try {
      return { id, said: await lane.run(LATER, running, () => use(tool, fieldsIn(input))) };
    } catch (error) {
      if (error instanceof Refused) return { id, refused: error.message };
      throw error;
    }
  };
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'script-inside.ts')], {
    // Not this app's own surroundings, which hold its keys.
    env: { TZ: tz },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    serialization: 'json',
    ipc: (heard: Heard) => {
      if ('ended' in heard) return resolve({ said: heard.ended, worked: heard.worked });
      open++;
      listen();
      call(heard).then((answer) => {
        open--;
        if (running.aborted) return;
        listen();
        child.send(answer);
      }).catch(reject);
    },
  });
  void child.exited.then(() => stop('it ended by itself.'));
  const longest = setTimeout(() => stop('it took too long.'), LONGEST_MS);
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    listen();
    child.send({ script, tools: Object.fromEntries(names.flatMap((name) => [[inScript(name), name], [name, name]])), most: MOST_SHOWN } satisfies Begin);
    return await promise;
  } finally {
    clearTimeout(longest);
    clearTimeout(silent);
    signal.removeEventListener('abort', abort);
    stopped.abort();
    child.kill('SIGKILL');
  }
}

function fieldsIn(text: string): Fields {
  const input = parsed(text);
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Fields) : {};
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // A script can put something of its own in the place of what writes this.
    throw new Refused('That isn’t input a tool can read.');
  }
}
