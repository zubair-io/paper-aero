/// <reference lib="webworker" />
import start, { Model } from 'phonon-tts/raw';
import type { FromEve, ToEve } from './eve-messages';
import { keptProgram } from './kept-files';

/** Describes the model to `phonon-tts`, from Kyutai's `english_2026-10.yaml`. */
const EVE_CONFIG = {
  flow_lm: {
    d_model: 1024,
    num_heads: 16,
    num_layers: 6,
    dim_feedforward: 4096,
    max_period: 10000,
    n_bins: 4000,
    lut_dim: 1024,
    flow_dim: 512,
    flow_depth: 6,
    ldim: 32,
  },
  mimi: {
    channels: 1,
    sample_rate: 24000,
    frame_rate: 12.5,
    dimension: 512,
    quantizer_dimension: 32,
    quantizer_output_dimension: 512,
    n_filters: 64,
    n_residual_layers: 1,
    ratios: [6, 5, 4],
    kernel_size: 7,
    last_kernel_size: 3,
    residual_kernel_size: 3,
    dilation_base: 2,
    compress: 2,
    transformer_d_model: 512,
    transformer_num_heads: 8,
    transformer_num_layers: 2,
    transformer_layer_scale: 0.01,
    transformer_context: 250,
    transformer_max_period: 10000,
    transformer_dim_feedforward: 2048,
  },
  lsd_decode_steps: 1,
  eos_threshold: -4,
  model_id: null,
};

const TEMPERATURE = 0.3;
/** The same words always sound the same. */
const SEED = 4242424242424242n;

const scope = self as unknown as DedicatedWorkerGlobalScope;
let model: Model | null = null;
let voice = 0;
let waiting: { id: number; sentence: string }[] = [];
let isSpeaking = false;
/** Bumped by `hush`, which has to work in the middle of a sentence. */
let generation = 0;

function post(message: FromEve, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

/** Lets messages in between two pieces of sound. `setTimeout` would add 4 ms to each. */
const turns = new MessageChannel();
const nextTurn = () =>
  new Promise<void>((resolve) => {
    turns.port1.onmessage = () => resolve();
    turns.port2.postMessage(null);
  });

async function load(message: Extract<ToEve, { type: 'load' }>): Promise<void> {
  await start({ module_or_path: await keptProgram(`${message.runtime}phonon_tts_simd_bg.wasm`) });
  const config = new TextEncoder().encode(JSON.stringify(EVE_CONFIG));
  const [weights, tokenizer] = [new Uint8Array(message.model), new Uint8Array(message.tokenizer)];
  model = await Model.load(weights, tokenizer, config, 'q8', 'en', 'default', [], 'cpu');
  voice = model.add_voice(new Uint8Array(message.voice));
  await model.flush();
  // The first sentence is slow, so it's one nobody hears.
  for await (const _ of sound('Ready.'));
  post({ type: 'ready' });
}

async function* sound(sentence: string): AsyncGenerator<Float32Array<ArrayBuffer>> {
  model!.start_generation(voice, sentence, TEMPERATURE, SEED);
  try {
    while (model!.next_chunk() !== undefined) {
      for (;;) {
        const samples: Float32Array<ArrayBuffer> | undefined = await model!.generation_step();
        if (!samples) break;
        yield samples;
      }
    }
  } finally {
    model!.stop_generation();
  }
}

async function speak(): Promise<void> {
  if (isSpeaking) return;
  isSpeaking = true;
  try {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const { id, sentence } = next;
      const mine = generation;
      const began = performance.now();
      for await (const samples of sound(sentence)) {
        if (mine !== generation) break;
        post({ type: 'sound', id, samples }, [samples.buffer]);
        await nextTurn();
      }
      if (mine === generation) post({ type: 'said', id, ms: performance.now() - began });
    }
  } finally {
    isSpeaking = false;
  }
}

scope.onmessage = ({ data }: MessageEvent<ToEve>) => {
  const failed = (error: unknown) =>
    post({ type: 'problem', text: error instanceof Error ? error.message : String(error) });
  switch (data.type) {
    case 'load':
      return void load(data).catch(failed);
    case 'say':
      waiting.push(data);
      return void speak().catch(failed);
    case 'hush':
      generation++;
      waiting = [];
  }
};
