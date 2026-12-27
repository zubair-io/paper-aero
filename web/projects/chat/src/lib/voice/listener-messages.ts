/** What the page tells the listening worker. */
export type ToListener =
  | { type: 'start'; models: string; runtime: string }
  | { type: 'audio'; frame: Float32Array }
  | { type: 'file'; id: number; status: number; bytes?: ArrayBuffer };

/** What the listening worker tells the page. */
export type FromListener =
  | { type: 'fetch'; id: number; url: string }
  | { type: 'arriving'; url: string; loaded: number }
  | { type: 'ready' }
  | { type: 'started' }
  | { type: 'held' }
  | { type: 'passed' }
  | { type: 'hearing'; text: string }
  | { type: 'heard'; text: string }
  | { type: 'problem'; text: string };
