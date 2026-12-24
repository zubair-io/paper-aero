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
import { MAIN, type Message, type Worker } from '../core/types';
import { Close } from '../pages/close';
import { howItGoes, newsOf } from './ready-lines';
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
          status: (text) => howItGoes(text, this.conversation.workers()),
        },
        (state) => this.state.set(state),
      )
    : null;

  /** What each worker was last seen doing, so that only what changes while talking is news. */
  private readonly seen = new Map<string, Pick<Worker, 'state' | 'rev'>>();

  constructor() {
    effect(() => {
      this.conversation.messages(MAIN);
      this.talk?.refresh();
    });
    effect(() => {
      const workers = this.conversation.workers();
      const { mood } = this.state();
      const talking = mood !== 'off' && mood !== 'waking';
      workers.forEach((worker) => {
        const before = this.seen.get(worker.id);
        // What needs a yes is told also when it was waiting already, and again when it asks something else.
        const isNews =
          worker.state === 'needs_you' ? before?.rev !== worker.rev : before && before.state !== worker.state;
        if (!talking && worker.state === 'needs_you') return;
        this.seen.set(worker.id, { state: worker.state, rev: worker.rev });
        if (talking && isNews) this.talk?.tell(() => this.newsStill(worker));
      });
    });
  }

  /** The news about a worker, unless it has moved on since. */
  private newsStill({ id, rev, state }: Worker): string | null {
    const now = this.conversation.worker(id);
    return now && now.state === state && (state !== 'needs_you' || now.rev === rev) ? newsOf(now) : null;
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
