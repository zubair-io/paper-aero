import type { Capability } from './capability.ts';
import { nameOfThing } from './card.ts';
import { buildTurns, looksBack, NO_SENSE, quickOf, sizeOf, toolsFor, turnsAhead, useTool, type Situation } from './context.ts';
import type { Choice, Desk } from './desk.ts';
import type { FileStore } from './files.ts';
import type { Finder } from './finder.ts';
import { agreesTo, asksForMore, findFollowUp, findQuestion, findUnsaid, mayNeedMore, namedProjects, nameOf, passesOver, standsAlone, wantsReply } from './follow.ts';
import { asList, asQuestion, asText, readArguments } from './form.ts';
import { readHeader } from './header.ts';
import { LATER, NOW, SteppedAside } from './lane.ts';
import { describeLater, ringing, type Later, type Laters } from './later.ts';
import { saveMind } from './mind.ts';
import { ModelError, type Reply, Unreadable, type ToolCall, type Turn } from './model.ts';
import { describeNote, type Notes } from './notes.ts';
import { asksToSee, NONE_SHOWN, SHOW_PHOTOS, type Found, type Pictures } from './pictures.ts';
import type { Role } from './roles.ts';
import { MAIN, type Draft, type Message, type Run, type Store } from './store.ts';
import { describeTime } from './time.ts';
import { UnansweredQuestions, type Unanswered } from './unanswered.ts';
import { cleaned, fenced } from './web.ts';
import { type Approval, isOneQuestion, plainAnswer, readingFor, SHUT_IN, taskOf, wholePiece, type Worker, type Workers, type WorkerUpdate } from './workers.ts';

export type Update =
  /** `news` is set when it came by itself and isn't an answer, so an app can let them know. */
  | { type: 'message'; message: Message; news?: true }
  | { type: 'words'; id: string; from: number; text: string }
  | { type: 'draft'; draft: Draft; device: string }
  | { type: 'notes' }
  | { type: 'connected' }
  | { type: 'laters' }
  | { type: 'unanswered'; questions: Unanswered[] }
  | { type: 'mind' }
  | WorkerUpdate;

interface Working {
  run: Run;
  abort: AbortController;
  answer: string | null;
  text: string;
  saved: number;
}

const RAN_OUT = '…\n\n(The model ran out of room here. Say “go on” for the rest.)';
const SAVE_EVERY_MS = 250;
/** Other work can make a model let go of what it has read. While they look, it's read again this often, which takes a moment when nothing was lost. */
const READ_AGAIN_MS = 40_000;
const TOOL_ROUNDS = 6;
/** An answer without a model is only worth waiting for when it comes at once. */
const AT_ONCE_MS = 1_000;
const LOOK_MS = 10_000;
/** What one answer looks up itself. More than this is work for a worker, and wouldn't leave room for the conversation. */
const MOST_LOOKS = 6;
const LOOK_CHARS = 8_000;
const LOOKING_IT_UP = 'Let me look that up.';
const PROJECT = 'project:';
const isProject = ({ handsOn, isPrivate }: Capability): boolean => handsOn === true && isPrivate === true;
/** It may ask before starting work, but never keeps someone waiting with one question after another. */
const MOST_QUESTIONS = 2;
const ASKED_ALREADY =
  'You asked them that already, so don’t ask it again. If their newest message answers it, or says to go on without, hand that work off now with ask_first empty. If their newest message is about something else, that question still stands: leave that work waiting, and do what the newest message asks, with its own question if it needs one.';
