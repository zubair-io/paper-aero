import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { House } from './capability.ts';
import { openDoor } from './door.ts';
import { PUT_AWAY, RECORD, UNFINISHED, type OtherHarness, type Outcome, type Step } from './harness.ts';
import { ModelError, Unreadable } from './model.ts';
import { AS_BUN, inMinutes } from './workshop.ts';

const PACKAGE = join('node_modules', '@earendil-works', 'pi-coding-agent');
const COMMAND = join('dist', 'bundle', 'cli.js');
/** Nothing of its own that isn't needed, nothing from the project that could change how it works, and nothing online. */
const FLAGS = ['--provider', 'home', '--model', 'model', '--mode', 'rpc', '--no-session', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline'];
const ONLY_LOOK = new Set(['read', 'grep', 'find', 'ls']);
const GUIDE_CHARS = 3_000;
const MOST_STOPPED = 3;
const MOST_UNREAD = 4;
const MOST_CUTS = 3;
/** Requests beyond its turns: for shortening what it has in mind, and for the record. */
const MORE_REQUESTS = 20;
/** Told to stop, it has this long before it's ended. */
const STOPS_WITHIN_MS = 20_000;
const INSIDE_PORT = 9_099;

/** Shut in on Linux it has no network at all, so this carries what it sends to its own address on to the one file that leads out. */
const FORWARD = `const net = require('node:net');
net.createServer((from) => {
  const to = net.connect(process.env.DOOR);
  from.pipe(to).pipe(from);
  from.on('error', () => to.destroy());
  to.on('error', () => from.destroy());
}).listen(${INSIDE_PORT}, '127.0.0.1');
`;

/**
 * Pi (https://pi.dev) as a harness. It isn't part of Paper Aero: `place` is the folder it was installed in, or its
 * command. It works shut in to the worker's folder, and can reach one model and nothing else.
 */
export function pi(place: string): OtherHarness {
  const command = commandIn(place);
  return {
    id: 'pi',
    label: 'Pi',
    about: 'Pi can’t ask you anything during a step. What it wasn’t sure of is in its record, and your own files still only change with your yes.',
    why: command ? null : `Pi isn’t at ${place}. Install @earendil-works/pi-coding-agent there with npm, or change PI in the settings of the app.`,
    take: async (step) => {
      if (!command) throw new ModelError('Pi isn’t installed here any more.', false);
      const house = await step.given.find(({ house }) => house)?.house!(step.worker);
      if (!house) throw new ModelError('Pi can only work on projects on the computer Paper Aero runs on.', false);
      step.signal.throwIfAborted();
      return work(step, house, command);
    },
  };
}

/** Its command, also when the way to it is a link. */
function commandIn(place: string): string | null {
  const candidates = [join(place, PACKAGE, COMMAND), join(place, COMMAND), place];
  const found = candidates.find((path) => existsSync(path) && statSync(path).isFile());
  const real = found && realpathSync(found);
  return real?.endsWith(`${sep}${COMMAND}`) ? real : null;
}

interface Event {
  type?: string;
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  isError?: boolean;
  result?: { content?: { text?: string }[] };
  message?: { role?: string; content?: { type?: string; text?: string }[]; stopReason?: string; errorMessage?: string };
  success?: boolean;
  error?: string;
}

async function work(step: Step, house: House, command: string): Promise<Outcome> {
  const { worker, position, given, files, words, signal, model } = step;
  const own = realpathSync(mkdtempSync(join(tmpdir(), 'aero-')));
  const file = process.platform === 'linux' ? join(own, 'model') : null;
  const door = openDoor(model, file, step.most + MORE_REQUESTS, signal);
  let child: ReturnType<House['start']> | null = null;
  try {
    const quarter = Math.floor(model.context / 4);
    const settings = {
      compaction: { enabled: true, reserveTokens: Math.min(quarter, 16_384), keepRecentTokens: Math.min(Math.floor(model.context * 0.3), 20_000) },
      // Whoever runs the step tries again by itself, and knows when.
      retry: { enabled: false },
    };
    const provider = {
      baseUrl: `http://127.0.0.1:${door.port ?? INSIDE_PORT}/v1`,
      apiKey: door.pass,
      api: 'openai-completions',
      models: [{ id: 'model', contextWindow: model.context, maxTokens: Math.min(quarter, 16_384) }],
    };
    writeFileSync(join(own, 'models.json'), JSON.stringify({ providers: { home: provider } }), { mode: 0o600 });
    writeFileSync(join(own, 'settings.json'), JSON.stringify(settings));
    writeFileSync(join(own, 'forward.cjs'), FORWARD);
    child = house.start({
      line: [process.execPath, ...(file ? ['--preload', join(own, 'forward.cjs')] : []), command, ...FLAGS],
      own,
      reads: [command.slice(0, command.indexOf(`${sep}node_modules${sep}`)) + `${sep}node_modules`],
      port: door.port,
      env: { ...AS_BUN, HOME: own, PI_CODING_AGENT_DIR: own, ...(file ? { DOOR: file } : {}) },
    });

    const talk = follow(child, step, house);
    const guide = (await Promise.all(given.map((each) => each.now?.(worker, Math.min(GUIDE_CHARS, model.context / 2)) ?? ''))).filter(Boolean);
    signal.throwIfAborted();
    const named = files && [...files.change, ...files.make, ...files.read].length
      ? `The files this step is about. To change: ${listed(files.change)}. To make: ${listed(files.make)}. To read: ${listed(files.read)}.`
      : '';
    const title = worker.parts[position]!.title;
    const task = `Do step ${position + 1} now, "${title}", and only that step, in the folder you are in. Run what you make. When the step really works, or you have tried hard and it doesn’t, stop using tools and say so. Nobody can answer you while you work, so where something isn’t clear, take what fits the task best and say what you took.`;

    let next = [step.brief(), ...guide, named, task].filter(Boolean).join('\n\n');
    let stopped = 0;
    let unread = 0;
    let cuts = 0;
    for (let inWords = false; ; ) {
      await talk.say(next);
      if (talk.outOfTurns || door.spent) break;
      const hadNoTools = inWords;
      if (talk.worked) unread = cuts = 0;
      inWords = false;
      // It gives up at an answer that broke or was cut off, and says that it's done.
      if (door.trouble instanceof Unreadable && ++unread <= MOST_UNREAD) {
        inWords = true;
        door.putToolsAway();
        next = [PUT_AWAY, ...given.flatMap(({ inWords }) => inWords ?? [])].join('\n\n');
      } else if (door.trouble) throw door.trouble;
      else if (talk.late && ++stopped <= MOST_STOPPED) next = `This command took more than ${inMinutes(house.longestMs)}, so it was stopped: ${talk.late}\nGo on with the step without it, or in a way that ends by itself.`;
      else if (talk.cut && ++cuts <= MOST_CUTS) next = 'You ran out of room before that was finished, so nothing of it happened. Do it in smaller pieces: one short tool call at a time. For a long file, write a first part of it that is complete, and add to it after that.';
      else if (hadNoTools) {
        const saved = await saveFrom(talk.said, step);
        if (saved) {
          unread = 0;
          talk.made = true;
        }
        next = `${saved || 'Your tools are back.'}\n\nGo on with this step.`;
      } else break;
    }
    if (talk.outOfTurns || talk.late || talk.cut || door.spent) words.add(UNFINISHED);
    else {
      const before = talk.said;
      if (talk.made) door.putToolsAway();
      if (talk.made) await talk.say(`${RECORD} Say too what you took one way because nobody could answer.`);
      if (door.trouble) throw door.trouble;
      words.add(talk.said || before || UNFINISHED);
    }
    return { how: 'finished', made: talk.made };
  } catch (error) {
    signal.throwIfAborted();
    if (!door.spent) throw error;
    // Starting over would give it as many requests again.
    words.backTo(UNFINISHED);
    return { how: 'finished', made: true };
  } finally {
    child?.end();
    door.close();
    try {
      rmSync(own, { recursive: true, force: true });
    } catch (error) {
      // A command can leave a folder there that nothing may be taken out of. The step is done all the same.
      console.error(`Couldn’t clear away ${own}:`, error);
    }
  }
}

/** Files that it wrote in its answer. What came of them, or nothing when there were none. */
async function saveFrom(said: string, { given, worker, signal }: Step): Promise<string> {
  const files = given.flatMap((each) => (each.fromWords?.(said) ?? []).map((file) => ({ each, ...file })));
  const came: string[] = [];
  for (const { each, tool, input } of files) came.push(await each.use(tool, input, { worker, signal }));
  return came.join('\n');
}

const listed = (paths: string[]): string => paths.map((path) => `\`${path}\``).join(', ') || 'none';

/** Tells it things, and keeps up with what it does. */
function follow(child: ReturnType<House['start']>, { given, doing, now, most, signal }: Step, house: House) {
  const shop = given.find(({ house }) => house)!;
  const running = new Map<string, { command: string; timer: Timer }>();
  let turns = 0;
  let settle: { done: () => void; failed: (error: unknown) => void } | null = null;
  /** Why it ended, once it has. It can do so while nobody waits for it. */
  let ended: { why: unknown } | null = null;
  const halt = () => {
    child.tell({ type: 'abort' });
    const { failed } = settle!;
    setTimeout(() => failed(new ModelError('Pi didn’t stop when it was told to.', true)), STOPS_WITHIN_MS).unref();
  };
  const talk = {
    /** Its last words. */
    said: '',
    made: false,
    /** It used a tool since it was last told something. */
    worked: false,
    outOfTurns: false,
    /** The command that had to be stopped, if one did. */
    late: '',
    /** Its last answer ended for lack of room. */
    cut: false,
    async say(message: string): Promise<void> {
      if (ended) throw ended.why;
      talk.said = '';
      talk.late = '';
      talk.cut = false;
      talk.worked = false;
      const settled = new Promise<void>((done, failed) => (settle = { done, failed }));
      child.tell({ type: 'prompt', message });
      await settled;
    },
  };
  const hear = (event: Event) => {
    switch (event.type) {
      case 'response':
        if (event.success === false) settle?.failed(new ModelError(`Pi couldn’t start on this: ${event.error ?? 'it didn’t say why'}`, false));
        return;
      case 'turn_start':
        if (++turns <= most) return;
        talk.outOfTurns = true;
        halt();
        return;
      case 'tool_execution_start': {
        const { command, path } = event.args ?? {};
        talk.worked = true;
        talk.made ||= !ONLY_LOOK.has(event.toolName ?? '');
        now(`${doing}. ${shop.doing(typeof command === 'string' ? { command } : { path, ...(ONLY_LOOK.has(event.toolName ?? '') ? {} : { text: '' }) })}`);
        if (typeof command !== 'string') return;
        const timer = setTimeout(() => {
          talk.late = command.slice(0, 300);
          halt();
        }, house.longestMs);
        running.set(event.toolCallId!, { command, timer });
        return;
      }
      case 'tool_execution_end': {
        now(doing);
        const ran = running.get(event.toolCallId!);
        if (!ran) return;
        clearTimeout(ran.timer);
        running.delete(event.toolCallId!);
        const code = /exited with code (\d+)/.exec(event.result?.content?.map(({ text }) => text ?? '').join('') ?? '')?.[1];
        house.ran(ran.command, !event.isError ? 'worked' : talk.late ? 'was stopped because it took too long' : code ? `failed with ${code}` : 'failed');
        return;
      }
      case 'message_end': {
        const { role, content = [], stopReason, errorMessage } = event.message ?? {};
        if (role !== 'assistant') return;
        talk.said = content.flatMap(({ type, text }) => (type === 'text' && text ? [text] : [])).join('\n\n').trim();
        talk.cut = stopReason === 'length';
        if (stopReason === 'error') console.error(`Pi: ${errorMessage}`);
        return;
      }
      case 'agent_settled':
        settle?.done();
    }
  };
  void child.listen((line) => {
    try {
      hear(JSON.parse(line) as Event);
    } catch {
      // Not one of its messages.
    }
  }).catch(String).then((last) => {
    running.forEach(({ timer }) => clearTimeout(timer));
    ended = { why: signal.aborted ? signal.reason : new ModelError(`Pi stopped by itself.${last ? ` The last it said: ${last}` : ''}`, true) };
    settle?.failed(ended.why);
  });
  signal.addEventListener('abort', child.end, { once: true });
  return talk;
}
