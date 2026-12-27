import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  input,
  viewChild,
} from '@angular/core';
import { Marked } from 'marked';

const marked = new Marked({
  gfm: true,
  renderer: {
    /** A picture's address can carry private words to someone else's server, so pictures stay as links. */
    image({ href, text }) {
      return `<a href="${escape(href)}">${escape(text || href)}</a>`;
    },
    /** Only a fold gets through, for what a worker ran. Everything else is shown as it was typed. */
    html({ text }) {
      const fold = /^\s*<details>\s*<summary>([^<]*)<\/summary>\s*$/.exec(text);
      if (fold) return `<details><summary>${escape(fold[1]!)}</summary>`;
      return /^\s*<\/details>\s*$/.test(text) ? '</details>' : escape(text);
    },
  },
});

function escape(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

@Component({
  selector: 'aero-markdown',
  template: `<div #place class="markdown" [innerHTML]="html()" (click)="open($event)"></div>`,
  styleUrl: './markdown.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Markdown {
  readonly text = input.required<string>();
  protected readonly html = computed(() => marked.parse(this.text(), { async: false }));
  private readonly place = viewChild.required<ElementRef<HTMLElement>>('place');

  constructor() {
    afterRenderEffect(() => {
      this.html();
      this.place().nativeElement.querySelectorAll('blockquote').forEach(addCopy);
    });
  }

  protected open(event: Event): void {
    const link = (event.target as Element).closest('a');
    if (!link) return;
    event.preventDefault();
    if (/^(https?|mailto):$/.test(link.protocol)) window.open(link.href, '_blank', 'noopener,noreferrer');
  }
}

/** A quote is often words to send to somebody. What is written into the page as text can't bring a button of its own. */
function addCopy(quote: HTMLElement): void {
  if (quote.parentElement!.closest('blockquote') || quote.nextElementSibling?.matches('button.copy')) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy';
  button.textContent = 'Copy';
  button.addEventListener('click', async () => {
    const copied = await navigator.clipboard.writeText(quote.innerText.trim()).then(
      () => true,
      () => false,
    );
    button.textContent = copied ? 'Copied' : 'Select the words to copy them';
    setTimeout(() => (button.textContent = 'Copy'), 2_000);
  });
  quote.after(button);
}
