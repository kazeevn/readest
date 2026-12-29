// Engines that run on the device in an app of their own (Android only): the
// Kokoro TTS and CosyVoice apps, reached through their synthesis content
// providers, and Google's (ML Kit), rendering to files. The system engine queue only
// synthesizes the next utterance once the one before has nearly finished
// playing, so a slow on-device model leaves a pause between sentences; here
// readest asks for sentences ahead and plays them through the buffered pipeline.
//
// The engine is a single on-device model that takes `inFlight` sentences, so
// the provider schedules it itself (a windowed provider, though every window
// is one sentence): a sentence playback is waiting on always goes first; then,
// while fewer than `readyAhead` synthesized sentences wait to be played, the
// hinted ones in reading order, the current paragraph's before background
// preloads of later ones. A sentence nobody wants any more is dropped, and
// cancelled in the engine when it is being synthesized. The audio stays in the
// plugin, which plays it too (NativePcmPlayer); only its id comes here. Nothing
// is cached.

import { invoke } from '@tauri-apps/api/core';
import type { TTSWordBoundary } from '@/libs/edgeTTS';
import type { TTSVoice } from '../types';
import {
  type PrefetchOptions,
  type SpeechProvider,
  SpeechSynthesisPermanentError,
  type SpeechSynthesisRequest,
  type SpeechSynthesisResult,
  type TTSLane,
} from './types';

const SAMPLE_RATE = 24000;
const TICKS_PER_SECOND = 10_000_000;

// Word starts (sample, char start, char end) to Edge-shaped boundaries.
export const wordBoundaries = (
  text: string,
  words: number[][],
  totalSamples: number,
): TTSWordBoundary[] =>
  words.map(([sample, start, end], i) => {
    const next = words[i + 1]?.[0] ?? totalSamples;
    return {
      offset: Math.round((sample! / SAMPLE_RATE) * TICKS_PER_SECOND),
      duration: Math.round(((next - sample!) / SAMPLE_RATE) * TICKS_PER_SECOND),
      text: text.slice(start, end),
    };
  });

const abortError = () => new DOMException('Aborted', 'AbortError');

export interface OnDeviceSpeech {
  // The audio's id in the plugin, and its extent: speech, within the total.
  clip: number;
  startSample: number;
  speechSamples: number;
  totalSamples: number;
  // [sample, char start, char end] of each word, if the engine says.
  words: number[][];
  // Another voice spoke, as the one asked for is not ready yet (ML Kit).
  standIn?: boolean;
}

interface Entry {
  key: string;
  req: SpeechSynthesisRequest;
  // Reading order of hints; for due entries, the order they fell due.
  seq: number;
  due: boolean;
  background: boolean;
  // Signals of the callers still interested in this sentence.
  wanted: Set<AbortSignal>;
  state: 'queued' | 'running' | 'done';
  // The engine's request id while running.
  id?: string;
  delivered: Set<NonNullable<PrefetchOptions['onDelivered']>>;
  promise: Promise<SpeechSynthesisResult>;
  resolve: (result: SpeechSynthesisResult) => void;
  reject: (error: unknown) => void;
}

export abstract class OnDeviceSpeechProvider implements SpeechProvider {
  // Also the prefix of the engine's plugin commands (`kokoro_voices`).
  abstract readonly id: string;
  abstract readonly label: string;
  readonly sameLanguageVoicesOnly = true;
  readonly cacheable = false;
  readonly nativeClips = true;
  // Synthesized sentences that may wait to be played, beyond the one playback
  // is waiting on (the player holds a couple more of its own).
  protected readonly readyAhead: number = 3;
  // Sentences the app is given at once: more than one only helps an engine
  // whose stages can work on different sentences.
  protected readonly inFlight: number = 1;

  #voices: Promise<TTSVoice[]> | null = null;
  #entries = new Map<string, Entry>();
  #seq = 0;
  #requestId = 0;
  #running = 0;

  // The app's voices; none when it is not installed.
  protected abstract listVoices(): Promise<TTSVoice[]>;
  // The `voice` (and whatever else picks it) that the engine knows a voice by.
  protected abstract engineVoice(voiceId: string): Record<string, string>;
  // Whether this is the voice chosen in the engine's own app.
  protected abstract isAppDefault(voiceId: string): boolean;
  // Told of every sentence the engine has synthesized.
  protected onSpeech(_voiceId: string, _speech: OnDeviceSpeech): void {}

