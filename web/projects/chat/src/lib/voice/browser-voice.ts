import { HttpClient, HttpErrorResponse, HttpEventType } from '@angular/common/http';
import { inject } from '@angular/core';
import { filter, firstValueFrom, map, tap } from 'rxjs';
import { DeviceSpeaker, voicesLoaded } from './device-speaker';
import { EveSpeaker } from './eve-speaker';
import { askPatiently } from './ask-patiently';
import type { FromListener, ToListener } from './listener-messages';
import type { Speaker } from './speaker';
import type { Voice, VoiceEvents } from './voice';

const RATE = 16_000;
const FRAME = 512;
/** What all the speech models come to, about. They arrive in turns, so what has been asked for so far says too little. */
const ALL_MODELS_BYTES = 74_500_000;
/** Of Eve's files only the model is bigger, and worth showing how far it is. */
const BIG_BYTES = 50_000_000;

export interface BrowserVoiceFiles {
  /**
   * Where the app serves the speech runtimes: `/voice/`. It copies them there from `onnxruntime-web/dist`
   * and `phonon-tts/wasm`, as in the standalone app's `angular.json`.
   */
  runtime: string;
  /** Where the server hands out the speech models: `/api/voice/models/` */
  models: string;
}

/**
 * Speech that runs in the browser. It listens with Silero, a small model that hears when someone is
 * speaking, turns speech into words with Moonshine, and speaks as Eve, a Pocket TTS voice. Until Eve has
 * arrived, and where Eve can't run, it speaks with the browser's own voices. Nothing leaves the device
 * but the words. Call it where `inject` works, as when providing `PAPER_AERO`.
 */
export function browserVoice(files: BrowserVoiceFiles): Voice {
  const http = inject(HttpClient);
  return new BrowserVoice(http, {
    runtime: new URL(files.runtime, location.href).href,
    models: new URL(files.models, location.href).href,
  });
}

class BrowserVoice implements Voice {
  readonly credit = {
    text: 'Eve’s voice is Pocket TTS by Kyutai, from the VCTK recordings, made smaller.',
    links: [
      { name: 'Pocket TTS', url: 'https://huggingface.co/kyutai/pocket-tts-without-voice-cloning' },
      { name: 'VCTK', url: 'https://datashare.ed.ac.uk/handle/10283/3443' },
      { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
    ],
  };
  private worker: Worker | null = null;
  private stream: MediaStream | null = null;
  private audio: AudioContext | null = null;
  private loudspeaker: AudioContext | null = null;
  private readonly device = new DeviceSpeaker((text) => this.events?.problem(text));
  private eve: EveSpeaker | null = null;
  private speaker: Speaker = this.device;
  private events: VoiceEvents | null = null;
  private speaking = 0;
  /** Why the device's own voice speaks, while it does. */
  private withoutEve = '';
  private readonly arriving = new Map<string, { loaded: number; total: number }>();

  constructor(
    private readonly http: HttpClient,
    private readonly files: BrowserVoiceFiles,
  ) {}

  async begin(events: VoiceEvents): Promise<void> {
    this.end();
    this.events = events;
    this.withoutEve = '';
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser has no microphone to offer.');
    if (!('speechSynthesis' in window)) throw new Error('This browser can’t speak.');
    // Both have to happen in the tap itself, before any wait.
    DeviceSpeaker.wake();
    this.loudspeaker = new AudioContext();
    void this.loudspeaker.resume();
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
    // Only between two answers, so one never starts while the other still speaks.
    if (this.speaking === 0) this.speaker = this.eve && !this.eve.isTooSlow ? this.eve : this.device;
    if (this.eve?.isTooSlow) this.without('Eve is too slow here.');
    this.speaking++;
    this.speaker.say(sentence, () => {
      this.speaking--;
      this.events?.said(sentence);
      if (this.speaking === 0) this.events?.quiet();
    });
  }

  hush(): void {
    this.speaking = 0;
    this.speaker.hush();
  }

  pause(): void {
    this.speaker.pause();
  }

  resume(): void {
    this.speaker.resume();
  }

  end(): void {
    this.hush();
    this.worker?.terminate();
    this.worker = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    void this.audio?.close();
    this.audio = null;
    this.eve?.close();
    this.eve = null;
    this.speaker = this.device;
    void this.loudspeaker?.close();
    this.loudspeaker = null;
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
        return void this.startSpeaking(events);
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

  /** Waits for Eve only when that takes seconds. The first time, Eve joins in once the files have arrived. */
  private async startSpeaking(events: VoiceEvents): Promise<void> {
    const loudspeaker = this.loudspeaker!;
    const isCurrent = () => this.events === events;
    const load = async () => {
      const eve = await EveSpeaker.load(
        loudspeaker,
        {
          ...this.files,
          fetch: (url) =>
            askPatiently(
              () =>
                this.download(url, (share) => {
                  if (isCurrent()) this.without(`Eve is on the way: ${Math.round(share * 100)}%.`);
                }),
              isCurrent,
            ),
        },
        (unsaid) => {
          if (!isCurrent()) return;
          this.eve = null;
          this.speaker = this.device;
          this.without('Eve stopped working here.');
          unsaid.forEach(({ text, finished }) => this.device.say(text, finished));
        },
      );
      if (!isCurrent()) return eve.close();
      this.eve = eve;
      events.speaksAs('Speaking as Eve');
    };
    const isHere = await EveSpeaker.isHere(this.files.models);
    if (!isCurrent()) return;
    this.without('Eve is on the way.');
    const arriving = load().catch((error: unknown) => {
      if (!isCurrent()) return;
      console.warn('Eve can’t speak here:', error);
      this.without('Eve couldn’t start here.');
    });
    if (isHere) await arriving;
    if (isCurrent()) events.ready();
  }

  private without(why: string): void {
    if (why === this.withoutEve) return;
    this.withoutEve = why;
    this.events?.speaksAs(`Speaking with this device’s own voice. ${why}`);
  }

  private download(url: string, arrived: (share: number) => void): Promise<ArrayBuffer> {
    return firstValueFrom(
      this.http.get(url, { responseType: 'arraybuffer', observe: 'events', reportProgress: true }).pipe(
        tap((event) => {
          if (event.type === HttpEventType.DownloadProgress && event.total && event.total > BIG_BYTES)
            arrived(event.loaded / event.total);
        }),
        filter((event) => event.type === HttpEventType.Response),
        map(({ body }) => body!),
      ),
    );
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
