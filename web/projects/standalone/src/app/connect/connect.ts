import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { reason } from 'paper-aero-chat';
import { firstValueFrom } from 'rxjs';

const BACK = /^(paperaero:\/\/pair|http:\/\/127\.0\.0\.1:\d{1,5}\/pair)$/;

/** An app sent the person here to be let in. See CONNECTING.md. */
@Component({
  selector: 'app-connect',
  templateUrl: './connect.html',
  styleUrl: '../sign-in/sign-in.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'paper-aero' },
})
export class Connect {
  private readonly http = inject(HttpClient);
  private readonly asked = inject(ActivatedRoute).snapshot.queryParamMap;
  private readonly back = this.asked.get('back') ?? '';
  private readonly challenge = this.asked.get('challenge') ?? '';
  protected readonly name = this.asked.get('name')?.trim().slice(0, 80) || 'An app';
  protected readonly isKnown = BACK.test(this.back) && /^[\w-]{43}$/.test(this.challenge);
  protected readonly answered = signal(false);
  protected readonly problem = signal<string | null>(null);

  protected async letIn(): Promise<void> {
    this.answered.set(true);
    this.problem.set(null);
    try {
      const { challenge } = this;
      const { code } = await firstValueFrom(this.http.post<{ code: string }>('/api/connect', { challenge }));
      this.answer({ home: location.origin, code });
    } catch (error) {
      this.problem.set(reason(error, "That didn't work. Try once more."));
      this.answered.set(false);
    }
  }

  protected refuse(): void {
    this.answered.set(true);
    this.answer({ error: 'denied' });
  }

  private answer(words: Record<string, string>): void {
    location.href = `${this.back}?${new URLSearchParams({ ...words, state: this.asked.get('state') ?? '' })}`;
  }
}
