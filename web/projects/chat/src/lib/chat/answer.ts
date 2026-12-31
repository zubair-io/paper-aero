import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  output,
} from '@angular/core';
import { followReading } from '../voice/reading';
import { Talking } from '../voice/talking';
import { Fork } from './fork';
import type { Line } from './lines';
import { LiveCard } from './live-card';
import { Markdown } from './markdown';
import { Shown } from './shown';

@Component({
  selector: 'aero-answer',
  imports: [Fork, LiveCard, Markdown, Shown],
  templateUrl: './answer.html',
  styleUrl: './answer.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Answer {
  readonly line = input.required<Line>();
  readonly jump = output<string>();
  private readonly talking = inject(Talking);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  /** What made it speak, when that wasn't a question. */
  protected readonly why = computed(() => {
    const { because, worker, subject } = this.line().message;
    return because ? `from ${because}` : worker && subject ? `on ${subject}` : '';
  });
  protected readonly about = computed(() => {
    const { about } = this.line();
    return about && (about.text.trim() || about.files[0]?.name || 'your photo');
  });
  private readonly reading = computed(() => this.talking.state().read[this.line().id]);

  constructor() {
    afterRenderEffect((onCleanup) => {
      this.line();
      const reading = this.reading();
      if (!reading || reading.state === 'done') return;
      const { sentence, forget } = followReading(this.element.querySelector('.says'), reading.begun);
      onCleanup(forget);
      if (reading.state === 'cut') return;
      this.talking.sentence.set(sentence);
      onCleanup(() => this.talking.sentence.update((now) => (now === sentence ? null : now)));
    });
  }
}
