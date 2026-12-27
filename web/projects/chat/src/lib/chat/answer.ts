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
import { ApprovalCard } from './approval';
import { Fork } from './fork';
import { splitLead, type Line } from './lines';
import { LiveCard } from './live-card';
import { Markdown } from './markdown';
import { Replies } from './replies';

@Component({
  selector: 'aero-answer',
  imports: [ApprovalCard, Fork, LiveCard, Markdown, Replies],
  templateUrl: './answer.html',
  styleUrl: './answer.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.newest]': 'line().newest' },
})
export class Answer {
  readonly line = input.required<Line>();
  readonly jump = output<string>();
  private readonly talking = inject(Talking);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly parts = computed(() => {
    const { message, newest } = this.line();
    return newest ? splitLead(message.text, message.state !== 'writing') : { lead: '', rest: message.text };
  });
  protected readonly about = computed(() => {
    const { about } = this.line();
    return about && (about.text.trim() || about.files[0]?.name || 'your photo');
  });
  private readonly reading = computed(() => this.talking.state().read[this.line().id]);

  constructor() {
    afterRenderEffect((onCleanup) => {
      this.parts();
      const reading = this.reading();
      if (!reading || reading.state === 'done') return;
      const [lead = null, rest = null] = ['.lead', '.rest'].map((part) => this.element.querySelector(part));
      const { sentence, forget } = followReading(lead, rest, reading.begun);
      onCleanup(forget);
      if (reading.state === 'cut') return;
      this.talking.sentence.set(sentence);
      onCleanup(() => this.talking.sentence.update((now) => (now === sentence ? null : now)));
    });
  }
}
