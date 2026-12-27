import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const UP_MS = 60_000;
const LOOK_MS = 200;
const GONE_MS = 5_000;

/**
 * Starts it and ends it when its input closes, which happens too when this app is killed. Nobody would be left to stop it
 * otherwise, and it holds as much memory as its model.
 */
const HELD = 'exec 3<&0; "$0" serve </dev/null 3<&- & own=$!; { read -r _; kill "$own"; } <&3 2>/dev/null & exec 3<&-; wait "$own"';

export interface EngineOptions {
  /** Ollama's program. */
  program: string;
  /** Where it keeps its models and its settings. Nothing of an Ollama the person has themselves is touched. */
  folder: string;
  /** How many tokens a conversation may have. */
  context: number;
}

/** An Ollama of our own, on this computer only. It starts when it's first needed, and again after it stopped. */
export class Engine {
  readonly url: string;
  private starting: Promise<void> | null = null;
  private child: Bun.Subprocess<'pipe', 'ignore', 'inherit'> | null = null;
  private closed = false;

  constructor(private readonly options: EngineOptions) {
    this.url = `http://127.0.0.1:${freePort()}`;
  }

  get models(): string {
    return join(this.options.folder, 'models');
  }

  up(): Promise<void> {
    return (this.starting ??= this.start().catch((error: unknown) => {
      this.starting = null;
      throw error;
    }));
  }

  /** Gets a model, or goes on where it was. `tell` hears how much of it is here. */
  async pull(model: string, signal: AbortSignal, tell: (done: number, isChecking: boolean) => void): Promise<void> {
    await this.up();
    signal.throwIfAborted();
    const response = await fetch(`${this.url}/api/pull`, { method: 'POST', body: JSON.stringify({ model }), signal });
    if (!response.ok || !response.body) throw new Error(`It answered ${response.status}.`);
    const parts = new Map<string, number>();
    let succeeded = false;
    for await (const line of linesOf(response.body)) {
      const said = JSON.parse(line) as { status?: string; digest?: string; completed?: number; error?: string };
      if (said.error) throw new Error(said.error);
      if (said.digest) parts.set(said.digest, said.completed ?? 0);
      succeeded = said.status === 'success';
      tell([...parts.values()].reduce((sum, part) => sum + part, 0), /^(verifying|writing)/.test(said.status ?? ''));
    }
    if (!succeeded) throw new Error('It stopped halfway.');
  }

  async close(): Promise<void> {
    this.closed = true;
    const { child } = this;
    if (!child) return;
    void child.stdin.end();
    await Promise.race([child.exited, Bun.sleep(GONE_MS)]);
  }

  private async start(): Promise<void> {
    if (this.closed) throw new Error('Paper Aero is closing.');
    const { program, folder, context } = this.options;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const theirs = Object.entries(process.env).filter(([name]) => !name.startsWith('OLLAMA_'));
    const child = Bun.spawn(['/bin/sh', '-c', HELD, program], {
      cwd: folder,
      env: {
        ...Object.fromEntries(theirs),
        HOME: folder,
        OLLAMA_HOST: new URL(this.url).host,
        OLLAMA_MODELS: this.models,
        OLLAMA_CONTEXT_LENGTH: String(context),
        OLLAMA_NUM_PARALLEL: '1',
        // Without this, starting it again throws away what is downloaded of a model so far.
        OLLAMA_NOPRUNE: '1',
        OLLAMA_NO_CLOUD: '1',
      },
      stdin: 'pipe',
      stdout: 'ignore',
      stderr: 'inherit',
    });
    this.child = child;
    let hasEnded = false;
    void child.exited.then(() => {
      hasEnded = true;
      void child.stdin.end();
      if (this.child === child) [this.child, this.starting] = [null, null];
    });
    for (const until = Date.now() + UP_MS; Date.now() < until; await Bun.sleep(LOOK_MS)) {
      if (hasEnded) throw new Error('The program that runs models didn’t start.');
      const isUp = await fetch(`${this.url}/api/version`, { signal: AbortSignal.timeout(1_000) }).then(({ ok }) => ok, () => false);
      if (isUp) return;
    }
    void child.stdin.end();
    throw new Error('The program that runs models took too long to start.');
  }
}

function freePort(): number {
  const taken = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = taken;
  taken.stop(true);
  return port;
}

/** The lines of a stream as they come in, without empty ones. */
export async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop()!;
    yield* lines.filter((line) => line.trim());
  }
  if (rest.trim()) yield rest;
}
