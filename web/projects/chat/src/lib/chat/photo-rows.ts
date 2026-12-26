import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import { describePhoto } from '../core/taken';
import type { Picture as Photo } from '../core/types';
import { Picture } from './picture';
import { toRows } from './rows';

/** Photos in rows, each one whole. Pressing one opens it. */
@Component({
  selector: 'aero-photo-rows',
  imports: [Picture, RouterLink],
  templateUrl: './photo-rows.html',
  styleUrl: './photo-rows.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PhotoRows {
  readonly photos = input.required<Photo[]>();
  /** The answer they're under. */
  readonly of = input.required<string>();
  /** The page to go back to, as `photos/` and its id. Empty for the conversation. */
  readonly from = input('');
  protected readonly places = inject(Places);
  protected readonly describe = describePhoto;
  private readonly width = signal(0);
  protected readonly rows = computed(() =>
    this.width() ? toRows(this.photos(), this.width(), this.width() > 600 ? 210 : 150) : [],
  );
  protected readonly query = computed(() => ({
    of: this.of(),
    ...(this.from() ? { from: this.from() } : {}),
  }));

  constructor() {
    const element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const sizes = new ResizeObserver(([entry]) => this.width.set(Math.round(entry!.contentRect.width)));
    afterNextRender(() => {
      this.width.set(element.clientWidth);
      sizes.observe(element);
    });
    inject(DestroyRef).onDestroy(() => sizes.disconnect());
  }
}
