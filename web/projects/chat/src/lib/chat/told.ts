import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import { outcomeOf, type Line } from './lines';

/** What a worker asked, or how its work is going. It isn't something to read, so it's one line and no bubble. */
@Component({
  selector: 'aero-told',
  imports: [RouterLink],
  templateUrl: './told.html',
  styleUrl: './told.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Told {
  protected readonly places = inject(Places);
  readonly line = input.required<Line>();
  /** Where you can do what it waits for. */
  readonly bring = output<string>();

  protected readonly work = computed(() => this.line().message.worker!);
  protected readonly how = computed(() => {
    const { tells, settled, text } = this.line().message;
    if (tells === 'done') return outcomeOf(text);
    if (tells !== 'asks') return `: ${text}`;
    return settled ? `, you said “${settled}”` : ' asked you something';
  });
  protected readonly wants = computed(() => {
    switch (this.line().waits) {
      case 'answer':
        return 'has a question for you';
      case 'yes':
        return 'needs your yes';
      default:
        return 'is ready for your review';
    }
  });
}
