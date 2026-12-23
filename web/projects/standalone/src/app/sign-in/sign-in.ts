import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { reason } from 'paper-aero-chat';
import { Session } from '../session';

@Component({
  selector: 'app-sign-in',
  templateUrl: './sign-in.html',
  styleUrl: './sign-in.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'paper-aero' },
})
export class SignIn {
  protected readonly session = inject(Session);
  protected readonly busy = signal(false);
  protected readonly problem = signal<string | null>(null);

  protected async go(code: string): Promise<void> {
    this.busy.set(true);
    this.problem.set(null);
    try {
      await (this.session.setUp() ? this.session.signIn() : this.session.begin(code));
    } catch (error) {
      const cancelled = error instanceof Error && error.name === 'NotAllowedError';
      this.problem.set(cancelled ? null : reason(error, "That didn't work. Try once more."));
    } finally {
      this.busy.set(false);
    }
  }
}
