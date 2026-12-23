import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import { FileCard } from './file-card';
import type { Line } from './lines';

const FOLD_CHARACTERS = 260;
const FOLD_LINES = 5;
const SHOWN = 90;
const ASKS =
  /^(please |can you |could you |now |then )?(investigate|research|look into|find|compare|review|analy[sz]e|plan|design|draft|write|summari[sz]e|explain|build|make|fix|check|tell me|help me)\b/i;

/** Something you said. */
@Component({
  selector: 'aero-said',
  imports: [FileCard, RouterLink],
  templateUrl: './said.html',
  styleUrl: './said.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Said {
  protected readonly places = inject(Places);
  readonly line = input.required<Line>();
  readonly connected = input.required<boolean>();
  readonly stop = output<void>();
  readonly again = output<void>();
  readonly takeBack = output<void>();

  protected readonly unfolded = signal(false);
  /** What a long message asks for, when that's further down than the fold shows. */
  protected readonly ask = computed(() => {
    const hidden = this.line()
      .message.text.slice(SHOWN)
      .split(/(?<=[.!?])\s+|\n{2,}/)
      .slice(1);
    const ask =
      hidden.find((sentence) => ASKS.test(sentence.trim())) ??
      hidden.filter((s) => s.trim().endsWith('?')).at(-1);
    return ask && ask.length < 240 ? ask.trim().replace(/\s+/g, ' ') : null;
  });
  protected readonly long = computed(() => {
    const { text } = this.line().message;
    return text.length > FOLD_CHARACTERS || text.split('\n').length > FOLD_LINES;
  });
}
