import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { Marked } from 'marked';

const marked = new Marked({
  gfm: true,
  renderer: {
    /** A picture's address can carry private words to someone else's server, so pictures stay as links. */
    image({ href, text }) {
      return `<a href="${escape(href)}">${escape(text || href)}</a>`;
    },
    html({ text }) {
      return escape(text);
    },
  },
});

function escape(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

@Component({
  selector: 'aero-markdown',
  template: `<div class="markdown" [innerHTML]="html()" (click)="open($event)"></div>`,
  styleUrl: './markdown.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Markdown {
  readonly text = input.required<string>();
  protected readonly html = computed(() => marked.parse(this.text(), { async: false }));

  protected open(event: Event): void {
    const link = (event.target as Element).closest('a');
    if (!link) return;
    event.preventDefault();
    if (/^(https?|mailto):$/.test(link.protocol)) window.open(link.href, '_blank', 'noopener,noreferrer');
  }
}
