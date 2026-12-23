import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  type OnDestroy,
  signal,
} from '@angular/core';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import { MAIN, type Message } from '../core/types';
import { Close } from '../pages/close';
import { Talk, type Reply, type TalkState } from './talk';

const STILL_WRITING: ReadonlySet<Message['state']> = new Set(['sending', 'answering', 'writing']);

const MOODS: Readonly<Record<TalkState['mood'], string>> = {
  off: 'Talk',
  waking: 'Getting ready',
  listening: 'Listening',
  hearing: 'Go on',
  thinking: 'Thinking',
  speaking: 'Speaking',
};

/** Talking to the conversation out loud. What's said goes into the chat as messages, like typing. */
@Component({
  selector: 'aero-talk',
  imports: [Close],
  templateUrl: './talk-page.html',
  styleUrl: './talk-page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TalkPage implements OnDestroy {
  private readonly conversation = inject(Conversation);
  protected readonly voice = inject(Places).host.voice;
  protected readonly state = signal<TalkState>({
    mood: 'off',
    heard: '',
    saying: '',
    loading: null,
    problem: null,
  });
  protected readonly title = computed(() => {
    const { mood, loading } = this.state();
    return mood === 'waking' && loading !== null
      ? `${MOODS.waking} ${Math.round(loading * 100)}%`
      : MOODS[mood];
  });
  private readonly talk = this.voice
    ? new Talk(
        this.voice,
        {
          send: (text, heard) => this.conversation.say(text, [], MAIN, { spoken: true, heard }),
          reply: (question) => this.replyTo(question),
        },
        (state) => this.state.set(state),
      )
    : null;

  /** Workers already told about, by the version of them that was told. */
  private readonly told = new Map<string, number>();

  constructor() {
    effect(() => {
      this.conversation.messages(MAIN);
      this.talk?.refresh();
    });
    effect(() => {
      const waiting = this.conversation.workers().filter(({ state }) => state === 'needs_you');
      if (this.state().mood === 'off' || this.state().mood === 'waking') return;
      waiting
        .filter(({ id, rev }) => this.told.get(id) !== rev)
        .forEach((worker) => {
          this.told.set(worker.id, worker.rev);
          // A spoken yes never answers it: what someone says only ever goes into the chat as words.
          this.talk?.tell(
            `${worker.title} is waiting for you: ${worker.asks ?? 'it has a question'}. Answer it on the screen.`,
          );
        });
    });
  }

  protected start(): void {
    void this.talk?.begin();
  }

  protected stop(): void {
    this.talk?.end();
  }

  ngOnDestroy(): void {
    this.talk?.end();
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
