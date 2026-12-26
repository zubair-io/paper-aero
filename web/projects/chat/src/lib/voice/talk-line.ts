import { NgTemplateOutlet } from '@angular/common';
import {
  booleanAttribute,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import type { TalkState } from './talk';
import { Talking } from './talking';

const MOODS: Readonly<Record<TalkState['mood'], string>> = {
  off: '',
  waking: 'Getting ready',
  listening: 'Listening',
  hearing: 'Hearing you',
  thinking: 'Thinking',
  speaking: 'Speaking',
};

/** How the talk is going, and what you can do about it. It stands on top of the line you write in. */
@Component({
  selector: 'aero-talk-line',
  imports: [NgTemplateOutlet, RouterLink],
  templateUrl: './talk-line.html',
  styleUrl: './talk-line.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    role: 'group',
    'aria-label': 'Talk',
    '[class.under]': 'under()',
    '[class.muted]': 'talking.state().isMuted',
    '[attr.data-mood]': 'talking.state().mood',
  },
})
export class TalkLine {
  protected readonly talking = inject(Talking);
  protected readonly places = inject(Places);
  /** By itself, under a page that covers the chat. */
  readonly under = input(false, { transform: booleanAttribute });
  readonly ended = output<void>();

  protected readonly title = computed(() => {
    const { mood, loading, voiceShare, isMuted, isPaused } = this.talking.state();
    if (mood === 'listening' && isPaused) return 'Paused';
    if (mood === 'listening' && isMuted) return 'Microphone off';
    if (mood === 'waking' && voiceShare !== null) return `Getting the voice ${Math.round(voiceShare * 100)}%`;
    return mood === 'waking' && loading !== null
      ? `${MOODS.waking} ${Math.round(loading * 100)}%`
      : MOODS[mood];
  });
  /** The chat shows the rest of what this says, unless a page covers it. */
  protected readonly caption = computed(() => {
    const { problem, saying, speaksAs, voiceShare } = this.talking.state();
    if (voiceShare !== null) return null;
    return (this.under() && (problem ?? saying)) || speaksAs;
  });
  /** In percent, while something is still on its way. */
  protected readonly arrived = computed(() => {
    const { mood, loading, voiceShare } = this.talking.state();
    const share = voiceShare ?? loading;
    return mood === 'waking' && share !== null ? Math.max(1, Math.round(share * 100)) : null;
  });

  protected end(): void {
    this.talking.end();
    this.ended.emit();
  }
}
