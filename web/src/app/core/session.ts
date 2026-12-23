import { HttpClient, HttpErrorResponse, type HttpInterceptorFn } from '@angular/common/http';
import { inject, Injectable, signal } from '@angular/core';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { firstValueFrom, tap } from 'rxjs';

const SIGNED_IN = 'paper-aero.signed-in';

@Injectable({ providedIn: 'root' })
export class Session {
  private readonly http = inject(HttpClient);
  /** A device that was signed in opens straight away, so it works before the server answers. */
  readonly state = signal<'checking' | 'in' | 'out'>(localStorage.getItem(SIGNED_IN) ? 'in' : 'checking');
  readonly setUp = signal(true);

  async check(): Promise<void> {
    for (let wait = 1_000; ; wait = Math.min(wait * 2, 30_000)) {
      try {
        const me = await firstValueFrom(this.http.get<{ signedIn: boolean; setUp: boolean }>('/api/me'));
        this.setUp.set(me.setUp);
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
    const optionsJSON = await this.post('/api/passkey/ask', {});
    const response = await startAuthentication({ optionsJSON: optionsJSON as never });
    await this.post('/api/passkey/check', { response });
    this.enter(true);
  }

  left(): void {
    this.enter(false);
  }

  private enter(signedIn: boolean): void {
    if (signedIn) localStorage.setItem(SIGNED_IN, 'yes');
    else localStorage.removeItem(SIGNED_IN);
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

export function reason(error: unknown, otherwise: string): string {
  if (error instanceof HttpErrorResponse && typeof error.error?.error === 'string') return error.error.error;
  return otherwise;
}
