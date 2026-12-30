import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { invokeMock, listenMock } = vi.hoisted(() => ({ invokeMock: vi.fn(), listenMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock, addPluginListener: listenMock }));

import { BufferedTTSClient } from '@/services/tts/BufferedTTSClient';
import { CosyVoiceSpeechProvider } from '@/services/tts/providers/cosyvoice';
import { NativePcmPlayer } from '@/services/tts/NativePcmPlayer';
import type { SpeechProvider } from '@/services/tts/providers/types';
import type { TTSController } from '@/services/tts/TTSController';
import type { WebAudioPlayerEvent } from '@/services/tts/WebAudioPlayer';

type Call = { action: string; [key: string]: unknown };

let calls: Call[];
let emit: (event: Record<string, unknown>) => void;
let position: { index: number; positionMs: number; playing: boolean };
let now: number;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const did = (action: string) => calls.filter((call) => call.action === action);

beforeEach(() => {
  calls = [];
  now = 1000;
  position = { index: 0, positionMs: 0, playing: true };
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  listenMock.mockImplementation(async (_plugin: string, _event: string, listener: typeof emit) => {
    emit = listener;
    return { unregister: vi.fn(async () => {}) };
  });
  invokeMock.mockImplementation(async (cmd: string, args: Call) => {
    expect(cmd).toBe('plugin:native-tts|pcm_control');
    calls.push(args);
    return args.action === 'position' ? position : undefined;
  });
});

afterEach(() => vi.restoreAllMocks());

const clip = (id: number) => ({ id, trimStartSec: 0.5, durationSec: 2 });

const start = async (gapSec = 0) => {
  const player = new NativePcmPlayer();
  const events: WebAudioPlayerEvent[] = [];
  const session = player.startSession((e) => events.push(e), { startAfterPreviousSec: gapSec });
  await player.ensureContext();
  return { player, events, session };
};

