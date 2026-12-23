import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import type { FileInfo } from '../core/types';
import { Picture } from './picture';

const CHARACTERS_A_PAGE = 3_000;

@Component({
  selector: 'aero-file-card',
  imports: [Picture, RouterLink],
  templateUrl: './file-card.html',
  styleUrl: './file-card.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FileCard {
  protected readonly places = inject(Places);
  readonly file = input.required<FileInfo>();
  readonly note = input<string>();
  protected readonly length = computed(() => {
    const { pages, bytes } = this.file();
    const count = pages ?? Math.max(1, Math.round(bytes / CHARACTERS_A_PAGE));
    return `${count} page${count === 1 ? '' : 's'}`;
  });
  protected readonly title = computed(() => this.file().name.replace(/\.(md|txt|pdf)$/i, ''));
}
