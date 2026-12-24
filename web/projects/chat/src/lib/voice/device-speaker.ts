import type { Speaker } from './speaker';

/** Speaks with the voices the browser has on this device, and never with one that sends words elsewhere. */
export class DeviceSpeaker implements Speaker {
  /** Bumped by `hush`, so the ends of cancelled sentences say nothing. */
  private generation = 0;

  constructor(private readonly problem: (text: string) => void) {}

  /**
   * An iPhone only speaks once something was spoken straight from a tap, and stays silent without an
   * error otherwise. The first answer comes long after the tap, so call this before any wait.
   */
  static wake(): void {
    speechSynthesis.speak(new SpeechSynthesisUtterance(''));
  }

  say(sentence: string, finished: () => void): void {
    const generation = this.generation;
    const end = () => {
      if (generation === this.generation) finished();
    };
    const voice = englishVoice();
    if (!voice) {
      // Without a voice of its own the browser may pick one that sends the words to its maker's servers.
      this.problem('This device has no English voice of its own to speak with.');
      queueMicrotask(end);
      return;
    }
    const utterance = new SpeechSynthesisUtterance(sentence);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.onend = end;
    utterance.onerror = ({ error }) => {
      if (generation === this.generation && error !== 'interrupted' && error !== 'canceled') {
        this.problem(`This device couldn’t speak (${error}).`);
      }
      end();
    };
    speechSynthesis.speak(utterance);
  }

  hush(): void {
    this.generation++;
    speechSynthesis.cancel();
    // What is cancelled while paused leaves the browser paused, and then nothing speaks again.
    speechSynthesis.resume();
  }

  pause(): void {
    // On Android pausing ends the sentence, as if it had been said.
    if (!/android/i.test(navigator.userAgent)) speechSynthesis.pause();
  }

  resume(): void {
    speechSynthesis.resume();
  }
}

/** Chrome fills in its list of voices a moment after the page asks for it. */
export function voicesLoaded(): Promise<void> {
  if (speechSynthesis.getVoices().length) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      speechSynthesis.removeEventListener('voiceschanged', done);
      resolve();
    };
    speechSynthesis.addEventListener('voiceschanged', done);
    setTimeout(done, 1500);
  });
}

function englishVoice(): SpeechSynthesisVoice | undefined {
  const voices = speechSynthesis
    .getVoices()
    .filter(({ lang, localService }) => lang.startsWith('en') && localService);
  return voices.find(({ default: isDefault }) => isDefault) ?? voices[0];
}
