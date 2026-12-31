import { computed, effect, inject, Injectable, type OnDestroy, signal } from '@angular/core';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import { type InFront, MAIN, type Message } from '../core/types';
import { SILENT, Talk, type Heard, type Reply, type TalkState } from './talk';
import { WorkAloud } from './work-aloud';

const STILL_WRITING: ReadonlySet<Message['state']> = new Set(['sending', 'answering', 'writing']);

/** The talk with the conversation, for as long as its screens are open. */
@Injectable()
export class Talking implements OnDestroy {
  private readonly conversation = inject(Conversation);
  readonly voice = inject(Places).host.voice;
  readonly state = signal<TalkState>(SILENT);
  /** What is open next to the conversation, which the words are most likely about. */
  readonly inFront = signal<InFront | null>(null);
  /** Goes up with everything said out loud. */
  readonly spoke = signal(0);
  readonly isOn = computed(() => this.state().mood !== 'off');
  readonly problem = computed(() => this.state().problem);
  /** The sentence being read out, where it stands in the chat. */
  readonly sentence = signal<Range | null>(null);
  private readonly talk = this.voice
    ? new Talk(
        this.voice,
        {
          send: (text, heard) => this.send(text, heard),
          reply: (question) => this.replyTo(question),
          status: (text) => this.work.status(text),
        },
        (state) => this.state.set(state),
      )
    : null;
  private readonly work = new WorkAloud(
    {
      connected: () => this.conversation.connected(),
      workers: () => this.conversation.workers(),
      worker: (id) => this.conversation.worker(id),
      messages: () => this.conversation.messages(MAIN),
      wasSpoken: (question) => this.spoken.has(question),
    },
    (line) => this.talk?.tell(line),
  );
  /** What was said in this talk. */
  private readonly spoken = new Set<string>();

  constructor() {
    effect(() => {
      this.conversation.messages(MAIN);
      this.talk?.refresh();
    });
    effect(() => {
      const { mood } = this.state();
      this.work.notice(mood !== 'off' && mood !== 'waking');
    });
  }

  /** Call it in the tap itself, or the browser won't let it make a sound. */
  begin(): void {
    this.spoken.clear();
    void this.talk?.begin();
  }

  beginWithout(): void {
    this.talk?.beginWithout();
  }

  /** Something was typed while talking, or after a talk that didn't work. */
  follow(question: string): void {
    if (this.isOn()) this.talk?.follow(question);
    else this.end();
  }

  mute(): void {
    this.talk?.mute(!this.state().isMuted);
  }

  pause(): void {
    if (this.state().isPaused) this.talk?.goOn();
    else this.talk?.pause();
  }

  end(): void {
    this.talk?.end();
  }

  ngOnDestroy(): void {
    this.end();
  }

  private async send(text: string, heard?: Heard): Promise<string> {
    this.spoke.update((times) => times + 1);
    const id = await this.conversation.say(text, [], MAIN, { spoken: true, heard, inFront: this.inFront() });
    this.spoken.add(id);
    return id;
  }

  private replyTo(question: string): Reply | null {
    const answer = this.conversation
      .messages(MAIN)
      .find(({ replyTo, author }) => replyTo === question && author === 'chat');
    if (!answer) return null;
    return {
      id: answer.id,
      text: answer.text,
      done: !STILL_WRITING.has(answer.state),
      failed: answer.state === 'failed',
    };
  }
}
