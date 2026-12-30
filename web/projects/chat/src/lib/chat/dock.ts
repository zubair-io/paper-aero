import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { TurnCard } from './turn';
import type { Turn } from './turns';

/** Above the message box, where there's no room beside the conversation: what needs you, one at a time. */
@Component({
  selector: 'aero-dock',
  imports: [TurnCard],
  templateUrl: './dock.html',
  styleUrl: './dock.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Dock {
  readonly turns = input.required<Turn[]>();
  readonly open = input.required<Turn | undefined>();
  /** Folded away to one line. */
  readonly shut = input.required<boolean>();
  readonly shutChange = output<boolean>();
  readonly choose = output<string>();
  readonly own = output<Turn>();

  protected readonly place = computed(() => this.turns().findIndex(({ id }) => id === this.open()?.id));

  protected step(by: number): void {
    const { length } = this.turns();
    this.choose.emit(this.turns()[(this.place() + by + length) % length]!.id);
  }
}
