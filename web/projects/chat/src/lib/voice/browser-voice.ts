import { HttpClient, HttpErrorResponse, HttpEventType } from '@angular/common/http';
import { inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { DeviceSpeaker, voicesLoaded } from './device-speaker';
import { EveFiles, type Piece } from './eve-files';
import { EveSpeaker } from './eve-speaker';
import type { FromListener, ToListener } from './listener-messages';
import type { Voice, VoiceEvents } from './voice';
import { WhoseVoice } from './whose-voice';

const RATE = 16_000;
const FRAME = 512;
/** What all the speech models come to, about. They arrive in turns, so what has been asked for so far says too little. */
const ALL_MODELS_BYTES = 74_500_000;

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
 * speaking, turns speech into words with Moonshine, and speaks as Eve, a Pocket TTS voice. Where Eve
 * can't run, and for someone who won't wait for her to arrive, it speaks with the browser's own voices. Nothing leaves the device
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
  private readonly eveFiles: EveFiles;
  /** Ends the wait for Eve. */
  beginWithout = () => {};
  /** Without it a phone locks its screen in the middle of a talk, and that stops everything. */
  private awake: Promise<WakeLockSentinel | void> | null = null;
  private whose = new WhoseVoice(this.device, () => {});
  private events: VoiceEvents | null = null;
  private speaking = 0;
  private readonly arriving = new Map<string, { loaded: number; total: number }>();

  constructor(
    private readonly http: HttpClient,
    private readonly files: BrowserVoiceFiles,
  ) {
    this.eveFiles = new EveFiles(files.models, (url, from, to) => this.askForPiece(url, from, to));
  }

  async begin(events: VoiceEvents): Promise<void> {
    this.end();
    this.events = events;
    this.whose = new WhoseVoice(this.device, events.speaksAs);
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser has no microphone to offer.');
    if (!('speechSynthesis' in window)) throw new Error('This browser can’t speak.');
    // Both have to happen in the tap itself, before any wait.
    DeviceSpeaker.wake();
    this.loudspeaker = new AudioContext();
    void this.loudspeaker.resume();
    this.awake = navigator.wakeLock?.request('screen').catch(() => undefined) ?? null;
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
    const speaker = this.speaking === 0 ? this.whose.choose() : this.whose.speaker;
    this.speaking++;
    speaker.say(sentence, () => {
      this.speaking--;
      this.events?.said(sentence);
      if (this.speaking === 0) this.events?.quiet();
    });
  }

  hush(): void {
    this.speaking = 0;
    this.whose.speaker.hush();
  }

  pause(): void {
    this.whose.speaker.pause();
  }

  resume(): void {
    this.whose.speaker.resume();
  }

  end(): void {
    this.hush();
    void this.awake?.then((lock) => lock?.release());
    this.awake = null;
    this.worker?.terminate();
    this.worker = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    void this.audio?.close();
    this.audio = null;
    this.eve?.close();
    this.eve = null;
    this.whose = new WhoseVoice(this.device, () => {});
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

  /** The first time, this waits for Eve's files, or for `beginWithout`. She then joins in later. */
  private async startSpeaking(events: VoiceEvents): Promise<void> {
    const isCurrent = () => this.events === events;
    const isHere = await this.eveFiles.areHere();
    if (!isCurrent()) return;
    if (!isHere) this.eveIsArriving();
    const waited = new Promise<void>((resolve) => (this.beginWithout = resolve));
    await Promise.race([this.startEve(this.loudspeaker!, isCurrent), waited]);
    if (isCurrent()) events.ready();
  }

  private async startEve(loudspeaker: AudioContext, isCurrent: () => boolean): Promise<void> {
    try {
      const parts = await this.eveFiles.load();
      if (!isCurrent()) return;
      const eve = await EveSpeaker.load(loudspeaker, this.files.runtime, parts, (unsaid) => {
        if (!isCurrent()) return;
        this.eve = null;
        this.whose.withoutEve('Eve stopped working here.');
        unsaid.forEach(({ text, finished }) => this.device.say(text, finished));
      });
      if (!isCurrent()) return eve.close();
      this.eve = eve;
      this.whose.eveIsHere(eve, this.speaking > 0);
    } catch (error) {
      if (!isCurrent()) return;
      console.warn('Eve can’t speak here:', error);
      this.whose.withoutEve(`Eve couldn’t start here: ${messageOf(error)}`);
    }
  }

  private eveIsArriving(): void {
    const { share } = this.eveFiles;
    this.events?.voiceArriving(share);
    this.whose.withoutEve(`Eve is on the way: ${Math.round(share * 100)}%.`);
  }

  private async askForPiece(url: string, from: number, to: number): Promise<Piece> {
    if (from > 0) this.eveIsArriving();
    const { body, headers } = await firstValueFrom(
      this.http.get(url, {
        responseType: 'arraybuffer',
        observe: 'response',
        headers: { range: `bytes=${from}-${to - 1}` },
      }),
    );
    const total = headers.get('content-range')?.split('/')[1];
    return { bytes: body!, total: total ? Number(total) : body!.byteLength };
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

/** Short enough to show. A phone has no console to look in. */
function messageOf(error: unknown): string {
  return (error instanceof Error || error instanceof HttpErrorResponse ? error.message : String(error)).slice(
    0,
    160,
  );
}
