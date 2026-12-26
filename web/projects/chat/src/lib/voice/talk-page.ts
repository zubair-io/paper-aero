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
import { WorkAloud } from './work-aloud';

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
    voiceShare: null,
    speaksAs: '',
    problem: null,
  });
  protected readonly title = computed(() => {
    const { mood, loading, voiceShare } = this.state();
    if (mood === 'waking' && voiceShare !== null) return `Getting the voice ${Math.round(voiceShare * 100)}%`;
    return mood === 'waking' && loading !== null
      ? `${MOODS.waking} ${Math.round(loading * 100)}%`
      : MOODS[mood];
  });
  /** In percent, while something is still on its way. */
  protected readonly arrived = computed(() => {
    const { mood, loading, voiceShare } = this.state();
    const share = voiceShare ?? loading;
    return mood === 'waking' && share !== null ? Math.max(1, Math.round(share * 100)) : null;
  });
  private readonly talk = this.voice
    ? new Talk(
        this.voice,
        {
          send: (text, heard) => this.conversation.say(text, [], MAIN, { spoken: true, heard }),
          reply: (question) => this.replyTo(question),
          status: (text) => this.work.status(text),
        },
        (state) => this.state.set(state),
      )
    : null;

  private readonly work = new WorkAloud(this.conversation, (line) => this.talk?.tell(line));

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

  protected start(): void {
    void this.talk?.begin();
  }

  protected beginWithout(): void {
    this.talk?.beginWithout();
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
