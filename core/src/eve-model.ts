/**
 * Makes the file Eve speaks from out of Kyutai's own, as it downloads: the layers that decide what to say
 * next go from 16 to 8 bits a number, and the part that copies voices from a recording is left out. A phone
 * then loads 129 MB instead of 219, and speaks faster. Safetensors in, GGUF out, as `phonon-tts` reads it.
 */

interface Tensor {
  name: string;
  shape: number[];
  from: number;
  to: number;
  shrink: boolean;
}

/** Only copies a voice from a recording, which Eve doesn't need. */
const LEFT_OUT = /^mimi\.(encoder|downsample\.|quantizer\.(?!output_proj))/;
const SHRUNK = /^flow_lm\.transformer\.layers\..*(linear1|linear2|self_attn\.in_proj|self_attn\.out_proj)\.weight$/;
const MOST_HEADER = 1 << 20;
const ALIGN = 32;
/** GGML's Q8_0: 32 numbers as a shared 16-bit scale and a byte each. */
const BLOCK = 32;
const BLOCK_BYTES = 34;
const Q8_0 = 8;
const BF16 = 30;

export function eveModel(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const bytes = new Bytes(source);
  const pieces = convert(bytes);
  return new ReadableStream({
    async pull(out) {
      const { done, value } = await pieces.next();
      if (done) out.close();
      else out.enqueue(value);
    },
    cancel: () => bytes.stop(),
  });
}

async function* convert(bytes: Bytes): AsyncGenerator<Uint8Array> {
  try {
    yield* converted(bytes);
  } finally {
    await bytes.stop();
  }
}

async function* converted(bytes: Bytes): AsyncGenerator<Uint8Array> {
  const headerLength = Number(view(await bytes.take(8)).getBigUint64(0, true));
  if (headerLength > MOST_HEADER) throw new Error('That is not the voice model that was expected.');
  const tensors = wanted(JSON.parse(new TextDecoder().decode(await bytes.take(headerLength))));
  yield ggufHeader(tensors);
  let at = 0;
  for (const { from, to, shrink } of tensors) {
    await bytes.skip(from - at);
    const data = await bytes.take(to - from);
    at = to;
    yield padded(shrink ? shrunk(data) : data);
  }
}

function wanted(header: Record<string, { dtype: string; shape: number[]; data_offsets: [number, number] }>): Tensor[] {
  const tensors = Object.entries(header)
    .filter(([name]) => name !== '__metadata__' && !LEFT_OUT.test(name))
    .map(([name, { dtype, shape, data_offsets: [from, to] }]) => {
      if (dtype !== 'BF16') throw new Error(`The voice model has ${dtype} numbers in ${name}, and BF16 was expected.`);
      return { name, shape, from, to, shrink: SHRUNK.test(name) };
    });
  return tensors.sort((a, b) => a.from - b.from);
}

function ggufHeader(tensors: Tensor[]): Uint8Array {
  const out: Uint8Array[] = [];
  const u32 = (n: number) => out.push(new Uint8Array(Uint32Array.of(n).buffer));
  const u64 = (n: number) => out.push(new Uint8Array(BigUint64Array.of(BigInt(n)).buffer));
  out.push(new TextEncoder().encode('GGUF'));
  u32(3);
  u64(tensors.length);
  u64(0);
  let at = 0;
  for (const { name, shape, from, to, shrink } of tensors) {
    const utf8 = new TextEncoder().encode(name);
    u64(utf8.length);
    out.push(utf8);
    u32(shape.length);
    shape.toReversed().forEach(u64);
    u32(shrink ? Q8_0 : BF16);
    u64(at);
    at += roundUp(shrink ? ((to - from) / 2 / BLOCK) * BLOCK_BYTES : to - from);
  }
  return padded(Buffer.concat(out));
}

function shrunk(bf16: Uint8Array): Uint8Array {
  // A BF16 number is the upper half of a 32-bit one.
  const wide = new Uint32Array(bf16.length / 2);
  const half = view(bf16);
  for (let i = 0; i < wide.length; i++) wide[i] = half.getUint16(i * 2, true) << 16;
  const numbers = new Float32Array(wide.buffer);
  const out = new Uint8Array((numbers.length / BLOCK) * BLOCK_BYTES);
  const scales = view(out);
  const steps = new Int8Array(out.buffer);
  // Plain loops: there are 75 million numbers, and a home may be a small computer.
  for (let from = 0, at = 0; from < numbers.length; from += BLOCK, at += BLOCK_BYTES) {
    let most = 0;
    for (let i = from; i < from + BLOCK; i++) most = Math.max(most, Math.abs(numbers[i]!));
    const scale = Math.fround(most / 127);
    const inverse = scale ? Math.fround(1 / scale) : 0;
    scales.setFloat16(at, scale, true);
    for (let i = 0; i < BLOCK; i++) {
      const step = Math.fround(numbers[from + i]! * inverse);
      steps[at + 2 + i] = step < 0 ? -Math.round(-step) : Math.round(step);
    }
  }
  return out;
}

const roundUp = (length: number) => Math.ceil(length / ALIGN) * ALIGN;
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function padded(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(roundUp(bytes.length));
  out.set(bytes);
  return out;
}

/** Reads a download piece by piece, so a small server never holds all of it. */
class Bytes {
  private readonly reader;
  private rest: Uint8Array = new Uint8Array();

  constructor(source: ReadableStream<Uint8Array>) {
    this.reader = source.getReader();
  }

  async take(length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    await this.read(length, (piece, at) => out.set(piece, at));
    return out;
  }

  skip(length: number): Promise<void> {
    return this.read(length, () => {});
  }

  /** Ends the download, however much of it has come in. */
  stop(): Promise<void> {
    return this.reader.cancel();
  }

  private async read(length: number, use: (piece: Uint8Array, at: number) => void): Promise<void> {
    for (let at = 0; at < length; ) {
      if (!this.rest.length) {
        const { done, value } = await this.reader.read();
        if (done) throw new Error('The voice model stopped arriving halfway.');
        this.rest = value;
      }
      const piece = this.rest.subarray(0, length - at);
      use(piece, at);
      this.rest = this.rest.subarray(piece.length);
      at += piece.length;
    }
  }
}