describe('NativePcmPlayer', () => {
  test('queues clips by id and reports the plugin events of its own session', async () => {
    const { player, events, session } = await start(0.3);
    await player.scheduleClip(session, 0, clip(41), { gapSec: 0.15 });
    player.endSession(session);
    expect(calls).toEqual([
      { action: 'start', session, gapMs: 300, rate: 1 },
      { action: 'enqueue', session, clip: 41, index: 0, gapMs: 150 },
      { action: 'end', session },
    ]);
    emit({ type: 'chunk-start', session: session - 1, index: 3, positionMs: 0 });
    emit({ type: 'chunk-start', session, index: 0, positionMs: 0 });
    emit({ type: 'session-end', session, index: -1, positionMs: 0 });
    expect(events).toEqual([{ type: 'chunk-start', chunkIndex: 0 }, { type: 'session-end' }]);
  });

  test('hands the track over after a session that played out, and stops any other', async () => {
    const { player, session } = await start();
    emit({ type: 'session-end', session, index: -1, positionMs: 0 });
    player.abortSession();
    expect(did('abort')).toEqual([]);
    const next = player.startSession(() => {});
    player.abortSession();
    expect(did('abort')).toEqual([{ action: 'abort', session: next }]);
  });

  test('closes the track on shutdown even when the last session had ended', async () => {
    const { player, session } = await start();
    emit({ type: 'session-end', session, index: -1, positionMs: 0 });
    await player.shutdown();
    expect(did('abort')).toEqual([{ action: 'abort', session }]);
  });

  test('keeps five clips waiting beyond the one playing', async () => {
    const { player, session } = await start();
    for (let i = 0; i < 5; i++) {
      expect(await player.waitUntilReady(session)).toBe(true);
      await player.scheduleClip(session, i, clip(i), { gapSec: 0 });
    }
    let ready: boolean | undefined;
    void player.waitUntilReady(session).then((r) => (ready = r));
    await flush();
    expect(ready).toBeUndefined();
    emit({ type: 'chunk-start', session, index: 0, positionMs: 0 });
    await flush();
    expect(ready).toBe(true);
    await player.scheduleClip(session, 5, clip(5), { gapSec: 0 });
    const waiting = player.waitUntilReady(session);
    player.abortSession();
    expect(await waiting).toBe(false);
  });

  test('a rejected clip leaves space for its replacement', async () => {
    const { player, session } = await start();
    for (let i = 0; i < 4; i++) await player.scheduleClip(session, i, clip(i), { gapSec: 0 });
    invokeMock.mockRejectedValueOnce({ message: 'No clip 4' });
    await expect(player.scheduleClip(session, 4, clip(4), { gapSec: 0 })).rejects.toBeDefined();
    let ready = false;
    void player.waitUntilReady(session).then((value) => (ready = value));
    await flush();
    expect(ready).toBe(true);
  });

  test('runs the clock in the time of the original audio, at the playback rate', async () => {
    const { player, session } = await start();
    await player.setRate(1.5);
    // Nothing plays: a new session is told the rate instead.
    expect(did('set-rate')).toEqual([{ action: 'set-rate', rate: 1.5 }]);
    await player.scheduleClip(session, 0, clip(1), { gapSec: 0 });
    expect(player.getPlaybackPosition(session)).toBeNull();
    position = { index: 0, positionMs: -90, playing: true };
    emit({ type: 'chunk-start', session, index: 0, positionMs: 0 });
    await flush();
    // Not heard yet: the output lags behind.
    expect(player.getPlaybackPosition(session)!.mediaTimeSec).toBeCloseTo(0.41);
    now += 1000;
    expect(player.getPlaybackPosition(session)!.mediaTimeSec).toBeCloseTo(1.91);
    now += 60_000;
    expect(player.getPlaybackPosition(session)!.mediaTimeSec).toBeCloseTo(2.5);
  });

  test('stops the clock where the media service paused a frozen page', async () => {
    const { player, session } = await start();
    await player.scheduleClip(session, 0, clip(1), { gapSec: 0 });
    emit({ type: 'chunk-start', session, index: 0, positionMs: 0 });
    await flush();
    now += 60_000;
    emit({ type: 'paused', session, index: 0, positionMs: 700 });
    now += 60_000;
    expect(player.getPlaybackPosition(session)!.mediaTimeSec).toBeCloseTo(1.2);
    position = { index: 0, positionMs: 700, playing: true };
    emit({ type: 'resumed', session, index: 0, positionMs: 700 });
    await flush();
    now += 100;
    expect(player.getPlaybackPosition(session)!.mediaTimeSec).toBeCloseTo(1.3);
  });
});

describe('BufferedTTSClient with clips the plugin holds', () => {
  const provider = {
    id: 'fake',
    label: 'Fake',
    nativeClips: true,
    init: async () => true,
    getAllVoices: async () => [{ id: 'v', name: 'V', lang: 'en-US' }],
    synthesize: async ({ text }: { text: string }) => ({
      audio: new ArrayBuffer(0),
      boundaries: [],
      clip: clip(text.length),
    }),
  } as unknown as SpeechProvider;

  test('plays a paragraph through the plugin and moves on when it ends', async () => {
    const dispatchSpeakMark = vi.fn();
    const controller = { dispatchSpeakMark, prepareSpeakWords: vi.fn() };
    const client = new BufferedTTSClient(provider, controller as unknown as TTSController);
    await client.init();
    expect(client.getCapabilities()).toMatchObject({
      liveRateChange: true,
      scheduledGaps: true,
      nativePlayout: true,
    });
    const ssml = '<speak xml:lang="en"><mark name="0"/>One. <mark name="1"/>Three.</speak>';
    const codes: string[] = [];
    const speaking = (async () => {
      for await (const { code } of client.speak(ssml, new AbortController().signal)) {
        codes.push(code);
      }
    })();
    await vi.waitFor(() => expect(did('end')).toHaveLength(1));
    const session = did('start')[0]!['session'];
    expect(did('enqueue').map((call) => call['index'])).toEqual([0, 1]);
    emit({ type: 'chunk-start', session, index: 0, positionMs: 0 });
    emit({ type: 'chunk-start', session, index: 1, positionMs: 0 });
    emit({ type: 'session-end', session, index: -1, positionMs: 0 });
    await speaking;
    expect(codes).toEqual(['boundary', 'boundary', 'end']);
    expect(dispatchSpeakMark).toHaveBeenCalledTimes(2);
    expect(did('abort')).toEqual([]);
  });
});

