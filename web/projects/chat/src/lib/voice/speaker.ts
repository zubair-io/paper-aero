/** Something that says sentences aloud, one after the other. */
export interface Speaker {
  /** Calls `finished` once it was said in full, or couldn't be. Never after `hush`. */
  say(sentence: string, finished: () => void): void;
  /** Goes quiet at once and forgets what was waiting. */
  hush(): void;
  pause(): void;
  resume(): void;
}
