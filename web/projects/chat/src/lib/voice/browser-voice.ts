import { HttpClient, HttpErrorResponse, HttpEventType } from '@angular/common/http';
import { inject } from '@angular/core';
import type { FromListener, ToListener } from './listener-messages';
import type { Voice, VoiceEvents } from './voice';

const RATE = 16_000;
const FRAME = 512;
/** What all the speech models come to, about. They arrive in turns, so what has been asked for so far says too little. */
const ALL_MODELS_BYTES = 74_500_000;

export interface BrowserVoiceFiles {
  /** Where the app serves the speech runtime it copied from `onnxruntime-web/dist`: `/voice/` */
  runtime: string;
  /** Where the server hands out the speech models: `/api/voice/models/` */
  models: string;
}

/**
 * Speech that runs in the browser. It listens with Silero, a small model that hears when someone is
 * speaking, turns speech into words with Moonshine, and speaks with the browser's own voices. Nothing
 * leaves the device but the words. Call it where `inject` works, as when providing `PAPER_AERO`.
 */
export function browserVoice(files: BrowserVoiceFiles): Voice {
  const http = inject(HttpClient);
  return new BrowserVoice(http, {
    runtime: new URL(files.runtime, location.href).href,
    models: new URL(files.models, location.href).href,
  });
}

class BrowserVoice implements Voice {
  private worker: Worker | null = null;
  private stream: MediaStream | null = null;
  private audio: AudioContext | null = null;
  private events: VoiceEvents | null = null;
  private speaking = 0;
  /** Bumped by `hush`, so the ends of cancelled sentences say nothing. */
  private generation = 0;
  private readonly arriving = new Map<string, { loaded: number; total: number }>();

  constructor(
    private readonly http: HttpClient,
    private readonly files: BrowserVoiceFiles,
  ) {}

  async begin(events: VoiceEvents): Promise<void> {
    this.end();
    this.events = events;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser has no microphone to offer.');
    if (!('speechSynthesis' in window)) throw new Error('This browser can’t speak.');
    // An iPhone only speaks once something was spoken straight from a tap, and stays silent without an
    // error otherwise. The first answer comes long after the tap, so this has to happen before any wait.
    speechSynthesis.speak(new SpeechSynthesisUtterance(''));
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    this.audio = new AudioContext({ sampleRate: RATE });
    await this.audio.resume();
    await voicesLoaded();
    const worker = new Worker(new URL('./listen.worker', import.meta.url), { type: 'module' });
    this.worker = worker;
    worker.onmessage = ({ data }: MessageEvent<FromListener>) => this.fromListener(data);
    worker.onerror = (error) => events.problem(`Listening stopped: ${error.message}`);
    this.tell({ type: 'start', models: this.files.models, runtime: this.files.runtime });
    this.capture(this.audio, this.stream);
  }

  say(sentence: string): void {
    const generation = this.generation;
    const voice = englishVoice();
    const finished = () => {
      if (generation !== this.generation) return;
      this.speaking--;
      this.events?.said(sentence);
      if (this.speaking === 0) this.events?.quiet();
    };
    this.speaking++;
    if (!voice) {
      // Without a voice of its own the browser may pick one that sends the words to its maker's servers.
      this.events?.problem('This device has no English voice of its own to speak with.');
      queueMicrotask(finished);
      return;
    }
    const utterance = new SpeechSynthesisUtterance(sentence);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.onend = finished;
    utterance.onerror = ({ error }) => {
      if (generation === this.generation && error !== 'interrupted' && error !== 'canceled') {
        this.events?.problem(`This device couldn’t speak (${error}).`);
      }
      finished();
    };
    speechSynthesis.speak(utterance);
  }

  hush(): void {
    this.generation++;
    this.speaking = 0;
    speechSynthesis.cancel();
    // What is cancelled while paused leaves the browser paused, and then nothing speaks again.
    speechSynthesis.resume();
  }

  pause(): void {
    // On Android pausing ends the sentence, as if it had been said.
    if (!/android/i.test(navigator.userAgent)) speechSynthesis.pause();
  }

  resume(): void {
    speechSynthesis.resume();
  }

  end(): void {
    this.hush();
    this.worker?.terminate();
    this.worker = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    void this.audio?.close();
    this.audio = null;
    this.events = null;
  }

  /** Hands the worker the microphone in frames of 32 ms. */
  private capture(audio: AudioContext, stream: MediaStream): void {
    const source = audio.createMediaStreamSource(stream);
    // A ScriptProcessor needs no module file, so it works under a strict content security policy.
    const processor = audio.createScriptProcessor(FRAME, 1, 1);
    const silent = audio.createGain();
    silent.gain.value = 0;
    processor.onaudioprocess = ({ inputBuffer }) => {
      const frame = inputBuffer.getChannelData(0).slice();
      this.tell({ type: 'audio', frame }, [frame.buffer]);
    };
    source.connect(processor).connect(silent).connect(audio.destination);
  }

  private fromListener(message: FromListener): void {
    const events = this.events;
    if (!events) return;
    switch (message.type) {
      case 'fetch':
        return this.fetchFor(message.id, message.url);
      case 'ready':
        this.arriving.clear();
        return events.ready();
      case 'started':
        return events.speechStarted();
      case 'held':
        return events.speechHeld();
      case 'passed':
        return events.speechPassed();
      case 'heard':
        return events.heard(message.text);
      case 'problem':
        return events.problem(message.text);
    }
  }

  private fetchFor(id: number, url: string): void {
    this.arriving.set(url, { loaded: 0, total: 0 });
    this.http.get(url, { responseType: 'arraybuffer', observe: 'events', reportProgress: true }).subscribe({
      next: (event) => {
        if (event.type === HttpEventType.DownloadProgress) {
          this.arriving.set(url, { loaded: event.loaded, total: event.total ?? event.loaded });
          this.events?.loading(this.share());
        }
        if (event.type === HttpEventType.Response && event.body) {
          this.tell({ type: 'file', id, status: event.status, bytes: event.body }, [event.body]);
        }
      },
      error: (error: unknown) =>
        this.tell({
          type: 'file',
          id,
          status: error instanceof HttpErrorResponse && error.status ? error.status : 502,
        }),
    });
  }

  private share(): number {
    const all = [...this.arriving.values()];
    const total = all.reduce((sum, { total }) => sum + total, 0);
    return Math.min(1, all.reduce((sum, { loaded }) => sum + loaded, 0) / Math.max(total, ALL_MODELS_BYTES));
  }

  private tell(message: ToListener, transfer: Transferable[] = []): void {
    this.worker?.postMessage(message, transfer);
  }
}

function englishVoice(): SpeechSynthesisVoice | undefined {
  const voices = speechSynthesis
    .getVoices()
    .filter(({ lang, localService }) => lang.startsWith('en') && localService);
  return voices.find(({ default: isDefault }) => isDefault) ?? voices[0];
}

/** Chrome fills in its list of voices a moment after the page asks for it. */
function voicesLoaded(): Promise<void> {
  if (speechSynthesis.getVoices().length) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      speechSynthesis.removeEventListener('voiceschanged', done);
      resolve();
    };
    speechSynthesis.addEventListener('voiceschanged', done);
    setTimeout(done, 1500);
  });
}
