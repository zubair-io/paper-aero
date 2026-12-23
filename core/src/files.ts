import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractText, getDocumentProxy } from 'unpdf';
import type { FileInfo, Store } from './store.ts';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const PHOTOS = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const TEXT_NAMES = /\.(md|markdown|txt|csv|tsv|json|ya?ml|xml|html?|log|ts|js|rs|swift|py|kt|css|scss|sh|toml|sql)$/i;

export class UnreadableFile extends Error {}

export class FileStore {
  private readonly folder: string;

  constructor(dataFolder: string) {
    this.folder = join(dataFolder, 'files');
    mkdirSync(this.folder, { recursive: true });
  }

  async add(store: Store, id: string, name: string, mime: string, bytes: Uint8Array): Promise<FileInfo> {
    const known = store.file(id);
    if (known) {
      const { text: _, ...info } = known;
      return info;
    }
    const read = await readFile(name, mime, bytes);
    await Bun.write(join(this.folder, id), bytes);
    return store.addFile({ id, name, bytes: bytes.length, ...read });
  }

  blob(id: string): Bun.BunFile {
    return Bun.file(join(this.folder, id));
  }

  dataUrl(id: string, mime: string): string {
    return `data:${mime};base64,${readFileSync(join(this.folder, id)).toString('base64')}`;
  }
}

async function readFile(
  name: string,
  mime: string,
  bytes: Uint8Array,
): Promise<{ kind: FileInfo['kind']; mime: string; pages: number | null; text: string }> {
  if (PHOTOS.has(mime)) return { kind: 'photo', mime, pages: null, text: '' };
  if (mime === 'application/pdf' || /\.pdf$/i.test(name)) {
    const { text, totalPages } = await readPdf(bytes);
    if (!text.trim()) throw new UnreadableFile(`I can't find any text in ${name}. It may be a scan.`);
    return { kind: 'document', mime: 'application/pdf', pages: totalPages, text };
  }
  if (mime.startsWith('text/') || mime === 'application/json' || TEXT_NAMES.test(name)) {
    const text = decodeText(bytes);
    if (text === null) throw new UnreadableFile(`${name} isn't plain text.`);
    return { kind: 'document', mime: 'text/plain', pages: null, text };
  }
  throw new UnreadableFile(`I can't read ${name} yet. Photos, PDFs and text files work.`);
}

async function readPdf(bytes: Uint8Array): Promise<{ text: string; totalPages: number }> {
  try {
    const pdf = await getDocumentProxy(bytes.slice());
    const { text, totalPages } = await extractText(pdf, { mergePages: false });
    return { text: text.join('\n\n'), totalPages };
  } catch (error) {
    console.error('PDF failed:', error);
    throw new UnreadableFile("I couldn't open that PDF. It may be damaged or locked.");
  }
}

function decodeText(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}
