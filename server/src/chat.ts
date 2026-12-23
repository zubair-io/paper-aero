import { buildTurns, TOOLS, useTool } from './context.ts';
import type { FileStore } from './files.ts';
import { readHeader } from './header.ts';
import { ModelError, type Model, type Turn } from './model.ts';
import type { Draft, Message, Run, Store } from './store.ts';

export type Update =
  | { type: 'message'; message: Message }
  | { type: 'words'; id: string; from: number; text: string }
  | { type: 'draft'; draft: Draft; device: string };

interface Working {
  run: Run;
  abort: AbortController;
  answer: string | null;
  text: string;
  saved: number;
}

const SAVE_EVERY_MS = 250;
const TOOL_ROUNDS = 6;
const RETRY_AFTER_MS = [1_000, 4_000];

/** Answers messages. Each one is answered on its own, so a new message never waits for the last. */
export class Chat {
  private readonly working = new Map<string, Working>();
  private readonly listeners = new Set<(update: Update) => void>();

  constructor(
    readonly store: Store,
    private readonly files: FileStore,
    private readonly model: Model | null,
    private readonly retryAfter: number[] = RETRY_AFTER_MS,
  ) {}

  /** Picks up whatever was being answered when the server last stopped. */
  resume(): void {
    for (const run of this.store.workingRuns()) {
      if (run.answer) this.store.writeAnswer(run.answer, '');
      this.start(run);
    }
  }

  listen(listener: (update: Update) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  announce(update: Update): void {
    for (const listener of this.listeners) listener(update);
  }

  say(input: { id: string; text: string; files: string[]; tz: string }): Message {
    const { message, run } = this.store.say(input);
    if (run) {
      this.announce({ type: 'message', message });
      this.start(run);
    }
    return message;
  }

  stop(question: string): void {
    for (const { run } of [...this.working.values()].filter(({ run }) => run.question === question)) {
      this.end(run, 'stopped');
    }
  }

  again(question: string, tz: string): boolean {
    const reopened = this.store.reopen(question, tz);
    if (!reopened) return false;
    reopened.changed.forEach((message) => this.announce({ type: 'message', message }));
    this.start(reopened.run);
    return true;
  }

  /** Saved text can be a moment behind what has already been sent out, so readers get the live words. */
  live(messages: Message[]): Message[] {
    const writing = new Map([...this.working.values()].flatMap((w) => (w.answer ? [[w.answer, w.text] as const] : [])));
    return messages.map((message) => ({ ...message, text: writing.get(message.id) ?? message.text }));
  }

  async idle(): Promise<void> {
    while (this.working.size) await Bun.sleep(5);
  }

  private start(run: Run): void {
    const working: Working = { run, abort: new AbortController(), answer: run.answer, text: '', saved: 0 };
    this.working.set(run.id, working);
    if (run.answer) this.announce({ type: 'message', message: this.store.message(run.answer)! });
    this.answer(working).catch((error: unknown) => {
      if (!this.working.has(run.id)) return;
      if (!(error instanceof ModelError)) console.error('Answer failed:', error);
      this.end(run, 'failed', {
        error: error instanceof ModelError ? error.message : 'Something went wrong on the server.',
      });
    });
  }

  private async answer(working: Working): Promise<void> {
    const { model } = this;
    if (!model) throw new ModelError('No model is connected yet.', false);
    const { run, abort } = working;
    const question = this.store.message(run.question)!;
    const open = this.openBefore(question);
    const turns = buildTurns(this.store, this.files, question, run.tz, new Date());
    const used = { model: model.name, tokensIn: 0, tokensOut: 0 };

    for (let round = 0; ; round++) {
      let raw = '';
      const before = working.text;
      const show = (complete: boolean) => {
        const header = readHeader(raw, complete);
        if (!header || !header.body) return;
        if (!working.answer) {
          this.absorb(header.alsoAnswers.flatMap((n) => open[n - 1] ?? []));
          const message = this.store.beginAnswer(run, header.subject);
          working.answer = message.id;
          this.announce({ type: 'message', message });
        }
        this.write(working, before && `${before}\n\n`, header.body);
      };
      const reply = await this.withRetries(abort.signal, () => raw.length > 0, () =>
        model.reply(turns, round < TOOL_ROUNDS ? TOOLS : [], abort.signal, (text) => {
          if (abort.signal.aborted) return;
          raw += text;
          show(false);
        }),
      );
      if (!this.working.has(run.id)) return;
      show(true);
      used.tokensIn += reply.tokensIn;
      used.tokensOut += reply.tokensOut;
      if (!reply.toolCalls.length) break;
      turns.push(
        { role: 'assistant', content: raw, tool_calls: reply.toolCalls },
        ...reply.toolCalls.map(
          (call): Turn => ({ role: 'tool', tool_call_id: call.id, content: useTool(this.store, call, question) }),
        ),
      );
    }
    if (!working.text.trim()) throw new ModelError('The model had nothing to say.', true);
    this.end(run, 'done', used);
  }

  /** Retries only while nothing has been said, so words on screen are never taken back. */
  private async withRetries<T>(signal: AbortSignal, spoken: () => boolean, attempt: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries++) {
      try {
        return await attempt();
      } catch (error) {
        const wait = this.retryAfter[tries];
        const worthwhile = error instanceof ModelError && error.temporary && !spoken() && !signal.aborted;
        if (!worthwhile || wait === undefined) throw error;
        await Bun.sleep(wait);
        if (signal.aborted) throw error;
      }
    }
  }

  private openBefore(question: Message): string[] {
    return this.store
      .before(question.ord, 80)
      .filter(({ author, state }) => author === 'me' && state === 'answering')
      .map(({ id }) => id);
  }

  private absorb(questions: string[]): void {
    for (const { run } of [...this.working.values()].filter(({ run }) => questions.includes(run.question))) {
      this.end(run, 'replaced');
    }
  }

  private write(working: Working, before: string, body: string): void {
    const text = before + body;
    const from = working.text.length;
    if (!text.startsWith(working.text) || text.length === from) return;
    working.text = text;
    this.announce({ type: 'words', id: working.answer!, from, text: text.slice(from) });
    if (Date.now() - working.saved > SAVE_EVERY_MS) {
      this.store.writeAnswer(working.answer!, text);
      working.saved = Date.now();
    }
  }

  private end(
    run: Run,
    state: 'done' | 'stopped' | 'failed' | 'replaced',
    detail: { error?: string; model?: string; tokensIn?: number; tokensOut?: number } = {},
  ): void {
    const working = this.working.get(run.id);
    if (!working) return;
    this.working.delete(run.id);
    working.abort.abort();
    const changed = this.store.endRun(run, { state, ...(working.answer ? { text: working.text } : {}), ...detail });
    changed.forEach((message) => this.announce({ type: 'message', message }));
  }
}
