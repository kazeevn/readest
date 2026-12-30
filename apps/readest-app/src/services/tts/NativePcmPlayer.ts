// Plays the on-device engines' speech on Android, on an AudioTrack in the
// native-tts plugin (PcmPlayer.kt).
//
// Through Web Audio every sentence went to the page as Base64 WAV, was decoded,
// resampled and copied there, and rendered by a context that never stops. Here
// the PCM stays in the plugin: the page sends the order of the clips, and hears
// when each starts. This saves CPU time, but does not help CosyVoice keep up on
// a hot phone (docs/cosyvoice-android-playback.md).
//
// The plugin plays on by itself while the page is suspended, and Android's media
// service pauses and resumes it directly (TTSCapabilities.nativePlayout).

import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import type { NativeClip } from './providers/types';
import type { TTSAudioPlayer } from './TTSAudioPlayer';
import {
  type SessionOptions,
  suspendSharedAudioContext,
  type WebAudioPlayerEvent,
} from './WebAudioPlayer';

interface PcmEvent {
  type: 'chunk-start' | 'session-end' | 'paused' | 'resumed' | 'error';
  session: number;
  index: number;
  positionMs: number;
}

interface PcmPosition {
  index: number;
  positionMs: number;
  playing: boolean;
}

interface PcmSession {
  id: number;
  onEvent: (event: WebAudioPlayerEvent) => void;
  started: Promise<void>;
  clips: NativeClip[];
  // The clip playing, and how far into its speech it was at `at`.
  index: number;
  positionSec: number;
  playing: boolean;
  at: number;
  ended: boolean;
  waiters: Array<(ready: boolean) => void>;
}

// Clips queued beyond the one playing.
const MAX_PENDING = 5;

const control = <T = void>(action: string, args: Record<string, unknown> = {}) =>
  invoke<T>('plugin:native-tts|pcm_control', { action, ...args });

// There is one player in the plugin for every instance here, and it outlives a
// reload of the page: no two sessions may share an id.
let lastSessionId = Date.now();

export class NativePcmPlayer implements TTSAudioPlayer {
  #session: PcmSession | null = null;
  #lastId = 0;
  #listener: Promise<PluginListener> | null = null;
  #userPaused = false;
  #rate = 1;

