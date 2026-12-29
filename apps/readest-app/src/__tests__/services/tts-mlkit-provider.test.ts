import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

import { MLKitSpeechProvider } from '@/services/tts/providers/mlkit';
import { eventDispatcher } from '@/utils/event';

// The plugin's answer: a clip it holds, whose speech is all but the first 240 samples.
const speech = (samples: number, words: number[][] = []) => ({
  clip: 7,
  startSample: 240,
  speechSamples: Math.max(0, samples - 240),
  totalSamples: samples,
  words,
});

const speak = (provider: MLKitSpeechProvider, text: string, voice = 'mlkit:en-us-x-star02') =>
  provider.synthesize({ lang: 'en', text, voice, pitch: 1 }, new AbortController().signal);

describe('MLKitSpeechProvider', () => {
  let standIn: boolean;
  let words: number[][];
  let synthesized: Record<string, string>[];
  let provider: MLKitSpeechProvider;
  const toast = vi.fn();

  beforeEach(() => {
    standIn = false;
    words = [];
    synthesized = [];
    toast.mockReset();
    eventDispatcher.off('toast', toast);
    eventDispatcher.on('toast', toast);
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, args: Record<string, string>) => {
      if (cmd === 'plugin:native-tts|mlkit_voices') {
        return {
          voices: [
            { name: 'en-us-x-star02', lang: 'en-US', gender: 'female' },
            { name: 'ru-ru-x-star11', lang: 'ru-RU', gender: 'unknown' },
          ],
        };
      }
      if (cmd === 'plugin:native-tts|mlkit_synthesize') {
        synthesized.push(args);
        return { ...speech(24000, words), standIn };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    provider = new MLKitSpeechProvider();
  });

  it("lists Google's voices by number, with the gender when known", async () => {
    expect(await provider.init()).toBe(true);
    expect(await provider.getAllVoices()).toEqual([
      {
        id: 'mlkit:en-us-x-star02',
        name: 'Star 02',
        lang: 'en-US',
        literalName: true,
        gender: 'female',
      },
      { id: 'mlkit:ru-ru-x-star11', name: 'Star 11', lang: 'ru-RU', literalName: true },
    ]);
  });

  it('is unavailable where ML Kit offers no voices', async () => {
    invokeMock.mockResolvedValue({ voices: [] });
    expect(await provider.init()).toBe(false);
  });

  it('synthesizes with the bare voice name and reports word timings', async () => {
    words = [
      [0, 0, 5],
      [12000, 6, 11],
    ];
    const { clip, boundaries } = await speak(provider, 'Hello there');
    expect(synthesized).toEqual([{ id: '1', text: 'Hello there', voice: 'en-us-x-star02' }]);
    expect(clip).toEqual({ id: 7, trimStartSec: 0.01, durationSec: 0.99 });
    expect(boundaries).toEqual([
      { offset: 0, duration: 5_000_000, text: 'Hello' },
      { offset: 5_000_000, duration: 5_000_000, text: 'there' },
    ]);
  });

  it('says whether a picked voice can speak yet', async () => {
    invokeMock.mockResolvedValue({ ready: false });
    expect(await provider.prepareVoice('mlkit:en-us-x-star02')).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith('plugin:native-tts|mlkit_prepare', {
      voice: 'en-us-x-star02',
    });
    invokeMock.mockResolvedValue({ ready: true });
    expect(await provider.prepareVoice('mlkit:en-us-x-star02')).toBe(true);
  });

  it('says once per voice that another one reads until it is ready', async () => {
    standIn = true;
    await speak(provider, 'One.');
    await speak(provider, 'Two.');
    expect(toast).toHaveBeenCalledTimes(1);
    await speak(provider, 'Три.', 'mlkit:ru-ru-x-star11');
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it('says nothing when the voice itself speaks', async () => {
    await speak(provider, 'One.');
    expect(toast).not.toHaveBeenCalled();
  });
});
