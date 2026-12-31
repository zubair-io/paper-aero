import { homedir } from 'node:os';

/** A plug-in that runs on this computer, listed by whoever looks after it. Never by the page: running a program is allowed to do anything its owner can. */
export interface ProgramOptions {
  name: string;
  about?: string;
  command: string;
  args?: string[];
  /** What it is told besides the plain surroundings, such as its key. */
  env?: Record<string, string>;
}

/** All it takes to start one, made anew each time. */
export interface Launch {
  line: string[];
  cwd: string;
  env: Record<string, string>;
  /** Called once it's gone. */
  ended?(): void;
}

/** The program is gone or never came up. */
export class Stopped extends Error {
  constructor(
    message: string,
    readonly mayHaveHappened: boolean,
  ) {
    super(message);
  }
}

const MOST_LINE = 4_000_000;
const CLOSING_MS = 2_000;
/** The surroundings any program needs. Never the rest, because this app's own hold its keys. */
const PLAIN = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', 'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'TEMP', 'TMP'];

interface Running {
  child: Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
  session: string;
  /** Nothing yet, so what it printed is likely why it didn't come up. */
  isUp: boolean;
  waiting: Map<number, { answer: (line: string) => void; fail: (why: Error) => void }>;
}

/** Talks to a program over its input and output, one message a line. It starts when it's first needed, and again after it stops. */
export class Program {
  private running: Running | null = null;
  private starts = 0;

  constructor(private readonly options: ProgramOptions | (() => Launch)) {}

  /** Which run of it this is. A new one has forgotten what the last was told. */
  get session(): string {
    return this.now().session;
  }

  tell(message: object): void {
    const { child } = this.now();
    child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.flush();
  }

  /** The line it answers with. */
  async ask(id: number, message: object, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const { waiting } = this.now();
    const { promise, resolve: answer, reject: fail } = Promise.withResolvers<string>();
    const stop = () => {
      if (waiting === this.running?.waiting) this.tell({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'It isn’t needed any more.' } });
      fail(signal.reason as Error);
    };
    waiting.set(id, { answer, fail });
    signal.addEventListener('abort', stop, { once: true });
    try {
      this.tell(message);
      return await promise;
    } finally {
      waiting.delete(id);
      signal.removeEventListener('abort', stop);
    }
  }

  /** Closing its input asks it to stop. One that doesn't is made to, with everything it started. */
  close(): void {
    const { child } = this.running ?? {};
    this.running = null;
    if (!child) return;
    void Promise.resolve(child.stdin.end()).catch(() => {});
    const timer = setTimeout(() => endAll(child.pid), CLOSING_MS);
    void child.exited.then(() => (clearTimeout(timer), endAll(child.pid)));
  }

  private now(): Running {
    return (this.running ??= this.start());
  }

  private start(): Running {
    const { line, cwd, env, ended } = typeof this.options === 'function' ? this.options() : launchOf(this.options);
    const child = (() => {
      try {
        return Bun.spawn(line, { cwd, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', detached: true });
      } catch {
        ended?.();
        throw new Stopped('It can’t be started. Is its command right, and is it on this computer?', false);
      }
    })();
    const running: Running = { child, session: `run ${++this.starts}`, isUp: false, waiting: new Map() };
    const complaint = lastLines(child.stderr);
    void this.listen(running).finally(async () => {
      if (this.running === running) this.running = null;
      endAll(child.pid);
      ended?.();
      const said = running.isUp ? '' : await complaint;
      const why = new Stopped(`It stopped before it answered.${said && ` The last it printed: ${said}`}`, true);
      [...running.waiting.values()].forEach(({ fail }) => fail(why));
    });
    return running;
  }

  private async listen(running: Running): Promise<void> {
    const { child } = running;
    const decoder = new TextDecoder();
    let text = '';
    for await (const bytes of child.stdout) {
      text += decoder.decode(bytes, { stream: true });
      const lines = text.split('\n');
      text = lines.pop()!;
      if (text.length > MOST_LINE) return;
      lines.forEach((line) => this.hear(line, running));
    }
  }

  private hear(line: string, running: Running): void {
    const { child, waiting } = running;
    const { id, method } = messageIn(line);
    if (method !== undefined && id !== undefined) {
      // Older ones may ask something back. All that is offered is that this end is still there.
      const said = method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'That isn’t offered here.' } };
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...said })}\n`);
      child.stdin.flush();
      return;
    }
    // An error about a request it couldn't read has no number on it, so it can only be told whose it is when one waits.
    const whose = id === null && waiting.size === 1 ? [...waiting.keys()][0] : id;
    if (typeof whose !== 'number') return;
    running.isUp = true;
    waiting.get(whose)?.answer(line);
  }
}

function launchOf({ command, args = [], env = {} }: ProgramOptions): Launch {
  return { line: [command, ...args], cwd: homedir(), env: { ...plainEnv(), ...env } };
}

export function plainEnv(): Record<string, string> {
  return Object.fromEntries(PLAIN.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
}

/** Reads all of it, so it never has to wait, and keeps the end. */
export async function lastLines(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const bytes of stream) text = (text + decoder.decode(bytes, { stream: true })).slice(-2_000);
  return text.trim().split('\n').slice(-3).join(' ').slice(-300);
}

function messageIn(line: string): { id?: unknown; method?: unknown } {
  try {
    const message: unknown = JSON.parse(line);
    return message && typeof message === 'object' ? message : {};
  } catch {
    // Some print a greeting before they begin.
    return {};
  }
}

/** With everything it started. */
export function endAll(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // It had already ended.
  }
}
