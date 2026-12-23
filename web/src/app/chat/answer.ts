import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { splitLead, type Line } from './lines';
import { Markdown } from './markdown';

@Component({
  selector: 'app-answer',
  imports: [Markdown],
  templateUrl: './answer.html',
  styleUrl: './answer.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.newest]': 'line().newest' },
})
export class Answer {
  readonly line = input.required<Line>();
  readonly jump = output<string>();

  protected readonly parts = computed(() => {
    const { message, newest } = this.line();
    return newest ? splitLead(message.text) : { lead: '', rest: message.text };
  });
  protected readonly about = computed(() => {
    const { about } = this.line();
    return about && (about.text.trim() || about.files[0]?.name || 'your photo');
  });
}
