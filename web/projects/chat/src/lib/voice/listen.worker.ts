/// <reference lib="webworker" />
import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import { env as ort, InferenceSession, Tensor } from 'onnxruntime-web/webgpu';
import type { FromListener, ToListener } from './listener-messages';

const RATE = 16_000;
const FRAME = 512;
const FRAME_MS = (FRAME / RATE) * 1000;
const SPEECH = 0.5;
const SILENCE = 0.35;
/** Frames of speech before it counts as someone talking, and before it counts as meaning it. */
const STARTED_AFTER = Math.ceil(90 / FRAME_MS);
const HELD_AFTER = Math.ceil(400 / FRAME_MS);
/** Quiet this long ends a turn. A model that hears meaning, not just sound, comes later. */
const TURN_ENDS_AFTER = Math.ceil(700 / FRAME_MS);
const KEEP_BEFORE = Math.ceil(300 / FRAME_MS);
const SHORTEST = Math.ceil(250 / FRAME_MS);
const LONGEST_S = 30;
const SPEECH_MODEL = 'onnx-community/moonshine-base-ONNX';
const VAD_FILE = 'onnx-community/silero-vad/onnx/model.onnx';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const waiting = new Map<number, (response: Response) => void>();
let asked = 0;

function post(message: FromListener, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

/** Files come through the page, so they're fetched the way the app fetches everything else. */
function fetchThroughPage(url: string): Promise<Response> {
  const id = ++asked;
  post({ type: 'fetch', id, url });
  return new Promise((resolve) => waiting.set(id, resolve));
}

let vad: InferenceSession | null = null;
let vadState = new Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
const vadRate = new Tensor('int64', BigInt64Array.from([BigInt(RATE)]), []);
let transcribe: AutomaticSpeechRecognitionPipeline | null = null;

let before: Float32Array[] = [];
let turn: Float32Array[] = [];
let speechFrames = 0;
let quietFrames = 0;
let talking = false;
let heldSent = false;
let busy: Promise<void> = Promise.resolve();

async function load(models: string, runtime: string): Promise<void> {
  env.remoteHost = models;
  env.remotePathTemplate = '{model}/';
  env.allowLocalModels = false;
  env.fetch = (input: string | URL) => fetchThroughPage(String(input));
  ort.wasm.wasmPaths = runtime;
  const vadFile = await fetchThroughPage(`${models}${VAD_FILE}`);
  if (!vadFile.ok) throw new Error(`the server answered ${vadFile.status} for the voice activity model`);
  vad = await InferenceSession.create(new Uint8Array(await vadFile.arrayBuffer()), {
    executionProviders: ['wasm'],
  });
  transcribe = await pipeline('automatic-speech-recognition', SPEECH_MODEL, {
    device: 'wasm',
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
  });
  await transcribe(new Float32Array(RATE / 2));
}

async function speechChance(frame: Float32Array): Promise<number> {
  const out = await vad!.run({
    input: new Tensor('float32', frame, [1, FRAME]),
    state: vadState,
    sr: vadRate,
  });
  vadState = out['stateN'] as Tensor;
  return (out['output']!.data as Float32Array)[0]!;
}

async function hear(frame: Float32Array): Promise<void> {
  const chance = await speechChance(frame);
  if (!talking) {
    before = [...before, frame].slice(-KEEP_BEFORE);
    speechFrames = chance >= SPEECH ? speechFrames + 1 : 0;
    if (speechFrames < STARTED_AFTER) return;
    talking = true;
    heldSent = false;
    quietFrames = 0;
    turn = before;
    before = [];
    post({ type: 'started' });
    return;
  }
  turn.push(frame);
  speechFrames = chance >= SPEECH ? speechFrames + 1 : speechFrames;
  quietFrames = chance < SILENCE ? quietFrames + 1 : 0;
  if (!heldSent && speechFrames >= HELD_AFTER) {
    heldSent = true;
    post({ type: 'held' });
  }
  const tooLong = turn.length * FRAME >= LONGEST_S * RATE;
  if (quietFrames < TURN_ENDS_AFTER && !tooLong) return;
  const audio = join(turn);
  const spoke = speechFrames;
  talking = false;
  turn = [];
  speechFrames = 0;
  post({ type: 'heard', text: spoke < SHORTEST ? '' : await toText(audio) });
}

async function toText(audio: Float32Array): Promise<string> {
  const seconds = audio.length / RATE;
  const result = await transcribe!(audio, { max_new_tokens: Math.ceil(seconds * 6) + 10 });
  const text = (Array.isArray(result) ? result[0]?.text : result.text) ?? '';
  return text.trim();
}

function join(frames: Float32Array[]): Float32Array {
  const all = new Float32Array(frames.length * FRAME);
  frames.forEach((frame, i) => all.set(frame, i * FRAME));
  return all;
}

scope.onmessage = ({ data }: MessageEvent<ToListener>) => {
  switch (data.type) {
    case 'start':
      load(data.models, data.runtime).then(
        () => post({ type: 'ready' }),
        (error: unknown) =>
          post({ type: 'problem', text: `The speech models didn't load: ${String(error)}` }),
      );
      break;
    case 'file':
      waiting.get(data.id)?.(new Response(data.bytes ?? null, { status: data.status }));
      waiting.delete(data.id);
      break;
    case 'audio':
      if (!vad || !transcribe) return;
      busy = busy
        .then(() => hear(data.frame))
        .catch((error: unknown) => {
          post({ type: 'problem', text: `Listening failed: ${String(error)}` });
        });
  }
};
