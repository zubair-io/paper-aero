/**
 * Speech for the conversation, supplied by the app around it. The library ships one that runs in the
 * browser (`browserVoice`); an app can pass its own, for example one that uses the device's speech.
 */
export interface Voice {
  /** Who made the voice, shown with the models. Many licences ask for it. */
  readonly credit?: { text: string; links: { name: string; url: string }[] };
  /** Opens the microphone and starts listening. Events arrive until `end`. */
  begin(events: VoiceEvents): Promise<void>;
  /** Stops waiting for the voice to arrive, and begins with whatever voice there is. */
  beginWithout?(): void;
  /** Speaks one sentence, after any still waiting. */
  say(sentence: string): void;
  /** Stops speaking at once and drops whatever was waiting. */
  hush(): void;
  /**
   * Holds the sentence it's in, for as long as it takes to know whether someone is really cutting in.
   * Left out, it speaks on until that is known.
   */
  pause?(): void;
  /** Goes on where `pause` held it. */
  resume?(): void;
  /** Hears nothing until told otherwise. What was said just before still counts. */
  mute(isMuted: boolean): void;
  /** Closes the microphone and stops speaking. */
  end(): void;
}

export interface VoiceEvents {
  /** How much of the speech models has arrived, from 0 to 1, while they load. */
  loading(share: number): void;
  /** How much of the voice itself has arrived, from 0 to 1. `ready` waits for it, unless told `beginWithout`. */
  voiceArriving(share: number): void;
  /** Listening for real. */
  ready(): void;
  /** Whose voice speaks from here on, in words to show, and why if it isn't the one it should be. */
  speaksAs(text: string): void;
  /** Someone started to speak. */
  speechStarted(): void;
  /** They've kept speaking long enough to mean it, not a cough or an "mm". */
  speechHeld(): void;
  /** It was too short to mean it, and they've gone quiet, but may not be done. */
  speechPassed(): void;
  /** The words so far, while they're still speaking. A voice that only knows them at the end leaves this out. */
  hearing(text: string): void;
  /** They stopped, and this is what they said. Empty when it wasn't words. */
  heard(text: string): void;
  /** A sentence has been spoken in full. */
  said(sentence: string): void;
  /** Nothing is left to speak. */
  quiet(): void;
  problem(text: string): void;
}
