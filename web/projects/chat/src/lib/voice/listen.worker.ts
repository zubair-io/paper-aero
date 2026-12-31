/// <reference lib="webworker" />
import {
  env,
  pipeline,
  WhisperFeatureExtractor,
  type AutomaticSpeechRecognitionPipeline,
} from '@huggingface/transformers';
import { env as ort, InferenceSession, Tensor } from 'onnxruntime-web/webgpu';
import { keptModel, keptProgram } from './kept-files';
import type { FromListener, ToListener } from './listener-messages';

const RATE = 16_000;
const FRAME = 512;
/** Silero wants the end of the frame before along with each one. Without it, it hears late and is less sure. */
const CONTEXT = 64;
const FRAME_MS = (FRAME / RATE) * 1000;
const SPEECH = 0.5;
const SILENCE = 0.35;
/** Frames of speech before it counts as someone talking, and before it counts as meaning it. */
const STARTED_AFTER = Math.ceil(90 / FRAME_MS);
const HELD_AFTER = Math.ceil(400 / FRAME_MS);
/** After this much quiet, Smart Turn listens to how the words ended and says whether they're done. */
const ASK_AFTER = Math.ceil(300 / FRAME_MS);
/** Quiet this long ends a turn even if it sounded unfinished. */
const TURN_ENDS_AFTER = Math.ceil(2500 / FRAME_MS);
const DONE = 0.5;
const TURN_S = 8;
const KEEP_BEFORE = Math.ceil(300 / FRAME_MS);
const SHORTEST = Math.ceil(250 / FRAME_MS);
const LONGEST_S = 30;
/** How often the words so far are shown, at most. Working them out holds up the listening, so it may take a quarter of the time. */
const SHOW_EVERY_MS = 500;
const SHARE_FOR_SHOWING = 0.25;
/** Taking longer than this would keep someone waiting who has just finished. The words then come at the end. */
const LONGEST_TO_SHOW_MS = 700;
/** Working out fewer seconds than this takes about as long as working out this many. */
const LEAST_S = 2;
const SPEECH_MODEL = 'onnx-community/moonshine-base-ONNX';
const VAD_FILE = 'onnx-community/silero-vad/onnx/model.onnx';
/** The one that `onnxruntime-web/webgpu` runs. */
const RUNTIME_FILE = 'ort-wasm-simd-threaded.asyncify.wasm';
const TURN_FILE = 'pipecat-ai/smart-turn-v3/smart-turn-v3.2-cpu.onnx';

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
let vadContext = new Float32Array(CONTEXT);
const vadRate = new Tensor('int64', BigInt64Array.from([BigInt(RATE)]), []);
let transcribe: AutomaticSpeechRecognitionPipeline | null = null;
let turnModel: InferenceSession | null = null;
const turnFeatures = new WhisperFeatureExtractor({
  feature_size: 80,
  sampling_rate: RATE,
  hop_length: 160,
  n_fft: 400,
  chunk_length: TURN_S,
  n_samples: TURN_S * RATE,
  nb_max_frames: (TURN_S * RATE) / 160,
  padding_value: 0,
});

let before: Float32Array[] = [];
let turn: Float32Array[] = [];
let speechFrames = 0;
let quietFrames = 0;
let talking = false;
let heldSent = false;
let askedThisPause = false;
/** Words from before the last pause, which are only worked out once while speaking. */
let settled = { text: '', frames: 0 };
let showAgainAt = 0;
/** What working out a second of speech last took here. */
let msPerSecond = 0;
let busy: Promise<void> = Promise.resolve();

async function load(models: string, runtime: string): Promise<void> {
  env.remoteHost = models;
  env.remotePathTemplate = '{model}/';
  env.allowLocalModels = false;
  env.fetch = (input: string | URL) => fetchThroughPage(String(input));
  ort.wasm.wasmPaths = runtime;
  // Left to itself, the runtime fetches this anew for every talk.
  const url = `${runtime}${RUNTIME_FILE}`;
  ort.wasm.wasmBinary = await keptProgram(url, (loaded) => post({ type: 'arriving', url, loaded }));
  [vad, turnModel] = await Promise.all([session(models, VAD_FILE), session(models, TURN_FILE)]);
  transcribe = await pipeline('automatic-speech-recognition', SPEECH_MODEL, {
    device: 'wasm',
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
  });
  await transcribe(new Float32Array(RATE / 2));
  // It runs by now, and a phone has better uses for the 27 MB.
  ort.wasm.wasmBinary = undefined;
}

