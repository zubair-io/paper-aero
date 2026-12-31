import { NgTemplateOutlet } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  effect,
  type ElementRef,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { describeTime } from '../chat/lines';
import { Places } from '../core/host';
import { MAIN, type Hit } from '../core/types';
import { Close } from './close';

interface Found extends Hit {
  when: string;
  to: string[];
  parts: { text: string; match: boolean }[];
}

@Component({
  selector: 'aero-search',
  imports: [Close, NgTemplateOutlet, RouterLink],
  templateUrl: './search.html',
  styleUrl: './search.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Search {
  private readonly http = inject(HttpClient);
  protected readonly places = inject(Places);
  private readonly router = inject(Router);
  private readonly box = viewChild.required<ElementRef<HTMLInputElement>>('box');
  readonly words = input<string>();
  protected readonly found = signal<{ hits: Found[]; near: Found[] } | null>(null);
  protected readonly failed = signal(false);
  private typing: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    effect(() => void this.look(this.words()?.trim() ?? ''));
    afterNextRender(() => this.box().nativeElement.focus());
  }

  protected typed(words: string): void {
    clearTimeout(this.typing);
    this.typing = setTimeout(
      () =>
        void this.router.navigate(this.places.to('search'), {
          queryParams: { words: words || null },
          replaceUrl: true,
        }),
      150,
    );
  }

  private async look(words: string): Promise<void> {
    if (!words) return this.found.set(null);
    try {
      const { hits, near = [] } = await firstValueFrom(
        this.http.get<{ hits: Hit[]; near?: Hit[] }>(this.places.api('/search'), {
          params: { words },
        }),
      );
      if (words !== this.words()?.trim()) return;
      this.failed.set(false);
      this.found.set({ hits: hits.map(this.describe), near: near.map(this.describe) });
    } catch {
      this.failed.set(true);
    }
  }

  private readonly describe = (hit: Hit): Found => ({
    ...hit,
    to: hit.place === MAIN ? this.places.to() : this.places.to('work', hit.place),
    when: describeTime(new Date(hit.at), new Date()),
    parts: split(hit.snippet),
  });
}

function split(snippet: string): Found['parts'] {
  return snippet
    .replace(/\*\*|__|`|(^|\s)#{1,6}(?=\s)/g, '')
    .split(/(\u0002[^\u0003]*\u0003)/)
    .filter(Boolean)
    .map((text) => ({ text: text.replace(/[\u0002\u0003]/g, ''), match: text.startsWith('\u0002') }));
}
