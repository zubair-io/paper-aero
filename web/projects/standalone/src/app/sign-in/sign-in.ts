import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { inPhoneApp, reason } from 'paper-aero-chat';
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
  protected readonly inPhoneApp = inPhoneApp;
  protected readonly busy = signal(false);

  protected async go(code: string): Promise<void> {
    this.busy.set(true);
    this.session.problem.set(null);
    try {
      await (this.session.setUp() ? this.session.signIn() : this.session.begin(code));
    } catch (error) {
      const cancelled = error instanceof Error && error.name === 'NotAllowedError';
      this.session.problem.set(cancelled ? null : reason(error, "That didn't work. Try once more."));
    } finally {
      this.busy.set(false);
    }
  }
}