async function session(models: string, file: string): Promise<InferenceSession> {
  const model = await keptModel(`${models}${file}`, fetchThroughPage);
  return InferenceSession.create(new Uint8Array(model), {
    executionProviders: ['wasm'],
  });
}

/** Smart Turn's chance that the words so far are a whole turn, from how they sounded, not what they said. */
async function finishedChance(audio: Float32Array): Promise<number> {
  const last = new Float32Array(TURN_S * RATE);
  const tail = audio.subarray(Math.max(0, audio.length - last.length));
  last.set(tail, last.length - tail.length);
  const { input_features } = await turnFeatures(normalised(last));
  const out = await turnModel!.run({ [turnModel!.inputNames[0]!]: input_features });
  return (out[turnModel!.outputNames[0]!]!.data as Float32Array)[0]!;
}

function normalised(audio: Float32Array): Float32Array {
  const mean = audio.reduce((sum, x) => sum + x, 0) / audio.length;
  const variance = audio.reduce((sum, x) => sum + (x - mean) ** 2, 0) / audio.length;
  const scale = 1 / Math.sqrt(variance + 1e-7);
  return audio.map((x) => (x - mean) * scale);
}

async function speechChance(frame: Float32Array): Promise<number> {
  const input = new Float32Array(CONTEXT + FRAME);
  input.set(vadContext);
  input.set(frame, CONTEXT);
  vadContext = frame.slice(-CONTEXT);
  const out = await vad!.run({
    input: new Tensor('float32', input, [1, CONTEXT + FRAME]),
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
    settled = { text: '', frames: 0 };
    post({ type: 'started' });
    return;
  }
  turn.push(frame);
  speechFrames = chance >= SPEECH ? speechFrames + 1 : speechFrames;
  quietFrames = chance < SILENCE ? quietFrames + 1 : 0;
  if (quietFrames === 0) askedThisPause = false;
  if (!heldSent && speechFrames >= HELD_AFTER) {
    heldSent = true;
    post({ type: 'held' });
  }
  const isNew = turn.length - settled.frames >= HELD_AFTER;
  if (heldSent && isNew && quietFrames === 0 && performance.now() >= showAgainAt) await showWords();
  const tooLong = turn.length * FRAME >= LONGEST_S * RATE;
  if (!tooLong && quietFrames < TURN_ENDS_AFTER && !(await soundsFinished())) return;
  const audio = join(turn);
  const spoke = speechFrames;
  talking = false;
  turn = [];
  speechFrames = 0;
  post({ type: 'heard', text: spoke < SHORTEST ? '' : await toText(audio) });
}

async function soundsFinished(): Promise<boolean> {
  if (quietFrames < ASK_AFTER || askedThisPause) return false;
  askedThisPause = true;
  const finished = (await finishedChance(join(turn))) >= DONE;
  if (!finished && !heldSent) post({ type: 'passed' });
  if (!finished && heldSent) await settle();
  return finished;
}

/** Shows the turn so far. Null when that would take too long. */
async function showWords(): Promise<string | null> {
  const audio = join(turn.slice(settled.frames));
  if ((audio.length / RATE) * msPerSecond > LONGEST_TO_SHOW_MS) return null;
  const started = performance.now();
  // It ends even half a sentence with a full stop.
  const words = (await toText(audio)).replace(/[.…]+$/, '');
  const text = [settled.text, words].filter(Boolean).join(' ');
  const took = performance.now() - started;
  showAgainAt = performance.now() + Math.max(SHOW_EVERY_MS, took / SHARE_FOR_SHOWING - took);
  post({ type: 'hearing', text });
  return text;
}

async function settle(): Promise<void> {
  const text = await showWords();
  if (text !== null) settled = { text, frames: turn.length };
}

async function toText(audio: Float32Array): Promise<string> {
  const seconds = audio.length / RATE;
  const started = performance.now();
  const result = await transcribe!(audio, { max_new_tokens: Math.ceil(seconds * 6) + 10 });
  msPerSecond = (performance.now() - started) / Math.max(seconds, LEAST_S);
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
      if (!vad || !turnModel || !transcribe) return;
      busy = busy
        .then(() => hear(data.frame))
        .catch((error: unknown) => {
          post({ type: 'problem', text: `Listening failed: ${String(error)}` });
        });
  }
};
