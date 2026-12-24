/** What the page tells the worker that is Eve. */
export type ToEve =
  | {
      type: 'load';
      runtime: string;
      model: ArrayBuffer;
      tokenizer: ArrayBuffer;
      voice: ArrayBuffer;
    }
  | { type: 'say'; id: number; sentence: string }
  /** Drops what it's saying and what is waiting. */
  | { type: 'hush' };

/** What Eve tells the page. */
export type FromEve =
  | { type: 'ready' }
  | { type: 'sound'; id: number; samples: Float32Array<ArrayBuffer> }
  /** All of a sentence has been sent, and how long that took. */
  | { type: 'said'; id: number; ms: number }
  | { type: 'problem'; text: string };
