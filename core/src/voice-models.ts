import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eveModel } from './eve-model.ts';

/**
 * The speech models the browser runs, at revisions that were checked. Each file is fetched from Hugging
 * Face the first time a browser asks for it and kept in the home's folder, so the app only ever loads them
 * from its own address and a changed upload can't reach anyone. Browsers keep them by an address without the
 * revision: when one changes here, change the names of the stores in `kept-files.ts` and `eve-files.ts` too,
 * and `env.cacheKey` in `listen.worker.ts`.
 */
export const VOICE_MODELS: Readonly<Record<string, { revision: string; files: readonly string[] }>> = {
  'onnx-community/moonshine-base-ONNX': {
    revision: 'b1e9b6aae3c3c7298f10c3798393fdf38e8fbbad',
    files: [
      'config.json',
      'generation_config.json',
      'preprocessor_config.json',
      'tokenizer.json',
      'tokenizer_config.json',
      'onnx/encoder_model_quantized.onnx',
      'onnx/decoder_model_merged_quantized.onnx',
    ],
  },
  'pipecat-ai/smart-turn-v3': {
    revision: 'f766f81d3cfdf7737ac64aad813d91bbfd56bf93',
    files: ['smart-turn-v3.2-cpu.onnx'],
  },
  'onnx-community/silero-vad': {
    revision: 'e71cae966052b992a7eca6b17738916ce0eca4ec',
    files: ['onnx/model.onnx'],
  },
  // Eve, the voice. See CREDITS.md for who made it and the licence.
  'kyutai/pocket-tts-without-voice-cloning': {
    revision: 'a7056f505a4a8ca72d8b5fb1440071d6f1a35739',
    files: [
      'languages/english_2026-10/model.gguf',
      'languages/english_2026-10/tokenizer.json',
      'languages/english_2026-10/embeddings/eve.safetensors',
    ],
  },
};

/** Made here, from the file next to it on Hugging Face. */
const MADE = { name: /model\.gguf$/, from: 'model.safetensors', make: eveModel };

const MOST_WAIT_S = 10;
const MOST_TRIES = 4;
const TYPES: Readonly<Record<string, string>> = {
  json: 'application/json',
  onnx: 'application/octet-stream',
};

export class VoiceModels {
  private readonly arriving = new Map<string, Promise<void>>();

  constructor(
    private readonly folder: string,
    private readonly download: typeof fetch = fetch,
    /** For tests: how much of a wait to sit through. */
    private readonly patience = 1,
  ) {}

  /** A file of an allowed model, by its path below `voice/models/`, or null for anything else. */
  async file(path: string, range: string | null = null): Promise<Response | null> {
    const found = Object.entries(VOICE_MODELS).find(([repo]) => path.startsWith(`${repo}/`));
    if (!found) return null;
    const [repo, { revision, files }] = found;
    const name = path.slice(repo.length + 1);
    if (!files.includes(name)) return null;
    const kept = join(this.folder, 'voice-models', repo, revision, name);
    if (!(await Bun.file(kept).exists()))
      await this.fetchOnce(kept, `https://huggingface.co/${repo}/resolve/${revision}/${name}`);
    const headers = {
      'content-type': TYPES[name.split('.').pop()!] ?? 'application/octet-stream',
      'cache-control': 'private, max-age=31536000, immutable',
      etag: `"${revision}"`,
    };
    const whole = Bun.file(kept);
    const piece = pieceOf(range, whole.size);
    if (!piece) return new Response(whole, { headers });
    const { from, to } = piece;
    return new Response(await whole.slice(from, to).arrayBuffer(), {
      status: 206,
      headers: { ...headers, 'content-range': `bytes ${from}-${to - 1}/${whole.size}` },
    });
  }

  private fetchOnce(kept: string, url: string): Promise<void> {
    const already = this.arriving.get(kept);
    if (already) return already;
    const arriving = this.fetch(kept, url).finally(() => this.arriving.delete(kept));
    this.arriving.set(kept, arriving);
    return arriving;
  }

  private async fetch(kept: string, url: string): Promise<void> {
    const isMade = MADE.name.test(url);
    const response = await this.downloadPatiently(isMade ? url.replace(MADE.name, MADE.from) : url);
    if (!response.ok) throw new Error(`Hugging Face answered ${response.status} for ${url}`);
    mkdirSync(dirname(kept), { recursive: true, mode: 0o700 });
    const partial = `${kept}.${crypto.randomUUID()}.part`;
    try {
      await Bun.write(partial, isMade ? new Response(MADE.make(response.body!)) : response);
      renameSync(partial, kept);
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
  }

  /** Hugging Face turns away bursts of requests, and a browser loading a model asks for several files at once. */
  private async downloadPatiently(url: string): Promise<Response> {
    for (let tries = 1; ; tries++) {
      const response = await this.download(url, { redirect: 'follow' });
      if (tries === MOST_TRIES || (response.status !== 429 && response.status < 500)) return response;
      const wait = Math.min(Number(response.headers.get('retry-after')) || 2 ** tries, MOST_WAIT_S);
      await Bun.sleep(wait * 1000 * this.patience);
    }
  }
}

/** A phone asks for a big file in pieces, so it can go on where it was cut off. Anything unclear gets the whole file. */
function pieceOf(range: string | null, size: number): { from: number; to: number } | null {
  const asked = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
  if (!asked) return null;
  const [from, to] = [Number(asked[1]), Math.min(Number(asked[2]) + 1, size)];
  return from < to ? { from, to } : null;
}
