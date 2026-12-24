import { HttpClient } from '@angular/common/http';
import { effect, inject, Injectable, Injector, type Signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { Conversation } from './conversation';
import { Places } from './host';

const EVERY_MS = 45_000;
/** An open window nobody touches says nothing about where they are. */
const AWAY_MS = 5 * 60_000;
const SIGNS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove'];

/** Tells the server while someone is looking at the conversation here, so their phone stays silent. */
@Injectable({ providedIn: 'root' })
export class Looking {
  private readonly http = inject(HttpClient);
  private readonly places = inject(Places);
  private readonly conversation = inject(Conversation);
  private touched = 0;
  private readonly injector = inject(Injector);
  private said = '';
  private saidAt = 0;

  private inView: Signal<string[]> | null = null;

  /** `inView` are the conversations on the screen. Returns what ends it. */
  start(inView: Signal<string[]>): () => void {
    this.inView = inView;
    const stop = new AbortController();
    const { signal } = stop;
    const here = () => {
      this.touched = Date.now();
      this.tell();
    };
    const look = () => this.tell();
    SIGNS.forEach((sign) => addEventListener(sign, here, { signal, passive: true }));
    ['focus', 'pageshow'].forEach((event) => addEventListener(event, here, { signal }));
    ['blur', 'pagehide'].forEach((event) => addEventListener(event, look, { signal }));
    document.addEventListener('visibilitychange', () => (document.hidden ? look() : here()), { signal });
    const timer = setInterval(look, EVERY_MS);
    // Going from one conversation to another is said at once.
    const watch = effect(() => (inView(), here()), { injector: this.injector });
    return () => {
      watch.destroy();
      stop.abort();
      clearInterval(timer);
      this.say(false);
    };
  }

  private tell(): void {
    this.say(this.looks());
  }

  private looks(): boolean {
    // On a phone the page in sight is the one in use, even before it's touched.
    const inFront = document.hasFocus() || matchMedia('(pointer: coarse)').matches;
    return !document.hidden && inFront && Date.now() - this.touched < AWAY_MS;
  }

  private say(yes: boolean): void {
    const again = yes && Date.now() - this.saidAt >= EVERY_MS - 1_000;
    const places = yes ? (this.inView?.() ?? []) : [];
    const saying = yes ? `yes ${places.join(' ')}` : '';
    if ((saying === this.said && !again) || !this.places.host.signedIn()) return;
    this.said = saying;
    this.saidAt = Date.now();
    const body = { window: this.conversation.window, yes, places };
    // A lost one makes no difference: without news from here the server stops counting this window.
    void firstValueFrom(this.http.put(this.places.api('/looking'), body)).catch(() => {});
  }
}
