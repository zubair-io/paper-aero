import type { Speaker } from './speaker';

/** What choosing between the two needs to know of Eve. */
export interface Eve extends Speaker {
  readonly isTooSlow: boolean;
}

/** Chooses between Eve and the device's own voice, and says which one is heard and why. */
export class WhoseVoice {
  private now: Speaker;
  private eve: Eve | null = null;
  private why = '';
  private told = '';

  constructor(
    private readonly device: Speaker,
    private readonly tell: (text: string) => void,
  ) {
    this.now = device;
  }

  get speaker(): Speaker {
    return this.now;
  }

  /** Call only between two answers, so one voice never starts while the other still speaks. */
  choose(): Speaker {
    this.now = this.eve && !this.eve.isTooSlow ? this.eve : this.device;
    this.say();
    return this.now;
  }

  eveIsHere(eve: Eve, isSpeaking: boolean): void {
    this.eve = eve;
    if (isSpeaking) this.say();
    else this.choose();
  }

  /** `why` is a sentence on what keeps Eve away. */
  withoutEve(why: string): void {
    this.why = why;
    this.eve = null;
    this.now = this.device;
    this.say();
  }

  private say(): void {
    const text =
      this.now === this.eve ? 'Speaking as Eve' : `Speaking with this device’s own voice. ${this.reason()}`;
    if (text === this.told) return;
    this.told = text;
    this.tell(text);
  }

  private reason(): string {
    if (!this.eve) return this.why;
    return this.eve.isTooSlow ? 'Eve is too slow here.' : 'Eve speaks from the next answer.';
  }
}
