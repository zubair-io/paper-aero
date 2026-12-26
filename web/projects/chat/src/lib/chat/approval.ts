import { HttpClient } from '@angular/common/http';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  Injector,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { Places, Problem } from '../core/host';
import { reason } from '../core/reason';
import type { Worker } from '../core/types';

interface Line {
  kind: '' | 'words' | 'added' | 'gone' | 'file' | 'place';
  text: string;
}

/** Something a worker may only do when you say so, with exactly what would happen. */
@Component({
  selector: 'aero-approval',
  templateUrl: './approval.html',
  styleUrl: './approval.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'group', '[attr.aria-label]': '"Asked by " + worker().title', '[hidden]': '!open()' },
})
export class ApprovalCard {
  private readonly http = inject(HttpClient);
  private readonly places = inject(Places);
  private readonly injector = inject(Injector);
  private readonly box = viewChild<ElementRef<HTMLElement>>('box');
  readonly worker = input.required<Worker>();
  /** The one that was answered here, which goes away before the server says so. */
  private readonly answered = signal<string | null>(null);
  protected readonly open = computed(() => {
    const { state, approval } = this.worker();
    return state === 'needs_you' && approval && approval.id !== this.answered() ? approval : null;
  });
  protected readonly shown = signal<{ id: string; lines: Line[] } | null>(null);
  protected readonly problem = signal('');
  private readonly confirming = signal(false);

  protected async look(): Promise<void> {
    const { id } = this.open()!;
    if (this.shown()?.id === id) return this.shown.set(null);
    await this.attempt(async () => {
      const { detail } = await firstValueFrom(this.http.get<{ detail: string }>(this.address(id)));
      this.shown.set({ id, lines: toLines(detail) });
      afterNextRender(
        () => this.box()?.nativeElement.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
        { injector: this.injector },
      );
    });
  }

  protected async say(yes: boolean): Promise<void> {
    const { id, confirm } = this.open()!;
    if (this.confirming()) return;
    await this.attempt(async () => {
      const asked = yes && confirm ? await this.confirmed(id) : {};
      if (!asked) return;
      this.answered.set(id);
      await firstValueFrom(this.http.post(this.address(id), { yes, ...asked }));
    });
    if (this.problem()) this.answered.set(null);
  }

  private async confirmed(approval: string): Promise<{ proof: object } | null> {
    const { confirm } = this.places.host;
    if (!confirm) throw new Problem('Say yes to this where you signed in with your passkey.');
    this.confirming.set(true);
    try {
      const proof = await confirm({ worker: this.worker().id, approval });
      return proof && { proof };
    } finally {
      this.confirming.set(false);
    }
  }

  private async attempt(act: () => Promise<unknown>): Promise<void> {
    this.problem.set('');
    try {
      await act();
    } catch (error) {
      this.problem.set(
        error instanceof Problem ? error.message : reason(error, 'That didn’t get through. Try again.'),
      );
    }
  }

  private address(approval: string): string {
    return this.places.api(`/workers/${this.worker().id}/approvals/${approval}`);
  }
}

function toLines(detail: string): Line[] {
  let inFile = false;
  let inPlace = false;
  return detail.split('\n').flatMap((text): Line[] => {
    if (text.startsWith('diff --git ')) {
      inFile = true;
      inPlace = false;
      return [{ kind: 'file', text: text.slice('diff --git a/'.length).split(' b/')[0]! }];
    }
    if (!inFile) return [{ kind: 'words', text }];
    if (text.startsWith('@@')) inPlace = true;
    // The name is above already, and git's own numbers say nothing here.
    if (!inPlace) return /^(index|---|\+\+\+) /.test(text) ? [] : [{ kind: 'place', text }];
    if (text.startsWith('@@')) return [{ kind: 'place', text }];
    return [{ kind: text.startsWith('+') ? 'added' : text.startsWith('-') ? 'gone' : '', text }];
  });
}
