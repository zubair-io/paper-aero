import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { FileCard } from './file-card';
import type { Line } from './lines';

const FOLD_CHARACTERS = 260;
const FOLD_LINES = 5;

/** Something you said. */
@Component({
  selector: 'app-said',
  imports: [FileCard],
  templateUrl: './said.html',
  styleUrl: './said.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Said {
  readonly line = input.required<Line>();
  readonly connected = input.required<boolean>();
  readonly stop = output<void>();
  readonly again = output<void>();
  readonly takeBack = output<void>();

  protected readonly unfolded = signal(false);
  protected readonly long = computed(() => {
    const { text } = this.line().message;
    return text.length > FOLD_CHARACTERS || text.split('\n').length > FOLD_LINES;
  });
}
