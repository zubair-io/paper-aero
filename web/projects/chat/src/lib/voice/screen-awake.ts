/** Without it a phone locks its screen in the middle of a talk, and that stops everything. */
export class ScreenAwake {
  private lock: Promise<WakeLockSentinel | void> | null = null;

  start(): void {
    document.addEventListener('visibilitychange', this.ask);
    this.ask();
  }

  stop(): void {
    document.removeEventListener('visibilitychange', this.ask);
    this.letGo();
  }

  /** Browsers drop it when the page is hidden, so it's asked for again each time the page is back. */
  private readonly ask = (): void => {
    if (document.visibilityState !== 'visible') return;
    this.letGo();
    this.lock = navigator.wakeLock?.request('screen').catch(() => undefined) ?? null;
  };

  private letGo(): void {
    void this.lock?.then((lock) => lock?.release());
    this.lock = null;
  }
}