describe('CosyVoice clip reuse', () => {
  let client: BufferedTTSClient;
  let synthesized: string[];
  let expired: number | undefined;

  beforeEach(async () => {
    synthesized = [];
    expired = undefined;
    invokeMock.mockImplementation(async (cmd: string, args: Call) => {
      if (cmd.endsWith('_voices')) {
        return { voices: ['v', 'w'], names: ['V', 'W'], languages: ['en-US'], defaultVoice: 'v' };
      }
      if (cmd.endsWith('_synthesize')) {
        const clip = synthesized.push(String(args['text']).trim());
        return { clip, startSample: 0, speechSamples: 24000, totalSamples: 24000, words: [] };
      }
      calls.push(args);
      if (args.action === 'enqueue' && args['clip'] === expired)
        throw { message: 'No clip ' + expired };
      return args.action === 'position' ? position : undefined;
    });
    client = new BufferedTTSClient(new CosyVoiceSpeechProvider());
    await client.init();
  });

  const read = async (lines: string[]) => {
    const signal = new AbortController();
    const ssml =
      '<speak xml:lang="en">' +
      lines.map((line, i) => `<mark name="${i}"/>${line}`).join('') +
      '</speak>';
    for await (const _event of client.speak(ssml, signal.signal, true)) {
      // The controller preloads before speaking.
    }
    const finished = (async () => {
      for await (const _event of client.speak(ssml, signal.signal)) {
        // Drain playback events.
      }
    })();
    await flush();
    const session = did('start').at(-1)!['session'];
    expect(did('end').at(-1)?.['session']).toBe(session);
    emit({ type: 'session-end', session, index: -1, positionMs: 0 });
    await finished;
    signal.abort();
  };

  const ids = () => did('enqueue').map((call) => call['clip']);

  test('queues a repeated line in order without submitting it behind later lines', async () => {
    await read(['Wait.', 'Wait.', 'Two.', 'Three.', 'Four.']);
    expect(ids()).toEqual([1, 1, 2, 3, 4]);
    expect(synthesized).toEqual(['Wait.', 'Two.', 'Three.', 'Four.']);
  });

  test('retains clips across paragraph handover but clears them on stop', async () => {
    await read(['Wait.']);
    await client.stop(true);
    await read(['Wait.']);
    await client.stop();
    await read(['Wait.']);
    expect(ids()).toEqual([1, 1, 2]);
  });

  test('replaces an evicted native clip once at the same playback index', async () => {
    await read(['Wait.']);
    expired = 1;
    await read(['Wait.', 'Next.']);
    expect(ids()).toEqual([1, 1, 3, 2]);
    expect(did('enqueue').map((call) => call['index'])).toEqual([0, 0, 0, 1]);
    expect(synthesized).toEqual(['Wait.', 'Next.', 'Wait.']);
  });

  test('does not reuse a line spoken by a different character', async () => {
    await read(['Wait.', '<voice name="cosyvoice:en-US:w">Wait.</voice>', 'Wait.']);
    expect(ids()).toEqual([1, 2, 1]);
  });

  test('only keeps the six most recent clips', async () => {
    await read(['One.', 'Two.', 'Three.', 'Four.']);
    await read(['Five.', 'Six.', 'Seven.']);
    await read(['Two.', 'One.']);
    expect(ids()).toEqual([1, 2, 3, 4, 5, 6, 7, 2, 8]);
  });
});
