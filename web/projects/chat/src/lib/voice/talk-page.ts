import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  type OnDestroy,
  output,
  signal,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import { MAIN, type Message } from '../core/types';
import { Talk, type Reply, type TalkState } from './talk';
import { WorkAloud } from './work-aloud';

const STILL_WRITING: ReadonlySet<Message['state']> = new Set(['sending', 'answering', 'writing']);

const MOODS: Readonly<Record<TalkState['mood'], string>> = {
  off: 'Talk',
  waking: 'Getting ready',
  listening: 'Listening',
  hearing: 'Hearing you',
  thinking: 'Thinking',
  speaking: 'Speaking',
};

/** What the panel says large while neither of you says anything. */
const LEADS: Readonly<Record<TalkState['mood'], string>> = {
  off: 'Say it instead of typing it.',
  waking: 'One moment.',
  listening: 'Go ahead.',
  hearing: 'Go on.',
  thinking: '',
  speaking: '',
};

/** Talking to the conversation out loud. What's said goes into the chat as messages, like typing. */
@Component({
  selector: 'aero-talk',
  imports: [NgTemplateOutlet, RouterLink],
  templateUrl: './talk-page.html',
  styleUrl: './talk-page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.small]': 'small()', '(document:keydown.escape)': 'escape()' },
})
export class TalkPage implements OnDestroy {
  private readonly conversation = inject(Conversation);
  private readonly router = inject(Router);
  protected readonly places = inject(Places);
  protected readonly voice = this.places.host.voice;
  /** One line under another page, while the talk goes on. */
  readonly small = input(false);
  /** Whether there's something to keep in view when another page opens. */
  readonly going = output<boolean>();
  protected readonly state = signal<TalkState>({
    mood: 'off',
    heard: '',
    saying: '',
    after: '',
    loading: null,
    voiceShare: null,
    speaksAs: '',
    isMuted: false,
    isPaused: false,
    problem: null,
  });
  protected readonly title = computed(() => {
    const { mood, loading, voiceShare, isMuted, isPaused } = this.state();
    if (mood === 'listening' && isPaused) return 'Paused';
    if (mood === 'listening' && isMuted) return 'Microphone off';
    if (mood === 'waking' && voiceShare !== null) return `Getting the voice ${Math.round(voiceShare * 100)}%`;
    return mood === 'waking' && loading !== null
      ? `${MOODS.waking} ${Math.round(loading * 100)}%`
      : MOODS[mood];
  });
  /** The one thing to look at. */
  protected readonly lead = computed(() => {
    const { mood, heard, saying, voiceShare, isMuted } = this.state();
    if (!this.voice) return 'This app has no way to talk yet.';
    if (voiceShare !== null) return 'The first time takes a moment.';
    if (mood === 'listening' && (saying || isMuted)) return saying || 'Your microphone is off.';
    return mood === 'speaking' ? saying : mood === 'thinking' ? heard : LEADS[mood];
  });
  protected readonly caption = computed(() => {
    const { problem, speaksAs, voiceShare } = this.state();
    if (this.small() && problem) return problem;
    return voiceShare === null ? speaksAs : null;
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
    effect(() => {
      const { mood, problem } = this.state();
      this.going.emit(mood !== 'off' || problem !== null);
    });
  }

  protected start(): void {
    void this.talk?.begin();
  }

  protected beginWithout(): void {
    this.talk?.beginWithout();
  }

  protected mute(): void {
    this.talk?.mute(!this.state().isMuted);
  }

  protected pause(): void {
    if (this.state().isPaused) this.talk?.goOn();
    else this.talk?.pause();
  }

  protected leave(): void {
    this.talk?.end();
    if (!this.small()) void this.router.navigate(this.places.to());
  }

  /** The page on top closes on the same key. */
  protected escape(): void {
    if (!this.small()) this.leave();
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
