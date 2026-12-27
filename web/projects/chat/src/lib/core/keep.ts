import type { InFront } from './types';

/** What this device holds until the server has it. */
export interface Unsent {
  id: string;
  place: string;
  text: string;
  files: string[];
  at: number;
  tz: string;
  /** The question from Chat that this answers. */
  answers?: string;
  /** What was open next to the conversation. */
  inFront?: InFront;
  /** Heard, not typed. A misheard yes must never answer an approval. */
  spoken?: boolean;
  /** The answer this one spoke over, and how much of it had been read out. */
  heard?: { message: string; upTo: number };
}

export interface UnsentFile {
  id: string;
  name: string;
  mime: string;
  blob: Blob;
}

type Shelf = 'messages' | 'files';

const opened = new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open('paper-aero', 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('messages', { keyPath: 'id' });
    request.result.createObjectStore('files', { keyPath: 'id' });
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function on<T>(
  shelf: Shelf,
  mode: IDBTransactionMode,
  act: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await opened;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(shelf, mode, { durability: 'strict' });
    const request = act(transaction.objectStore(shelf));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = transaction.onerror = () => reject(transaction.error);
  });
}

export const keep = {
  message: (message: Unsent) => on('messages', 'readwrite', (s) => s.put(message)),
  messages: async () =>
    ((await on('messages', 'readonly', (s) => s.getAll())) as Unsent[]).sort((a, b) => a.at - b.at),
  dropMessage: (id: string) => on('messages', 'readwrite', (s) => s.delete(id)),
  file: (file: UnsentFile) => on('files', 'readwrite', (s) => s.put(file)),
  heldFile: (id: string) => on('files', 'readonly', (s) => s.get(id)) as Promise<UnsentFile | undefined>,
  dropFile: (id: string) => on('files', 'readwrite', (s) => s.delete(id)),
};