  #loadVoices() {
    this.#voices ??= this.listVoices().catch((err) => {
      console.warn(`${this.label} unavailable`, err);
      this.#voices = null;
      return [];
    });
    return this.#voices;
  }

  async init(): Promise<boolean> {
    return (await this.#loadVoices()).length > 0;
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    return this.#loadVoices();
  }

  pickDefaultVoice(voices: TTSVoice[]): string | undefined {
    // The app's own choice, when it speaks this language.
    return (voices.find((v) => this.isAppDefault(v.id)) ?? voices[0])?.id;
  }

  synthesize(req: SpeechSynthesisRequest, signal: AbortSignal): Promise<SpeechSynthesisResult> {
    if (!req.voice) {
      return Promise.reject(
        new SpeechSynthesisPermanentError(`No ${this.label} voice for this language`),
      );
    }
    if (signal.aborted) return Promise.reject(abortError());
    const entry = this.#entry(req, false);
    if (!entry.due) {
      entry.due = true;
      entry.seq = ++this.#seq;
    }
    this.#want(entry, signal);
    this.#pump();
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (result) => {
          signal.removeEventListener('abort', onAbort);
          // Played now: no longer held here.
          if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
          this.#pump();
          resolve(result);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  prefetch(
    reqs: SpeechSynthesisRequest[],
    lane: TTSLane,
    signal: AbortSignal,
    options?: PrefetchOptions,
  ): void {
    if (lane !== 'listen' || signal.aborted) return;
    for (const req of reqs) {
      if (!req.voice) continue;
      const entry = this.#entry(req, !!options?.background);
      if (!options?.background) entry.background = false;
      if (options?.onDelivered) entry.delivered.add(options.onDelivered);
      this.#want(entry, signal);
    }
    this.#pump();
  }

  async shutdown(): Promise<void> {
    for (const entry of [...this.#entries.values()]) this.#drop(entry);
  }

  #entry(req: SpeechSynthesisRequest, background: boolean): Entry {
    const key = `${req.voice}\n${req.text}`;
    const existing = this.#entries.get(key);
    if (existing) return existing;
    let resolve!: Entry['resolve'];
    let reject!: Entry['reject'];
    const promise = new Promise<SpeechSynthesisResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Rejections nobody waits for (dropped hints) are not errors.
    promise.catch(() => {});
    const entry: Entry = {
      key,
      req,
      seq: ++this.#seq,
      due: false,
      background,
      wanted: new Set(),
      state: 'queued',
      delivered: new Set(),
      promise,
      resolve,
      reject,
    };
    this.#entries.set(key, entry);
    return entry;
  }

  #want(entry: Entry, signal: AbortSignal) {
    if (entry.wanted.has(signal)) return;
    entry.wanted.add(signal);
    signal.addEventListener(
      'abort',
      () => {
        entry.wanted.delete(signal);
        if (entry.wanted.size === 0) this.#drop(entry);
      },
      { once: true },
    );
  }

  #drop(entry: Entry) {
    if (this.#entries.get(entry.key) !== entry) return;
    this.#entries.delete(entry.key);
    entry.reject(abortError());
    if (entry.state === 'running' && entry.id) {
      invoke(`plugin:native-tts|${this.id}_cancel`, { id: entry.id }).catch(() => {});
    }
    this.#pump();
  }

  #next(): Entry | undefined {
    const entries = [...this.#entries.values()];
    const queued = entries.filter((e) => e.state === 'queued');
    const due = queued.filter((e) => e.due).sort((a, b) => a.seq - b.seq)[0];
    if (due) return due;
    // Those being synthesized will be ready too.
    const ready = entries.filter((e) => e.state !== 'queued').length;
    if (ready >= this.readyAhead) return undefined;
    return queued.sort((a, b) => Number(a.background) - Number(b.background) || a.seq - b.seq)[0];
  }

  #pump() {
    while (this.#running < this.inFlight) {
      const entry = this.#next();
      if (!entry) return;
      this.#running++;
      void this.#run(entry).finally(() => {
        this.#running--;
        this.#pump();
      });
    }
  }

  async #run(entry: Entry) {
    entry.state = 'running';
    entry.id = `${++this.#requestId}`;
    const { req } = entry;
    try {
      const speech = await invoke<OnDeviceSpeech>(`plugin:native-tts|${this.id}_synthesize`, {
        id: entry.id,
        text: req.text,
        ...this.engineVoice(req.voice),
      });
      this.onSpeech(req.voice, speech);
      const { clip: id, startSample, speechSamples, totalSamples } = speech;
      if (totalSamples <= 0) {
        throw new SpeechSynthesisPermanentError(`${this.label} produced no audio`);
      }
      const result: SpeechSynthesisResult = {
        audio: new ArrayBuffer(0),
        boundaries: wordBoundaries(req.text, speech.words, totalSamples),
        clip: {
          id,
          trimStartSec: startSample / SAMPLE_RATE,
          durationSec: speechSamples / SAMPLE_RATE,
        },
      };
      entry.resolve(result);
      // Unless dropped meanwhile, it waits here to be played.
      if (this.#entries.get(entry.key) !== entry) return;
      entry.state = 'done';
      for (const onDelivered of entry.delivered) onDelivered(entry.req, result);
    } catch (error) {
      // Failed sentences are forgotten: a retry synthesizes them again.
      if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
      entry.reject(error);
    }
  }
}
