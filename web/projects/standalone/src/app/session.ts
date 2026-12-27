import { HttpClient, HttpErrorResponse, type HttpInterceptorFn } from '@angular/common/http';
import { inject, Injectable, signal } from '@angular/core';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { inPhoneApp, Problem } from 'paper-aero-chat';
import { firstValueFrom, tap } from 'rxjs';

const SIGNED_IN = 'paper-aero.signed-in';

@Injectable({ providedIn: 'root' })
export class Session {
  private readonly http = inject(HttpClient);
  /** A device that was signed in opens straight away, so it works before the server answers. */
  readonly state = signal<'checking' | 'in' | 'out'>(localStorage.getItem(SIGNED_IN) ? 'in' : 'checking');
  readonly setUp = signal(true);
  /** Off where only paired phones come in: a passkey doesn't work at that address. */
  readonly passkeys = signal(true);
  /** Paper Aero runs inside its app on this computer, which opens the browser by itself. */
  readonly inApp = signal(false);
  readonly problem = signal<string | null>(null);

  async check(): Promise<void> {
    for (let wait = 1_000; ; wait = Math.min(wait * 2, 30_000)) {
      try {
        const me = await firstValueFrom(
          this.http.get<{ signedIn: boolean; setUp: boolean; passkeys: boolean; inApp?: boolean }>('/api/me'),
        );
        this.setUp.set(me.setUp);
        this.passkeys.set(me.passkeys);
        this.inApp.set(me.inApp === true);
        this.enter(me.signedIn);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  async begin(code: string): Promise<void> {
    const optionsJSON = await this.post('/api/passkey/new', { code });
    const response = await startRegistration({ optionsJSON: optionsJSON as never });
    await this.post('/api/passkey/save', { code, response });
    this.enter(true);
  }

  async signIn(): Promise<void> {
    await this.post('/api/passkey/check', { response: await this.confirm() });
    this.enter(true);
  }

  /** Has the person show their passkey, also when they're signed in already. */
  async confirm(to?: string): Promise<object> {
    const optionsJSON = await this.post('/api/passkey/ask', to ? { for: to } : {});
    return startAuthentication({ optionsJSON: optionsJSON as never });
  }

  /** The same before a change goes in. Null when they stopped, or do it in the browser. */
  async confirmChange({ worker, approval }: { worker: string; approval: string }): Promise<object | null> {
    if (!this.passkeys())
      throw new Problem(
        'Your passkey doesn’t work here. Say yes to this on the computer Paper Aero runs on.',
      );
    if (inPhoneApp) {
      // A passkey doesn't work inside an app, so this opens in Safari.
      window.open(`/work/${worker}`, '_blank');
      throw new Problem('Say yes to it in your browser. If that didn’t open, update this app.');
    }
    try {
      return await this.confirm(approval);
    } catch (error) {
      if (error instanceof Error && error.name === 'NotAllowedError') return null;
      throw error;
    }
  }

  left(): void {
    this.enter(false);
  }

  private enter(signedIn: boolean): void {
    if (signedIn) localStorage.setItem(SIGNED_IN, 'yes');
    else localStorage.removeItem(SIGNED_IN);
    // A passkey doesn't work inside an app, so the app connects again its own way.
    if (!signedIn && inPhoneApp) location.href = 'paperaero://connect';
    this.state.set(signedIn ? 'in' : 'out');
  }

  private post(url: string, body: object): Promise<object> {
    return firstValueFrom(this.http.post<object>(url, body));
  }
}

export const noticeSignedOut: HttpInterceptorFn = (request, next) => {
  const session = inject(Session);
  return next(request).pipe(
    tap({ error: (error) => error instanceof HttpErrorResponse && error.status === 401 && session.left() }),
  );
};
