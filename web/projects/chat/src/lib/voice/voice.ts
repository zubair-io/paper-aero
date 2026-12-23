/**
 * Speech for the conversation, supplied by the app around it. The library ships one that runs in the
 * browser (`browserVoice`); an app can pass its own, for example one that uses the device's speech.
 */
export interface Voice {
  /** Opens the microphone and starts listening. Events arrive until `end`. */
  begin(events: VoiceEvents): Promise<void>;
  /** Speaks one sentence, after any still waiting. */
  say(sentence: string): void;
  /** Stops speaking at once and drops whatever was waiting. */
  hush(): void;
  /** Closes the microphone and stops speaking. */
  end(): void;
}

export interface VoiceEvents {
  /** How much of the speech models has arrived, from 0 to 1, while they load. */
  loading(share: number): void;
  /** Listening for real. */
  ready(): void;
  /** Someone started to speak. */
  speechStarted(): void;
  /** They've kept speaking long enough to mean it, not a cough or an "mm". */
  speechHeld(): void;
  /** They stopped, and this is what they said. Empty when it wasn't words. */
  heard(text: string): void;
  /** A sentence has been spoken in full. */
  said(sentence: string): void;
  /** Nothing is left to speak. */
  quiet(): void;
  problem(text: string): void;
}
