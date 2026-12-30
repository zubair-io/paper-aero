import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { type ApplicationConfig, computed, inject, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideRouter } from '@angular/router';
import { browserVoice, PAPER_AERO, type Host } from 'paper-aero-chat';
import { routes } from './app.routes';
import { noticeSignedOut, Session } from './session';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideHttpClient(withInterceptors([noticeSignedOut])),
    provideRouter(routes),
    {
      provide: PAPER_AERO,
      useFactory: (): Host => {
        const session = inject(Session);
        return {
          api: '/api',
          at: '/',
          signedIn: computed(() => session.state() === 'in'),
          lost: () => void session.check(),
          confirm: (asked) => session.confirmChange(asked),
          links: [{ to: '/devices', name: 'Devices' }],
          voice: browserVoice({ runtime: '/voice/', models: '/api/voice/models/' }),
        };
      },
    },
  ],
};