  async ensureContext(): Promise<void> {
    void suspendSharedAudioContext();
    this.#listener ??= addPluginListener('native-tts', 'pcm_events', (event: PcmEvent) =>
      this.#onPcmEvent(event),
    );
    try {
      await this.#listener;
    } catch (err) {
      this.#listener = null;
      throw err;
    }
  }

  startSession(onEvent: (event: WebAudioPlayerEvent) => void, opts?: SessionOptions): number {
    this.abortSession();
    const id = ++lastSessionId;
    const gapMs = (opts?.startAfterPreviousSec ?? 0) * 1000;
    const started = control('start', { session: id, gapMs, rate: this.#rate });
    // Reported where a clip is scheduled.
    started.catch(() => {});
    this.#session = {
      id,
      onEvent,
      started,
      clips: [],
      index: -1,
      positionSec: 0,
      playing: false,
      at: 0,
      ended: false,
      waiters: [],
    };
    this.#lastId = id;
    this.#userPaused = false;
    return id;
  }

  // `index` counts the session's clips and comes back in chunk-start events.
  async scheduleClip(
    generation: number,
    index: number,
    clip: NativeClip,
    opts: { gapSec: number },
  ): Promise<void> {
    const session = this.#current(generation);
    if (!session) return;
    session.clips[index] = clip;
    await session.started;
    if (this.#session !== session) return;
    try {
      await control('enqueue', {
        session: session.id,
        clip: clip.id,
        index,
        gapMs: opts.gapSec * 1000,
      });
    } catch (err) {
      // Stopped meanwhile: not a failure.
      if (this.#session !== session) return;
      // A rejected enqueue must not occupy a slot while the scheduler retries it.
      session.clips.length = index;
      throw err;
    }
  }

  endSession(generation: number): void {
    const session = this.#current(generation);
    if (session) void control('end', { session: session.id }).catch(() => {});
  }

  abortSession(): void {
    const session = this.#session;
    if (!session) return;
    this.#session = null;
    for (const waiter of session.waiters.splice(0)) waiter(false);
    // One that played out hands its track to the next, for the pause between.
    if (!session.ended) void control('abort', { session: session.id }).catch(() => {});
  }

  async waitUntilReady(generation: number): Promise<boolean> {
    const session = this.#current(generation);
    if (!session) return false;
    if (this.#hasRoom(session)) return true;
    return new Promise((resolve) => session.waiters.push(resolve));
  }

  async pauseContext(): Promise<void> {
    this.#userPaused = true;
    const session = this.#session;
    if (!session) return;
    this.#setClock(session, this.#positionSec(session), false);
    await control('pause', { session: session.id });
  }

  async resumeContext(): Promise<void> {
    this.#userPaused = false;
    const session = this.#session;
    if (!session) return;
    await control('resume', { session: session.id });
    await this.#syncClock(session);
  }

  isUserPaused(): boolean {
    return this.#userPaused;
  }

  async setRate(rate: number): Promise<void> {
    const session = this.#session;
    if (session) this.#setClock(session, this.#positionSec(session), session.playing);
    this.#rate = rate;
    // An idle player is told when it starts.
    if (session) await control('set-rate', { rate });
  }

  getPlaybackPosition(generation: number): { chunkIndex: number; mediaTimeSec: number } | null {
    const session = this.#current(generation);
    const clip = session?.clips[session.index];
    if (!session || !clip) return null;
    return {
      chunkIndex: session.index,
      mediaTimeSec: clip.trimStartSec + Math.min(this.#positionSec(session), clip.durationSec),
    };
  }

  async shutdown(): Promise<void> {
    this.abortSession();
    // Closes the track a finished session has left open.
    if (this.#lastId) await control('abort', { session: this.#lastId }).catch(() => {});
    const listener = this.#listener;
    this.#listener = null;
    await listener?.then((l) => l.unregister()).catch(() => {});
  }

  #current(generation: number): PcmSession | null {
    return this.#session?.id === generation ? this.#session : null;
  }

  #hasRoom(session: PcmSession): boolean {
    return session.clips.length - (session.index + 1) < MAX_PENDING;
  }

  #setClock(session: PcmSession, positionSec: number, playing: boolean): void {
    Object.assign(session, { positionSec, playing, at: performance.now() });
  }

  #positionSec({ positionSec, playing, at }: PcmSession): number {
    return playing ? positionSec + ((performance.now() - at) / 1000) * this.#rate : positionSec;
  }

  // A clip plays on without a break, so its clock needs setting only when it
  // starts or resumes: by then the event has taken a moment to get here, and
  // the sound another to get out.
  async #syncClock(session: PcmSession): Promise<void> {
    try {
      const { index, positionMs, playing } = await control<PcmPosition>('position');
      if (this.#session !== session || index !== session.index) return;
      this.#setClock(session, positionMs / 1000, playing);
    } catch {
      // The clock runs on from where it was.
    }
  }

  #onPcmEvent({ type, session: id, index, positionMs }: PcmEvent): void {
    const session = this.#current(id);
    if (!session) return;
    switch (type) {
      case 'chunk-start':
        session.index = index;
        this.#setClock(session, 0, !this.#userPaused);
        void this.#syncClock(session);
        if (this.#hasRoom(session)) for (const waiter of session.waiters.splice(0)) waiter(true);
        session.onEvent({ type, chunkIndex: index });
        break;
      case 'session-end':
        session.ended = true;
        session.onEvent({ type });
        break;
      // By the media service, which relays its Pause or Play next.
      case 'paused':
        if (index === session.index) this.#setClock(session, positionMs / 1000, false);
        break;
      case 'resumed':
        void this.#syncClock(session);
        break;
      case 'error':
        session.ended = true;
        session.onEvent({ type: 'context-error', message: 'Native playback failed' });
    }
  }
}
