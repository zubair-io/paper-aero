import { afterEach, describe, expect, test } from 'bun:test';
import { eveModel } from '../src/eve-model.ts';
import { openHome } from '../src/home.ts';
import { cleanUp, folder } from './help.ts';

const device = { id: 'phone', mayConnect: false };

function withDownloads(answer: (url: string) => Response) {
  const asked: string[] = [];
  const download = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    return answer(url);
  }) as typeof fetch;
  const home = openHome({ folder: folder(), download });
  const get = (path: string) => home.handle(new Request(`http://home${path}`), path, device);
  return { home, asked, get };
}

afterEach(cleanUp);

describe('speech models', () => {
  test('fetches an allowed file once, at its pinned revision, then serves the kept copy', async () => {
    const { home, asked, get } = withDownloads(() => new Response('{"model_type":"moonshine"}'));
    const path = '/voice/models/onnx-community/moonshine-base-ONNX/config.json';
    const [first, second] = await Promise.all([get(path), get(path)]);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ model_type: 'moonshine' });
    expect(await second.json()).toEqual({ model_type: 'moonshine' });
    expect((await get(path)).headers.get('cache-control')).toContain('immutable');
    expect(asked).toEqual([
      'https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/b1e9b6aae3c3c7298f10c3798393fdf38e8fbbad/config.json',
    ]);
    home.close();
  });

  test('hands out a file in pieces, for a phone that goes on where it was cut off', async () => {
    const { home } = withDownloads(() => new Response('0123456789'));
    const path = '/voice/models/onnx-community/silero-vad/onnx/model.onnx';
    const ask = (range: string) => home.handle(new Request(`http://home${path}`, { headers: { range } }), path, device);
    const middle = await ask('bytes=4-6');
    expect([middle.status, middle.headers.get('content-range'), await middle.text()]).toEqual([206, 'bytes 4-6/10', '456']);
    expect(middle.headers.get('etag')).toBe('"e71cae966052b992a7eca6b17738916ce0eca4ec"');
    const last = await ask('bytes=8-15');
    expect([last.headers.get('content-range'), await last.text()]).toEqual(['bytes 8-9/10', '89']);
    for (const unclear of ['bytes=20-30', 'bytes=-3', 'nonsense']) {
      const whole = await ask(unclear);
      expect([whole.status, await whole.text()]).toEqual([200, '0123456789']);
    }
    home.close();
  });

  test('refuses anything off the list without asking Hugging Face', async () => {
    const { home, asked, get } = withDownloads(() => new Response('x'));
    for (const path of [
      '/voice/models/onnx-community/moonshine-base-ONNX/onnx/encoder_model.onnx',
      '/voice/models/someone/else/config.json',
      '/voice/models/onnx-community/silero-vad/../moonshine-base-ONNX/config.json',
      '/voice/models/onnx-community/silero-vad/onnx/model.onnx/../../config.json',
    ]) {
      expect((await get(path)).status).toBe(404);
    }
    expect(asked).toEqual([]);
    home.close();
  });

  test('a busy Hugging Face is asked again until it answers', async () => {
    let busy = 3;
    const { home, asked, get } = withDownloads(() =>
      busy-- > 0 ? new Response('slow down', { status: 429 }) : new Response('vad'),
    );
    const response = await get('/voice/models/onnx-community/silero-vad/onnx/model.onnx');
    expect(await response.text()).toBe('vad');
    expect(asked).toHaveLength(4);
    home.close();
  });

  test('a failed download is a 502 and keeps nothing, so the next ask tries again', async () => {
    let fail = true;
    const { home, asked, get } = withDownloads(() =>
      fail ? new Response('gone', { status: 404 }) : new Response('vad'),
    );
    const path = '/voice/models/onnx-community/silero-vad/onnx/model.onnx';
    expect((await get(path)).status).toBe(502);
    fail = false;
    const again = await get(path);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe('vad');
    expect(asked).toHaveLength(2);
    home.close();
  });

  test('makes the voice model smaller while it arrives, and keeps that', async () => {
    const numbers = Array.from({ length: 64 }, (_, i) => (i % 2 ? -1 : 1) * (i < 32 ? 1 : 0.5));
    const bf16 = new Uint8Array(new Uint16Array(new Uint32Array(new Float32Array(numbers).buffer).map((n) => n >>> 16)).buffer);
    const tensor = (at: number, shape: number[]) => ({ dtype: 'BF16', shape, data_offsets: [at, at + 128] });
    const header = new TextEncoder().encode(
      JSON.stringify({
        'mimi.encoder.weight': tensor(0, [64]),
        'flow_lm.transformer.layers.0.linear1.weight': tensor(128, [2, 32]),
        'flow_lm.bos_emb': tensor(256, [64]),
      }),
    );
    const size = new Uint8Array(BigUint64Array.of(BigInt(header.length)).buffer);
    const { home, asked, get } = withDownloads(() => new Response(new Blob([size, header, bf16, bf16, bf16])));
    const path = '/voice/models/kyutai/pocket-tts-without-voice-cloning/languages/english_2026-10/model.gguf';
    const made = Buffer.from(await (await get(path)).arrayBuffer());
    expect(asked).toHaveLength(1);
    expect(asked[0]).toEndWith('/languages/english_2026-10/model.safetensors');
    expect(made.toString('utf8', 0, 4)).toBe('GGUF');
    expect(made.includes('mimi.encoder')).toBe(false);
    // Two blocks of a scale and 32 steps, filled up to 96 bytes, then the numbers that stay as they were.
    const [shrunk, kept] = [made.subarray(-224, -128), made.subarray(-128)];
    expect([...shrunk.subarray(2, 6)]).toEqual([127, 129, 127, 129]);
    expect(new DataView(shrunk.buffer, shrunk.byteOffset).getFloat16(34, true)).toBeCloseTo(0.5 / 127, 5);
    expect([...kept]).toEqual([...bf16]);
    home.close();
  });

  test('a voice model that can’t be kept stops downloading', async () => {
    let isStopped = false;
    const download = new ReadableStream<Uint8Array>({ cancel: () => void (isStopped = true) });
    const made = eveModel(download).getReader();
    const first = made.read();
    await made.cancel();
    await first;
    expect(isStopped).toBe(true);
  });

  test('a voice model that stops arriving halfway is asked for again', async () => {
    const { home, asked, get } = withDownloads(() => new Response(new Uint8Array(4)));
    const path = '/voice/models/kyutai/pocket-tts-without-voice-cloning/languages/english_2026-10/model.gguf';
    expect((await get(path)).status).toBe(502);
    expect((await get(path)).status).toBe(502);
    expect(asked).toHaveLength(2);
    home.close();
  });
});
