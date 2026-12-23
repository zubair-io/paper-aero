export interface FileInfo {
  id: string;
  name: string;
  kind: 'document' | 'photo';
  mime: string;
  bytes: number;
  pages: number | null;
}

export interface Message {
  id: string;
  ord: number;
  rev: number;
  at: number;
  author: 'me' | 'chat';
  text: string;
  state: 'sending' | 'answering' | 'answered' | 'writing' | 'done' | 'stopped' | 'failed' | 'replaced';
  replyTo: string | null;
  subject: string | null;
  error: string | null;
  files: FileInfo[];
}

export interface Draft {
  text: string;
  files: FileInfo[];
  rev: number;
}

export type Update =
  | { type: 'message'; message: Message }
  | { type: 'words'; id: string; from: number; text: string }
  | { type: 'draft'; draft: Draft; device: string }
  | { type: 'now'; rev: number };

export interface Hit {
  message: string;
  ord: number;
  at: number;
  author: 'me' | 'chat';
  file: string | null;
  snippet: string;
}
