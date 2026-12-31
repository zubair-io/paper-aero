import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import { describePhoto } from '../core/taken';
import type { Message } from '../core/types';
import { PhotoRows } from './photo-rows';
import { Picture } from './picture';
import { ratioOf } from './rows';

const MOST_IN_ANSWER = 6;
/** How tall a photo gets when it's the only one. */
const TALLEST = 300;

/** The photos under an answer: one large, or the first few in rows with the rest a press away. */
@Component({
  selector: 'aero-shown',
  imports: [PhotoRows, Picture, RouterLink],
  templateUrl: './shown.html',
  styleUrl: './shown.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Shown {
  readonly message = input.required<Message>();
  readonly from = input('');
  protected readonly places = inject(Places);
  protected readonly describe = describePhoto;
  protected readonly all = computed(() => this.message().pictures ?? []);
  protected readonly first = computed(() => this.all().slice(0, MOST_IN_ANSWER));
  protected readonly only = computed(() => {
    const [photo, second] = this.all();
    if (!photo || second) return null;
    const ratio = ratioOf(photo);
    return { photo, ratio, width: TALLEST * ratio };
  });
  protected readonly query = computed(() => ({
    of: this.message().id,
    ...(this.from() ? { from: this.from() } : {}),
  }));
}
