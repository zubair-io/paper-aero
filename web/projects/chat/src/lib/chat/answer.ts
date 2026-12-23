import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { ApprovalCard } from './approval';
import { Fork } from './fork';
import { splitLead, type Line } from './lines';
import { Markdown } from './markdown';
import { Replies } from './replies';

@Component({
  selector: 'aero-answer',
  imports: [ApprovalCard, Fork, Markdown, Replies],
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
    return newest ? splitLead(message.text, message.state !== 'writing') : { lead: '', rest: message.text };
  });
  protected readonly about = computed(() => {
    const { about } = this.line();
    return about && (about.text.trim() || about.files[0]?.name || 'your photo');
  });
}