/** The question before words of the model go outside, once it has seen something private. What is between the marks is what goes. */
const sendsOut = (task: string, where: string): string => `“${task}” may have something from your own things in it. May I send it to ${where}?`;
const SENT_OUT = /^“([^”]*)” may have something from your own things in it\. May I send it to ([^]+)\?$/;
const MOST_SENT = 600;
/** Asks to have something looked up, and says only "that" for what. */
const ONLY_POINTS = /^\W*((can|could|would|will) you |please )*(look|search|check|find|google)( (that|this|it|for|up|out|one|again|online|on|the|web|internet|please))+\W*$/i;
const WHAT_TO_LOOK_UP = 'What would you like me to look up on the web? Only what you write next goes there, nothing from your own things.';
const difficultyOf = (input: Record<string, unknown>): number => Math.min(5, Math.max(1, Math.round(Number(input['difficulty'])) || 3));
/** It says it can't tell. What someone looked at for them may still hold it. */
const CANT_SAY = /\b(i (don['’]t|do not) (know|have|see|recall)|i (can['’]t|cannot|couldn['’]t) (see|find|tell)|(not|never|isn['’]t|wasn['’]t) (been )?(mentioned|included|given|stated)|no .{1,60} (was|were|is) (mentioned|included|given|stated))\b/i;
const lookAgain = (places: Capability[]): string =>
  `You said you can't tell. A worker's report leaves things out, so what they want may still be where a worker can look: ${places.map(({ name, summary }) => `${name} (${summary})`).join('; ')}. If it could be there, call hand_off now with that in needs and say in one sentence that you're having it looked up. If it couldn't, answer again.`;
const SET_EARLIER = 'They set this up earlier, for this moment. Do it once, now. Setting the time and any repeating is already done.';
const ASKS_WHAT_IS_SET = /^\W*(what|which|when|how|do|does|did|is|are)\b[^?]*\?\W*$/i;
const SAYS_IT_IS_SET =
  /\b(set|sets|setting|start\w*|schedul\w*|cancel\w*|remov\w*|clear\w*|mov(e|ed|ing)|chang\w*|turn\w* off)\b[^.?!\n]{0,80}\b(timer|reminder|alarm)s?\b|\b(timer|reminder|alarm)s?\b[^.?!\n]{0,80}\b(set|started|scheduled|cancell?ed|gone|removed|cleared|moved|changed)\b|\bI(['’]ll| will) remind you\b/i;
const NOT_SET = 'You called neither set_later nor cancel_later, so nothing was set, changed or cancelled. If they want that, call it now. If they don’t, answer again without saying that it is.';
const WANTS_DONE = /\b(add|book|cancel|close|create|delete|dim|lock|move|open|pause|play|post|put|remove|rename|reply|save|schedule|send|switch|turn|unlock|write (it|this|that) (down|up|to|in))\b/i;
/** "Turning on the kitchen light", "I've added it", "Done". What it wrote in its answer it can say it wrote. */
const SAYS_IT_DID =
  /^\W*(done|all set)\b|^\W*(got it|noted|will do|ok(ay)?|sure)\b[^?.!]{0,20}\W*$|\b(I['’]?ve|I have|I['’]?m|I am|I['’]?ll|I will|just|now) (now |just |going to |already )?(add|book|cancel|clos|creat|delet|dimm?|lock|mov|open|paus|play|post|put|remov|renam|repl|sav|schedul|send|sent|switch|turn|unlock)\w*|(^|[.!?\n]\s*)(adding|booking|cancell?ing|closing|creating|deleting|dimming|locking|moving|opening|posting|putting|removing|renaming|saving|scheduling|sending|switching|turning|unlocking)\b/i;
const GETTING_READY = 'I’m getting that ready. You’ll see exactly what would happen, and nothing happens before you say yes.';
/** The same in the model's words. */
const SAYS_IT_WAITS = /\bnothing (happens|will happen|has happened|changes|is changed)\b|\b(see|show you) exactly what\b|\b(before|until|once|when) you (say yes|confirm|approve)\b/i;
const FINDING_IT = 'I’m finding that message first, and then I’ll write the reply.';
const notRead = (places: Capability[]): string =>
  `They want a reply to a message, and you wrote one without reading it. If that very message isn't in this conversation, call hand_off now, with a task to find it and to write the reply, and what it takes in needs: ${places.map(({ name, summary }) => `${name} (${summary})`).join('; ')}. If it is in this conversation, answer again. If nothing there can find it, say in your first sentence that you haven't read it.`;
const DOING_IT = 'Doing that now.';
const LEAVING_IT = 'All right, I’m leaving that.';
const isOneSentence = (text: string) => text.trim().split(/[.!?]\s+|\n+/).length === 1;
const NOT_DONE =
  'You called no tool, so nothing outside this conversation was done, and nothing is being done. If they want that and a worker can do it, call hand_off now. If no worker can do that very thing, answer again and say so in the first sentence. If you only meant what you wrote here, answer again and make that clear.';
const RETRY_AFTER_MS = [1_000, 4_000];
const NOTHING_SAID = 'The model had nothing to say.';
/** A short message that only tells it to do something. Once that is said and done, more words only repeat it. */
const isOneAsk = (text: string) => !text.includes('?') && text.length < 160 && text.trim().split(/[.!]\s+|\n+/).length <= 2;
/** What a model sends after using a tool when it has already said everything. Never shown. */
const NOTHING_TO_ADD = '(nothing to add)';

/** It can hold a worker to less than is set, when they ask for that. Only the person can give one more. */
const ASKED_FOR: Record<string, Role> = { ask_first: 'ask', only_look: 'look' };

/** What "it" is, for a worker that sees nothing of the conversation. */
const inFrontOf = ({ inFront }: Message): string => (inFront ? `\n\nWhat they had open when they said this: ${nameOfThing(inFront)}.` : '');

/** An answer that still has to be checked for things it promised. Kept, so a restart can't lose one. */
const TO_FOLLOW = 'to follow ';

/** Answers messages. Each one is answered on its own, so a new message never waits for the last. */
export class Chat {
  private readonly working = new Map<string, Working>();
  private readonly following = new Set<AbortController>();
  private ahead = new AbortController();
  private readonly closing = new AbortController();
  /** The model is reading ahead right now. */
  private reading: Promise<void> | null = null;
  /** When it last read ahead. Never over while it still does. */
  private readAheadAt = -Infinity;
  readonly unanswered: UnansweredQuestions;

  constructor(
    readonly store: Store,
    private readonly files: FileStore,
    private readonly desk: Desk,
    private readonly notes: Notes,
    private readonly finder: Finder,
    private readonly workers: Workers,
    private readonly laters: Laters,
    private readonly pictures: Pictures,
    private readonly able: () => Capability[],
    private readonly announce: (update: Update) => void,
    private readonly retryAfter: number[] = RETRY_AFTER_MS,
    /** What they could still switch on, for the model to know. */
    private readonly notYet: () => string = () => '',
    /** Why there is no project to work on, for the person to read. */
    private readonly whyNoProject: () => string = () => '',
  ) {
    this.unanswered = new UnansweredQuestions(store, () => announce({ type: 'unanswered', questions: this.unanswered.all() }));
  }

  private get capabilities(): Capability[] {
    return this.able();
  }

  /** Picks up whatever was being answered when the server last stopped. */
  resume(): void {
    for (const run of this.store.workingRuns()) {
      if (run.answer) this.store.writeAnswer(run.answer, '');
      this.start(run);
    }
    for (const { name, value } of this.store.settingsNamed(TO_FOLLOW)) {
      const question = this.store.message(name.slice(TO_FOLLOW.length));
      const answer = question && this.store.answerTo(question.id);
      if (answer) void this.followUp(question, answer.text, value);
      else this.store.saveSetting(name, null);
    }
  }

  /** `mayPlugIn` is whether a yes in it can add a plug-in, which not every device may. */
  say(input: Parameters<Store['say']>[0], mayPlugIn = true): Message {
    const { message, run } = this.store.say(input);
    if (run) {
      if (input.answers) this.unanswered.settle(input.answers, 'answered');
      if (message.place === MAIN) this.notes.mentioned(message.text);
      this.announce({ type: 'message', message });
      // A word can be misheard, so a yes that was spoken doesn't allow anything.
      const yes = input.spoken ? null : this.answersApproval(message, mayPlugIn);
      const answered = yes === null ? this.start(run) : this.saysPlainly(run, yes ? DOING_IT : LEAVING_IT);
      this.notes.read(message.id, answered);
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
    while (this.busy) await Bun.sleep(5);
  }

  get busy(): boolean {
    return this.working.size + this.following.size > 0;
  }

  /** Lets go of everything without marking it, so the next start picks it up. */
  close(): void {
    this.closing.abort();
    const working = [...this.working.values()];
    this.working.clear();
    working.forEach(({ abort }) => abort.abort());
    this.following.forEach((abort) => abort.abort());
    this.ahead.abort();
  }

  /** What a yes or no comes to is already settled, and a model that puts it in its own words only comes after the result. */
  private saysPlainly(run: Run, text: string): void {
    const message = this.store.beginAnswer(run, null, null);
    this.announce({ type: 'message', message });
    this.store.endRun(run, { state: 'done', text }).forEach((changed) => this.announce({ type: 'message', message: changed }));
  }

  /** The conversation is in front of them, so a question may come. */
  looked(): void {
    if (!this.busy && Date.now() - this.readAheadAt >= READ_AGAIN_MS) void this.readAhead();
  }

  /**
   * Has a model that is kept ready read the conversation again while nobody waits for it. The end of what it was sent
   * last changes with every message, and some models then start over, which takes longer than the answer itself.
   */
  private async readAhead(): Promise<void> {
    this.ahead.abort();
    if (this.closing.signal.aborted) return;
    const { signal } = (this.ahead = new AbortController());
    this.readAheadAt = Infinity;
    try {
      await this.reading;
      await this.notes.idle();
      if (signal.aborted || this.busy) return;
      const choice = this.desk.forChat();
      if (!this.desk.staysReady(choice)) return;
      await this.readFor(choice, signal);
    } catch (error) {
      // The next answer takes longer, and nothing else is lost.
      if (!signal.aborted && !this.closing.signal.aborted && !(error instanceof ModelError)) console.error('Reading ahead failed:', error);
    } finally {
      if (this.ahead.signal === signal) this.readAheadAt = Date.now();
    }
  }

  /** `waiting` ends it only while it has no place yet. Once the model reads, it reads to the end: what is broken off is lost. */
  private async readFor(choice: Choice, waiting: AbortSignal): Promise<void> {
    const cancel = new AbortController();
    const stop = () => cancel.abort();
    const over = Promise.withResolvers<void>();
    waiting.addEventListener('abort', stop, { once: true });
    try {
      waiting.throwIfAborted();
      await this.desk.ask(choice, {
        purpose: 'reading ahead',
        priority: LATER,
        signal: AbortSignal.any([cancel.signal, this.closing.signal]),
        effort: 'low',
        most: 1,
        ...turnsAhead({ store: this.store, workers: this.workers.lately(), capabilities: this.workers.onOffer(), notYet: this.notYet(), context: choice.model.context }),
        onStart: () => {
          waiting.removeEventListener('abort', stop);
          this.reading = over.promise;
        },
      });
    } catch (error) {
      if (!(error instanceof SteppedAside)) throw error;
      over.resolve();
      return this.readFor(choice, waiting);
    } finally {
      waiting.removeEventListener('abort', stop);
      over.resolve();
      if (this.reading === over.promise) this.reading = null;
    }
  }

  private start(run: Run): Promise<void> {
    this.ahead.abort();
    const working: Working = { run, abort: new AbortController(), answer: run.answer, text: '', saved: 0 };
    this.working.set(run.id, working);
    if (run.answer) this.announce({ type: 'message', message: this.store.message(run.answer)! });
    return this.answer(working).catch((error: unknown) => {
      if (!this.working.has(run.id)) return;
      if (!(error instanceof ModelError)) console.error('Answer failed:', error);
      this.end(run, 'failed', {
        error: error instanceof ModelError ? error.message : 'Something went wrong on the server.',
      });
    }).finally(() => void this.readAhead());
  }

  private async answer(working: Working): Promise<void> {
    const { run, abort } = working;
    const question = this.store.message(run.question)!;
    const worker = question.place === MAIN ? null : this.workers.get(question.place);
    const ready = await this.atOnce(question, abort.signal);
    if (!this.working.has(run.id)) return;
    if (ready) {
      working.answer ??= this.store.beginAnswer(run, ready.subject, null).id;
      if (ready.images) {
        this.pictures.clear(question.id, 0);
        this.pictures.found(question.id, ready.images.source, ready.images.items);
        this.pictures.pick(question.id, 0, { ids: ready.images.items.map(({ id }) => id) });
        this.store.showPictures(working.answer, this.pictures.shown(question.id));
      }
      this.announce({ type: 'message', message: this.store.message(working.answer)! });
      this.write(working, '', ready.text);
      return this.end(run, 'done');
    }
    if (!worker) await this.reading;
    if (!this.working.has(run.id)) return;
    const plain = worker?.approval ? answerTo(question.text, worker.approval) : null;
    if (worker?.state === 'needs_you' && plain === null) this.workers.tell(worker.id, question);
    const asked = await this.finder.understand(question.text);
    if (!this.working.has(run.id)) return;
    const open = this.openBefore(question);
    const choice = this.desk.forChat();
    const situation: Situation = {
      store: this.store,
      finder: this.finder,
      asked,
      files: this.files,
      question,
      tz: run.tz,
      now: new Date(),
      notes: this.notes.inMind(question.text),
      workers: this.workers.lately(),
      unanswered: this.unanswered.all(),
      worker: worker && this.workers.withLive(this.workers.get(worker.id)!),
      laters: this.laters.all(),
      capabilities: this.workers.onOffer(),
      notYet: this.notYet(),
      context: choice.model.context,
    };
    const { turns, mind } = buildTurns(situation);
    const tools = toolsFor(situation);
    const known = [...new Set([...this.store.before(question.ord, 80, question.place).flatMap(({ subject }) => subject ?? []), ...situation.notes.map(({ about }) => about)])];
    const used = { model: choice.model.name, tokensIn: 0, tokensOut: 0 };
    let fallback = '';
    let acted = false;
    let about: string | undefined;
    let settled = false;
    let lookingUp = '';
    let asks = '';
    let holdsBack = '';
    let repeated = false;
    const words = this.theirWords(question);
    const told = new Set<string>();
    let preparing = false;
    let drafting = false;
    let looks = 0;
    this.pictures.clear(question.id, 0);

    for (let round = 0; ; round++) {
      let raw = '';
      let seen = false;
      const before = working.text;
      const says = () => Boolean(readHeader(raw, true, known)?.body.trim());
      const show = (complete: boolean) => {
        const header = readHeader(raw, complete, known);
        if (!header || !header.body) return;
        about ??= header.subject ?? undefined;
        if (before && settled) return;
        if (before && NOTHING_TO_ADD.startsWith(header.body.trim().toLowerCase())) return;
        if (!working.answer) {
          this.absorb(header.alsoAnswers.flatMap((n) => open[n - 1] ?? []));
          const message = this.store.beginAnswer(run, header.subject, choice.model.name);
          working.answer = message.id;
          this.announce({ type: 'message', message });
        }
        this.write(working, before && `${before}\n\n`, header.body);
        seen ||= Boolean(header.body.trim());
      };
      const reply = await this.withRetries(abort.signal, () => seen, () => {
        raw = '';
        return this.desk.ask(choice, {
          purpose: 'chat',
          priority: NOW,
          signal: abort.signal,
          effort: 'low',
          turns,
          tools: round < TOOL_ROUNDS ? tools : [],
          onText: (text) => {
            if (abort.signal.aborted) return;
            raw += text;
            show(false);
          },
        }).then((reply) => {
          if (reply.cut && !raw.trim()) throw new Unreadable();
          if (!reply.cut && !reply.toolCalls.length && !says() && !before.trim() && !fallback) throw new ModelError(NOTHING_SAID, true);
          return reply;
        }).catch((error: unknown): Reply => {
          // What it said stands, and following up does what it promised.
          if (error instanceof Unreadable && (says() || (before.trim() && raw.trim()))) return { toolCalls: [], tokensIn: 0, tokensOut: 0 };
          throw error;
        });
      });
      if (!this.working.has(run.id)) return;
      if (reply.cut) raw += RAN_OUT;
      show(true);
      used.tokensIn += reply.tokensIn;
      used.tokensOut += reply.tokensOut;
      if (!reply.toolCalls.length) {
        const places = situation.capabilities.filter(({ isPrivate, handsOn }) => isPrivate && !handsOn);
        const unseen = !repeated && !acted && !looks && !asks && !worker && round < TOOL_ROUNDS && places.length > 0 && CANT_SAY.test(working.text);
        const again = !repeated && !acted && !asks && !worker && round < TOOL_ROUNDS && !question.text.includes('?') && this.wasAsked(question, lastQuestion(working.text));
        const unset = !repeated && !acted && !asks && !worker && round < TOOL_ROUNDS && !ASKS_WHAT_IS_SET.test(question.text) && SAYS_IT_IS_SET.test(working.text);
        const undone = !repeated && !acted && !asks && !worker && round < TOOL_ROUNDS && WANTS_DONE.test(question.text) && !/\bdraft\b/i.test(question.text) && SAYS_IT_DID.test(working.text.replace(/^>.*$/gm, ''));
        const unread = !repeated && !acted && !looks && !asks && !worker && round < TOOL_ROUNDS && places.length > 0 && !question.files.length && wantsReply(question.text);
        const seesNone = !repeated && !acted && !asks && !worker && round < TOOL_ROUNDS && asksToSee(question.text) && this.showsNone(question, working.text);
        if (!again && !unseen && !unset && !undone && !unread && !seesNone) break;
        repeated = true;
        lookingUp = working.text;
        turns.push({ role: 'assistant', content: raw }, { role: 'user', content: seesNone ? NONE_SHOWN : `(Not from them: ${unread ? notRead(places) : unseen ? lookAgain(places) : unset ? NOT_SET : undone ? NOT_DONE : ASKED_ALREADY})` });
        continue;
      }
      const calls = this.withProject(reply.toolCalls, question);
      let failed = false;
      const unsaid = asks ? null : await this.unsaid(calls, question, words, abort.signal);
      if (!this.working.has(run.id)) return;
      const questions = asks || unsaid ? new Map<ToolCall, string | null>() : await this.toLookUp(calls, question, words, abort.signal);
      if (!this.working.has(run.id)) return;
      const found = new Map<ToolCall, string>();
      for (const call of calls) {
        if (call.function.name === SHOW_PHOTOS && !worker) {
          found.set(call, this.pictures.pick(question.id, 0, readArguments(call)));
          continue;
        }
        const looking = this.lookUp(situation, call, looks, abort.signal);
        if (!looking) continue;
        looks++;
        found.set(call, await looking);
        if (!this.working.has(run.id)) return;
      }
      const own = new Map<ToolCall, string>();
      for (const call of calls.filter(looksBack)) own.set(call, await useTool(this.store, this.finder, call, question));
      if (!this.working.has(run.id)) return;
      const heard = new Set(told);
      const results = calls.map((call): Turn => {
        const looked = found.get(call);
        if (looked !== undefined) {
          failed = true;
          return { role: 'tool', tool_call_id: call.id, content: looked };
        }
        const telling = call.function.name === 'tell_worker' ? this.workers.byNumber(Number(readArguments(call)['worker'])) : null;
        // Each time it is told something, it stops and works out what that changes.
        if (telling && heard.has(telling.id)) return { role: 'tool', tool_call_id: call.id, content: `Worker ${telling.number} already has this from you. Don’t pass it on again, and don’t say that you did.` };
        const ownContent = own.get(call);
        const { said, content, title, asked } = ownContent !== undefined ? { content: ownContent } : this.act(call, question, run.tz, words, asks, unsaid, questions.get(call));
        asks ||= asked ?? '';
        if (asked) holdsBack ||= title ?? '';
        about ??= title;
        failed ||= title === undefined;
        fallback ||= said ?? '';
        acted ||= said !== undefined;
        if (telling && title) told.add(telling.id);
        if (call.function.name === 'read_document') {
          const id = asText(readArguments(call)['id']);
          if (this.store.file(id) && !mind.items.some((item) => item.id === id)) mind.items.push({ kind: 'file', id });
        }
        return { role: 'tool', tool_call_id: call.id, content };
      });
      // What it says is there and so are the photos, so another round only says it again.
      if (!asks && withoutPromise(readHeader(raw, true, known)?.body ?? '') && calls.every((call) => call.function.name === SHOW_PHOTOS) && this.pictures.isShown(question.id, 0)) break;
      if ((failed && !acted) || asks) lookingUp = working.text;
      settled = !failed && !asks && isOneAsk(question.text);
      turns.push({ role: 'assistant', content: raw, tool_calls: calls }, ...afterSaying(readHeader(raw, true)!.body, results));
      // It has said that it's being looked up, and another round only finds nothing to add while the work waits for the model.
      if (acted && !failed && !asks && says() && calls.every((call) => call.function.name === 'hand_off' && this.workers.isWebQuestion(this.askedOf(call, question, words)))) break;
      preparing ||= !asks && this.workers.all().some((each) => each.question === question.id && this.workers.isOrder({ can: each.can, words }));
      drafting ||= !asks && this.workers.all().some((each) => each.question === question.id && this.workers.isReply({ can: each.can, words }));
      if ((preparing || drafting) && !failed && calls.every((call) => call.function.name === 'hand_off') && isOneSentence(question.text)) break;
      // One easy question about their own things needs no second round either: that would only say that somebody is looking.
      if (acted && !preparing && !drafting && !failed && !asks && calls.every((call) => call.function.name === 'hand_off' && this.workers.isLookup(this.askedOf(call, question, words)))) {
        fallback = LOOKING_IT_UP;
        // "I don't know" isn't the answer any more.
        if (repeated && working.text === lookingUp) [working.text, lookingUp] = [LOOKING_IT_UP, ''];
        break;
      }
    }
    if (!working.text.trim() && fallback) {
      const message = working.answer ?? this.store.beginAnswer(run, null, choice.model.name).id;
      working.answer = message;
      this.announce({ type: 'message', message: this.store.message(message)! });
      this.write(working, '', fallback);
    }
    if (!working.text.trim()) throw new ModelError(NOTHING_SAID, true);
    const answer = working.text.slice(lookingUp.length).trim();
    if (lookingUp && answer) working.text = [repeated || (looks && !acted) ? '' : withoutPromise(lookingUp), answer].filter(Boolean).join('\n\n');
    // Whatever it said about starting isn't true yet, and the question is what they need to see.
    if (asks) {
      const put = lastQuestion(working.text);
      working.text = put && !SENT_OUT.test(asks) && !this.wasAsked(question, put) ? put : asks;
    }
    // A model says "Unlocking the door" while nobody has said yes, or knows whether there is a door.
    if (preparing) working.text = [withoutClaims(working.text), GETTING_READY].filter(Boolean).join('\n\n');
    // Whatever it wrote by itself, it wrote without having read the message.
    if (drafting) working.text = [isOneQuestion(question.text) ? '' : withoutClaims(working.text.replace(/^>.*$/gm, '')), FINDING_IT].filter(Boolean).join('\n\n');
    if (about && working.answer) this.store.nameAnswer(working.answer, about);
    if (working.answer && !worker && !asks) {
      this.pictures.pickNamed(question.id, 0, working.text);
      this.store.showPictures(working.answer, this.pictures.shown(question.id));
    }
    const follow = !acted && !worker && mayNeedMore(words, working.text, looks ? [] : this.workers.lately());
    if (follow) this.store.saveSetting(TO_FOLLOW + question.id, run.tz);
    if (!worker) this.settle(question);
    if (asks && working.answer) {
      // Asked again, because what they said might have been about something else. Only the last one waits.
      const same = SENT_OUT.exec(working.text)?.[0];
      this.unanswered.all().filter(({ asks: before }) => same && SENT_OUT.exec(before)?.[0] === same).forEach(({ id }) => this.unanswered.settle(id, 'dropped'));
      this.unanswered.add(working.answer, holdsBack);
    }
    this.end(run, 'done', used);
    if (asks) this.unanswered.changed();
    if (working.answer) {
      saveMind(this.store, working.answer, { ...mind, used: sizeOf(turns) });
      this.announce({ type: 'mind' });
    }
    if (follow) void this.followUp(question, working.text, run.tz);
  }

  /** What is known without a model, such as which lights are on. When that isn't quick, the model answers as always. */
  private async atOnce(question: Message, signal: AbortSignal): Promise<{ text: string; subject: string | null; images?: { source: string; items: Found[] } } | null> {
    if (question.place !== MAIN || question.files.length || question.answers) return null;
    const inTime = AbortSignal.any([signal, AbortSignal.timeout(AT_ONCE_MS)]);
    for (const { name, quick, picture } of quickOf(this.workers.onOffer())) {
      // Keep partial lookups out of history when an answer times out or declines.
      const items: Found[] = [];
      const text = await unlessLate(inTime, async () => quick.answer?.(question.text, inTime, picture && ((photos) => items.push(...photos))) ?? null).catch((error: unknown) => {
        if (!inTime.aborted) console.error(`${name} couldn’t answer at once:`, error);
        return null;
      });
      if (!text?.trim()) continue;
      this.workers.lookedAt(name);
      if (items.length) return { text: text.trim(), subject: 'Photos', images: { source: name, items } };
      return { text: text.trim(), subject: null };
    }
    return null;
  }

  /** Photos came up and none is shown, also not after looking for the ones it only wrote down. */
  private showsNone(question: Message, text: string): boolean {
    if (!this.pictures.hasAny(question.id)) return false;
    this.pictures.pickNamed(question.id, 0, text);
    return !this.pictures.isShown(question.id, 0);
  }

  /** Looks something up in the conversation itself. Null when this call isn't one for that. */
  private lookUp({ capabilities, question }: Situation, call: ToolCall, looks: number, signal: AbortSignal): Promise<string> | null {
    const { name } = call.function;
    const source = quickOf(capabilities).find(({ quick }) => quick.tools.some((tool) => tool.function.name === name));
    if (!source) return null;
    if (looks >= MOST_LOOKS) return Promise.resolve('Not looked up: you have looked often enough. Answer from what you have, or hand the rest off.');
    // Before it's asked, so that nothing can come back without that being known.
    this.workers.lookedAt(source.name);
    const inTime = AbortSignal.any([signal, AbortSignal.timeout(LOOK_MS)]);
    return unlessLate(inTime, () => source.quick.use(name, readArguments(call), inTime, source.picture && ((photos) => this.pictures.found(question.id, source.name, photos)))).then(
      (text) => fenced(`What ${name} found`, text.length > LOOK_CHARS ? `${text.slice(0, LOOK_CHARS)}… [There is more. Look for something narrower, or hand it off.]` : text || 'Nothing.'),
      (error: unknown) => {
        if (!signal.aborted) console.error(`${name} failed:`, error);
        return 'That didn’t work, so nothing is known about it. Say so, or hand it off.';
      },
    );
  }

  /** What they were asked just before is answered once work started from it, or when they said something that isn't a request of its own. */
  private settle(question: Message): void {
    const waiting = this.exchange(question).filter(([, asked]) => this.unanswered.isOpen(asked.id));
    if (!waiting.length) return;
    const started = this.workers.all().some((worker) => worker.question === question.id);
    if (!started && (question.text.includes('?') || asksForMore(question.text))) return;
    waiting.forEach(([, asked]) => this.unanswered.settle(asked.id, 'answered'));
  }

  /** Their own plain yes counts as a press, where it can only mean one thing. No model takes part in this. */
  private answersApproval(question: Message, mayPlugIn: boolean): boolean | null {
    // It says itself what it answers, and that's something else.
    if (question.answers) return null;
    const worker = question.place === MAIN ? null : this.workers.get(question.place);
    const waiting = worker ? [worker] : this.workers.all().filter(({ approval }) => approval);
    const [one] = waiting;
    if (waiting.length !== 1 || !one?.approval) return null;
    const before = this.store.before(question.ord, 1, question.place)[0];
    if (!worker && before?.worker !== one.id) return null;
    const yes = answerTo(question.text, one.approval);
    if (yes && !mayPlugIn && this.workers.addsPlugin(one.id, one.approval.id)) return null;
    // One that has to be confirmed stays open: words can't do that.
    return yes !== null && this.workers.decide(one.id, one.approval.id, yes) ? yes : null;
  }

  /** Makes true what the answer said would happen, when the model talked about it instead of doing it. */
  private async followUp(question: Message, answer: string, tz: string): Promise<void> {
    const workers = this.workers.lately();
    const words = this.theirWords(question);
    const abort = new AbortController();
    this.following.add(abort);
    try {
      const next = await findFollowUp(this.desk, { ...question, text: words }, answer, workers, this.workers.onOffer(), abort.signal);
      if (abort.signal.aborted || !next) return;
      if (next.does === 'work') {
        const { difficulty } = next;
        const needs = [...next.needs, ...namedProjects(this.onlyTheirWords(question), this.capabilities)];
        const can = this.known(needs);
        if (this.whyNotThere(needs) || this.whyOff(needs, can)) return;
        const turns = this.workers.inTurns(can);
        const alone = this.workers.carriesOut(turns.now);
        const title = alone ? nameOf(this.onlyTheirWords(question)) : next.title;
        if (this.workers.all().some((each) => each.question === question.id)) return;
        const own = alone ? this.onlyTheirWords(question) : words;
        const { now, after } = turns;
        if (after) this.workers.startInTurns({ title: next.title, task: next.title, question, difficulty, tz }, { now, after }, own);
        else this.workers.start({ title, task: question.inFront && !alone && this.workers.makesOne(can) ? taskOf(`${title}${inFrontOf(question)}`, own) : own, question, difficulty, can, tz });
      } else this.passOn(next.worker, question.text);
      const answered = this.store.answerTo(question.id);
      const named = answered && this.store.nameAnswer(answered.id, next.does === 'work' ? next.title : next.worker.title);
      if (named) this.announce({ type: 'message', message: named });
    } catch (error) {
      if (!abort.signal.aborted) console.error('Follow-up failed:', error instanceof ModelError ? error.message : error);
    } finally {
      this.following.delete(abort);
      if (!abort.signal.aborted) void this.readAhead();
      if (!abort.signal.aborted) this.store.saveSetting(TO_FOLLOW + question.id, null);
    }
  }

  /** What was set for now. Work gets what it would have got if they had asked for it now. False when there is no room for it yet. */
  happen(later: Later, late: string): boolean {
    this.announce({ type: 'laters' });
    if (later.kind !== 'work') {
      const message = this.store.post({ place: MAIN, author: 'chat', text: ringing(later, late), subject: later.what ? nameOf(later.what) : 'Timer' });
      this.announce({ type: 'message', message, news: true });
      return true;
    }
    const question = this.store.message(later.question)!;
    const { difficulty, tz } = later;
    const can = this.known(later.needs);
    const why = this.whyOff(later.needs, can);
    if (why) {
      const message = this.store.post({ place: MAIN, author: 'chat', text: `I didn’t start on what you set for now: ${later.what}. ${why}`, subject: nameOf(later.what) });
      this.announce({ type: 'message', message, news: true });
      return true;
    }
    const { now, after } = this.workers.inTurns(can);
    const alone = this.workers.carriesOut(now);
    const [title, words] = alone ? [nameOf(later.own), later.own] : [nameOf(later.what), later.words];
    const task = `${SET_EARLIER}\n\n${alone ? later.own : later.what}`;
    const worker = after
      ? this.workers.startInTurns({ title, task, question, difficulty, tz }, { now, after }, words)
      : this.workers.start({ title, task: taskOf(task, words), question, difficulty, tz, can: !this.workers.goesTo(now) && this.workers.carriesOut(can) ? [...can, SHUT_IN] : can });
    return typeof worker !== 'string';
  }

  private askedOf(call: ToolCall, question: Message, words: string) {
    const input = readArguments(call);
    const can = this.known(asList(input['needs']).map(asText));
    const goes = this.workers.carriesOut(can) && this.mayGoOut(question, this.workers.goesTo(can));
    return { can, difficulty: difficultyOf(input), words: goes && goes !== 'no' ? goes.task : words };
  }

  /** Asked as a separate small form, because a model that is busy handing work off doesn't stop to wonder. */
  private async unsaid(calls: ToolCall[], question: Message, words: string, signal: AbortSignal): Promise<string | null> {
    const starting = calls.find((call) => call.function.name === 'hand_off' && !this.wasAsked(question, asText(readArguments(call)['ask_first'])));
    if (!starting || this.questionsInARow(question) >= MOST_QUESTIONS) return null;
    // Someone who has the project's code here makes it.
    if (asList(readArguments(starting)['needs']).some((need) => asText(need).startsWith(PROJECT))) return null;
    const input = readArguments(starting);
    // What their mail or messages name isn't something they make.
    if (this.capabilities.some(({ name, isPrivate }) => isPrivate && asList(input['needs']).includes(name))) return null;
    const asked = this.askedOf(starting, question, words);
    if (!asText(input['ask_first']) && (this.workers.isLookup(asked) || this.workers.isWebQuestion(asked))) return null;
    const title = asText(input['title']);
    const notes = this.notes.inMind(`${title} ${words}`).map((note) => describeNote(note));
    const before = this.store.before(question.ord, 80, question.place);
    const said = before.filter(({ author }) => author === 'me').slice(-10).map(({ text }) => text.slice(0, 400));
    const ask = await findUnsaid(this.desk, { title, words, notes, said }, signal).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return null;
    });
    return ask && this.wasAsked(question, ask) ? null : ask;
  }

  /** What would be asked on the web for each call that needs their yes first. */
  private async toLookUp(calls: ToolCall[], question: Message, words: string, signal: AbortSignal): Promise<Map<ToolCall, string | null>> {
    const found = new Map<ToolCall, string | null>();
    for (const call of calls.filter((each) => each.function.name === 'hand_off')) {
      const input = readArguments(call);
      const { now } = this.workers.inTurns(this.known(asList(input['needs']).map(asText)));
      if (!this.workers.onlyLooksUp(now) || !this.workers.carriesOut(now) || this.mayGoOut(question, this.workers.goesTo(now))) continue;
      const said = this.store.before(question.ord, 6, question.place).filter(({ told }) => !told).map(({ author, text }) => `${author === 'me' ? 'Person' : 'Assistant'}: ${text.slice(0, 600)}`);
      const one = await findQuestion(this.desk, { task: asText(input['task']), words, said }, signal).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return null;
      });
      found.set(call, one);
    }
    return found;
  }

  /** A question asked twice reads as not listening. What they said in between was an answer, or about something else. */
  private wasAsked(question: Message, ask: string): boolean {
    if (!ask) return false;
    const asked = this.store.before(question.ord, 80, question.place).filter(({ author, told }) => author === 'chat' && !told);
    return asked.some(({ text }) => text.toLowerCase().includes(ask.toLowerCase()) || sameWords(lastQuestion(text), ask));
  }

  /** What was said just before, newest first: every answer that was a question, with the message it was about. */
  private exchange(question: Message): [Message, Message][] {
    const [answer, about] = this.askedBefore(question);
    if (answer?.author !== 'chat' || about?.author !== 'me' || !/\?\W*$/.test(answer.text)) return [];
    if (!question.answers && this.mayAnswerTold(question, answer)) return [];
    if (!question.answers && passesOver(question.text, lastQuestion(answer.text))) return [];
    return [[about, answer], ...this.exchange(about)];
  }

  /** Whether a yes or no by itself may be to something the app posted after `answer`, and not to that. */
  private mayAnswerTold(question: Message, answer: Message): boolean {
    const agrees = plainAnswer(question.text, { yes: 'Yes', no: 'No' }) ?? agreesTo(question.text, '');
    return agrees !== null && this.store.before(question.ord, 20, question.place).some(({ told, ord }) => told && ord > answer.ord);
  }

  /** What they say it answers, or else what was said last, and the message that was about. */
  private askedBefore(question: Message): (Message | null | undefined)[] {
    const answer = question.answers && this.store.message(question.answers);
    if (answer) return [answer, answer.replyTo ? this.store.message(answer.replyTo) : null];
    return this.store.before(question.ord, 20, question.place).filter(({ worker, author, replyTo }) => !worker && (author !== 'chat' || replyTo)).toReversed();
  }

  private questionsInARow(question: Message): number {
    return this.exchange(question).length;
  }

  /** The request in their words. When they were asked something first, it is spread over a few messages. */
  private theirWords(question: Message): string {
    const before = this.exchange(question).toReversed();
    if (!before.length) return question.text;
    return [...before.flatMap(([about, answer]) => [about.text, `(They were asked: ${answer.text.trim()})`]), question.text].join('\n\n');
  }

  /** The same without what they were asked, because the model wrote that. */
  private onlyTheirWords(question: Message): string {
    return [...this.exchange(question).toReversed().map(([about]) => about.text), question.text].join('\n\n');
  }

  private sentOut(question: Message): string[] {
    const [last] = this.exchange(question);
    return [...((last && SENT_OUT.exec(last[1].text)) ?? [])];
  }

  /** What may go outside without the model's own words in it: theirs, or exactly what they were shown and said yes to. */
  private mayGoOut(question: Message, where: string): { title: string; task: string } | 'no' | null {
    const [, shown, to] = this.sentOut(question);
    const answer = shown ? (plainAnswer(question.text, { yes: 'Yes', no: 'No' }) ?? agreesTo(question.text, shown)) : null;
    if (answer === false) return 'no';
    if (shown && answer) return to === where ? { title: nameOf(shown), task: shown } : null;
    const asked = this.exchange(question).at(-1)?.[0] ?? question;
    const clear = [asked, question].find(({ text }) => standsAlone(text));
    if (!clear) return null;
    // "Look that up", and then what: the first says nothing that the second doesn't.
    const task = clear === question && ONLY_POINTS.test(asked.text) ? question.text : this.onlyTheirWords(question);
    return { title: nameOf(clear.text), task };
  }

  /** A project they name for a change is needed for it, also when the model only saw what has to be read first. */
  private withProject(calls: ToolCall[], question: Message): ToolCall[] {
    const starting = calls.filter((call) => call.function.name === 'hand_off');
    const last = starting.at(-1);
    if (!last) return calls;
    const needed = starting.flatMap((call) => asList(readArguments(call)['needs']).map(asText));
    const missing = namedProjects(this.onlyTheirWords(question), this.capabilities).filter((name) => !needed.includes(name) && !this.workers.isOn(question.id, name));
    if (!missing.length) return calls;
    const input = readArguments(last);
    const full = { ...last, function: { ...last.function, arguments: JSON.stringify({ ...input, needs: [...asList(input['needs']), ...missing] }) } };
    return calls.map((call) => (call === last ? full : call));
  }

  /** A worker has one folder to work in, so it gets one project, or none and room to build in. */
  private known(needs: string[]): string[] {
    const wanted = this.capabilities.filter(({ name }) => needs.includes(name));
    const maker = wanted.find(({ makesPlugins }) => makesPlugins);
    // It's made with nothing else at hand. A project says where it will be on.
    if (maker) return [maker, ...wanted.filter(isProject).slice(0, 1)].map(({ name }) => name);
    const [folder] = [...wanted.filter(isProject), ...wanted.filter(({ handsOn }) => handsOn)];
    return wanted.filter((each) => (each.handsOn ? each === folder : !each.within || each.within(folder?.project ?? null))).map(({ name }) => name);
  }

  /** Why work on a project that isn't there can't start, for the person to read. Without it, a worker would have nothing to change. */
  private whyNotThere(needs: string[]): string | null {
    const gone = needs.find((need) => need.startsWith(PROJECT) && !this.capabilities.some(({ name }) => name === need));
    if (!gone) return null;
    return this.whyNoProject() || `I have no project called “${gone.slice(PROJECT.length)}”. You can see the ones I have on the Connections page.`;
  }

  /** Why work that needs a plug-in can't start with it, for the person to read. Null when nothing it needs is off. */
  private whyOff(needs: string[], can: string[]): string | null {
    const off = this.capabilities.filter(({ name, within }) => within && needs.includes(name) && !can.includes(name)).map(({ label, name }) => label ?? name);
    if (!off.length) return null;
    const where = this.capabilities.some((each) => isProject(each) && can.includes(each.name)) ? 'that project' : 'work without a project';
    return `${off.join(' and ')} ${off.length > 1 ? 'are' : 'is'} switched off for ${where}. You can change that under Plug-ins.`;
  }

  /** Said when work on their own things starts, so they aren't told more than can happen. */
  private whatItMayDo(can: string[]): string {
    const given = this.workers.onOffer().filter(({ name }) => can.includes(name));
    if (!given.length || !given.every(({ isPrivate, readsOutside, handsOn }) => isPrivate && !readsOutside && !handsOn)) return '';
    if (given.some(({ makesOne, onlyLooks }) => makesOne && !onlyLooks)) return 'It makes or changes it right away, and shows it here when it’s ready. So say that you’re on it, never that it’s done, and don’t say that they’ll be asked. ';
    return given.some(({ acts, onlyLooks }) => acts?.length && !onlyLooks)
      ? 'Nothing has been changed yet, and they are asked before anything is. So say that you are getting it ready, never that it’s done or being done. '
      : 'It only looks things up and changes nothing. If they asked for something to be done, say in your first sentence that you can’t do that. ';
  }

  private passOn(worker: Worker, text: string): void {
    const message = this.store.post({ place: worker.id, author: 'main', text });
    this.announce({ type: 'message', message });
    this.workers.tell(worker.id, message);
  }

  /** Does what the model asked for. `said` is what to tell them if the model then says nothing itself. */
  private act(call: ToolCall, question: Message, tz: string, words: string, asked: string, unsaid: string | null, lookUp?: string | null): { content: string; said?: string; title?: string; asked?: string } {
    const input = readArguments(call);
    const number = Number(input['worker']);
    switch (call.function.name) {
      case 'hand_off': {
        const title = asText(input['title']).slice(0, 80);
        const task = asText(input['task']);
        if (!title || !task) return { content: 'A worker needs a title and a task.' };
        const already = this.workers.all().find((w) => w.question === question.id && [title, readingFor(title)].includes(w.title));
        if (already) return { content: `Worker ${already.number} is already on that.` };
        const own = asQuestion(asText(input['ask_first']));
        const repeats = own !== null && this.wasAsked(question, own);
        if (repeats && asksForMore(question.text)) return { content: `Not started. ${ASKED_ALREADY}` };
        const needs = asList(input['needs']).map(asText);
        const several = this.capabilities.filter((each) => isProject(each) && needs.includes(each.name));
        if (several.length > 1) return { content: `Not started. A worker changes one project. Call hand_off once for each: ${several.map(({ name }) => name).join(', ')}.` };
        const none = this.whyNotThere(needs);
        if (none) return { content: `Not started. ${none} Tell them that, and start nothing without it.`, said: none, title };
        const can = this.known(needs);
        const why = this.whyOff(needs, can);
        if (why) {
          return { content: `Not started. ${why} Tell them that. Only if the work makes sense without it, call hand_off again without it.`, said: why, title };
        }
        const { now, after } = this.workers.inTurns(can);
        const role = ASKED_FOR[asText(input['may'])];
        const where = this.workers.carriesOut(now) ? this.workers.goesTo(now) : '';
        const goes = where ? this.mayGoOut(question, where) : null;
        if (goes === 'no') return { content: 'Not started. They said no to that, so nothing goes outside.', said: 'All right, nothing went out.', title };
        const first = goes ? null : (unsaid ?? (repeats ? null : own));
        if (asked) return { content: 'Not started. Wait for their answer to your question.', said: asked, title };
        if (first && this.questionsInARow(question) < MOST_QUESTIONS) {
          return { content: `Not started, because you need their answer first. Ask them now, in one sentence, and nothing else: ${first}`, said: first, title, asked: first };
        }
        if (where && !goes && lookUp === null) {
          return { content: `Not started. It isn’t clear what to look up on the web. Ask them only this: ${WHAT_TO_LOOK_UP}`, said: WHAT_TO_LOOK_UP, title, asked: WHAT_TO_LOOK_UP };
        }
        if (where && !goes) {
          const send = sendsOut(cleaned(lookUp ?? task).replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().slice(0, MOST_SENT), where);
          return { content: 'Not started. They are asked first whether these words may go outside.', said: send, title, asked: send };
        }
        if (after) {
          const reader = this.workers.startInTurns({ title, task, question, difficulty: difficultyOf(input), tz, ...(role && { role }) }, { now, after }, goes?.task ?? words);
          if (typeof reader === 'string') return { content: reader, said: reader };
          return {
            content: `Started. Worker ${reader.number} reads up on it first. When it has reported, another worker starts on “${title}” by itself, so don't hand that off again. Now tell them both in one or two sentences, and ask them nothing.`,
            said: `A worker reads up on it first. Then another starts on “${title}”.`,
            title,
          };
        }
        const worker = this.workers.start({
          title: goes?.title ?? title,
          task: goes?.task ?? taskOf(`${task}${inFrontOf(question)}`, words),
          question,
          difficulty: difficultyOf(input),
          // Nothing it was given reaches outside, so nothing it does on its own accord may either.
          can: !where && this.workers.carriesOut(can) ? [...can, SHUT_IN] : can,
          tz,
          ...(role && { role }),
        });
        if (typeof worker === 'string') return { content: worker, said: worker };
        return {
          content: `Started. This is worker ${worker.number}, "${title}". ${goes && goes.task !== this.sentOut(question)[1] ? 'It was given only their own words, not what you know from other work, so don’t say that it has that. ' : ''}${this.whatItMayDo(can)}Now tell them in one or two sentences, and answer anything else in their message. Ask them nothing: it has started, and does without.`,
          said: `A worker has started on “${title}”.`,
          title,
        };
      }
      case 'set_later': {
        const later = this.laters.set({ ...input, needs: this.known(asList(input['needs']).map(asText)) }, { question: question.id, words, own: this.onlyTheirWords(question), tz });
        if (typeof later === 'string') return { content: later };
        const instead = Number(input['instead_of']);
        const old = this.laters.replace(instead, later);
        this.announce({ type: 'laters' });
        const other = this.laters.all().find(({ number, id }) => number === instead && id !== later.id);
        const about = old ? ` Taken off: ${describeLater(old)}.` : other ? ` This is still set too: ${describeLater(other)}. If they don’t want it any more, call cancel_later.` : '';
        return { content: `Set. ${describeLater(later)}.${about} Tell them in one sentence, with the time.`, said: `It’s set for ${describeTime(new Date(later.due), later.tz)}.`, title: later.what ? nameOf(later.what) : 'Timer' };
      }
      case 'cancel_later': {
        const gone = this.laters.cancel(Number(input['number']));
        if (!gone) return { content: `Nothing with that number is set. This is:\n${this.laters.all().map((each) => describeLater(each)).join('\n') || 'nothing'}` };
        this.announce({ type: 'laters' });
        return { content: `Cancelled: ${describeLater(gone)}. Tell them in one sentence.`, said: 'That’s cancelled.', title: gone.what ? nameOf(gone.what) : 'Timer' };
      }
      case 'tell_worker': {
        const worker = this.workers.byNumber(number);
        const text = asText(input['message']);
        if (!worker || !text) return { content: 'There is no worker with that number, or the message was empty.' };
        if (worker.approval && /^\W*(they (said|say|answered)\W+)?(yes|yep|ok(ay)?|sure|go ahead|do it|approved?|merge|put)\b/i.test(text)) {
          return { content: `Not passed on. Only they can say yes to that, by pressing “${worker.approval.yes}”. Tell them so.`, said: `That one needs you to press “${worker.approval.yes}”.`, title: worker.title };
        }
        this.passOn(worker, `${this.workers.carriesOut(worker.can) ? question.text : text}${this.workers.makesOne(worker.can) ? inFrontOf(question) : ''}`);
        return {
          content: `Worker ${number} has it and is working out what it changes.`,
          said: `I passed that on to the worker on “${worker.title}”.`,
          title: worker.title,
        };
      }
      case 'change_work': {
        const worker = this.workers.get(question.place);
        if (!worker) return { content: 'There is no work here to change.' };
        this.workers.tell(worker.id, question);
        return { content: 'Taken in. The affected parts will be written again.', said: 'I’ll work that in.' };
      }
      case 'stop_worker': {
        const worker = this.workers.byNumber(number);
        const stopped = worker !== null && this.workers.stop(worker.id);
        return stopped
          ? { content: 'Stopped.', said: `“${worker.title}” is stopped.` }
          : { content: 'That worker isn’t going.' };
      }
      case 'read_work': {
        const worker: Worker | null = this.workers.byNumber(number);
        return { content: worker ? wholePiece(this.workers.withLive(worker)) : 'There is no worker with that number.' };
      }
      default:
        return { content: NO_SENSE };
    }
  }

  /** Retries only while they have seen nothing of it, so words on screen are never taken back. */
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
      .before(question.ord, 80, question.place)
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

/** Lets go of it when the time is up, also when it doesn't listen. */
function unlessLate<T>(signal: AbortSignal, act: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    act().then(resolve, reject);
  });
}

/** A sentence only starts at a capital, and never after "e.g.", so a question keeps its examples. */
export function lastQuestion(text: string): string {
  return text.split(/(?<=(?<!\b(?:e\.g|i\.e|etc|vs|approx))[.!?…])\s+(?=["“‘(*_]*\p{Lu})|\n+/u).findLast((sentence) => /\?\W*$/.test(sentence))?.trim() ?? '';
}

/** The same question, give or take a word. */
function sameWords(one: string, other: string): boolean {
  const [a, b] = [one, other].map((text) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])) as [Set<string>, Set<string>];
  const both = [...a].filter((word) => b.has(word)).length;
  return both > 0 && both / (a.size + b.size - both) >= 0.8;
}

/** "Let me check that" is worth reading while it checks, and not once the answer is there. */
function withoutPromise(said: string): string {
  const sentences = said.trim().split(/(?<=[.!?…:])(?=\s)/);
  return sentences
    .filter((sentence) => !/\b(let me|i['’]ll|i will|one moment|hold on|give me a)\b|^\s*(checking|looking|searching|pulling|fetching|gathering|grabbing|going (back|through)|digging)\b/i.test(sentence))
    .join('')
    .trim();
}

/** What it says is happening, or that somebody has it. The rest of the answer is about something else they asked. */
function withoutClaims(said: string): string {
  return said
    .split(/(?<=[.!?…:]\s+|\n+)/)
    .filter((sentence) => !SAYS_IT_WAITS.test(sentence) && !SAYS_IT_DID.test(sentence) && !/\bworkers?\b|\bhand(ed|ing)?\b[^.?!]*\b(off|over)\b|\bgetting (that|this|it)\b|\bgetting\b[^.?!]*\bready\b|\b(shown to|ask) you\b[^.?!]*\b(yes|first)\b|\b(I['’]?m|I am|I['’]?ll|I will|let me)\b[^.?!]*\b(find|look|draft|read)|^\W*(unlock|turn|dimm?|add|sav)\w*\b[^?]*$/i.test(sentence))
    .join('')
    .trim();
}

/** Models like to say what they're about to do, do it, and then say it again. */
function afterSaying(said: string, results: Turn[]): Turn[] {
  if (!said.trim()) return results;
  const reminder = `They have already read this from you: ${JSON.stringify(said.trim())} Don't say any of it again in other words. Add only what it leaves out. If that's nothing, send only "${NOTHING_TO_ADD}".`;
  return results.map((turn, i) => (i === results.length - 1 ? { ...turn, content: `${turn.content}\n\n${reminder}` } : turn));
}

/** Their plain yes or no. A yes to unfinished work could also mean carry on, so that takes the button. */
function answerTo(text: string, approval: Approval): boolean | null {
  const yes = plainAnswer(text, approval);
  return yes && approval.unfinished ? null : yes;
}
