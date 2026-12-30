import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

import { CosyVoiceSpeechProvider } from '@/services/tts/providers/cosyvoice';
import { SpeechSynthesisPermanentError } from '@/services/tts/providers/types';

// The plugin's answer: a clip it holds, whose speech is all but the first 240 samples.
const speech = (samples: number, words: number[][] = []) => ({
  clip: 7,
  startSample: 240,
  speechSamples: Math.max(0, samples - 240),
  totalSamples: samples,
  words,
});

const req = (text: string, voice = 'cosyvoice:ru-RU:anastasia', lang = 'ru') => ({
  lang,
  text,
  voice,
  pitch: 1,
});

describe('CosyVoiceSpeechProvider', () => {
  let samples: number;
  let synthesized: Record<string, string>[];
  let provider: CosyVoiceSpeechProvider;

  beforeEach(() => {
    samples = 2400;
    synthesized = [];
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string, args: Record<string, string>) => {
      if (cmd === 'plugin:native-tts|cosyvoice_voices') {
        return Promise.resolve({
          voices: ['anastasia', 'my1'],
          names: ['Анастасия', 'Home'],
          languages: ['ru-RU', 'en-US'],
          defaultVoice: 'my1',
        });
      }
      if (cmd === 'plugin:native-tts|cosyvoice_synthesize') {
        synthesized.push(args);
        return Promise.resolve(speech(samples));
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    provider = new CosyVoiceSpeechProvider();
  });

  it('offers every voice in every language the model speaks', async () => {
    expect(await provider.init()).toBe(true);
    expect(await provider.getAllVoices()).toEqual([
      { id: 'cosyvoice:ru-RU:anastasia', name: 'Анастасия', lang: 'ru-RU', literalName: true },
      { id: 'cosyvoice:ru-RU:my1', name: 'Home', lang: 'ru-RU', literalName: true },
      { id: 'cosyvoice:en-US:anastasia', name: 'Анастасия', lang: 'en-US', literalName: true },
      { id: 'cosyvoice:en-US:my1', name: 'Home', lang: 'en-US', literalName: true },
    ]);
  });

  it("defaults to the voice chosen in the CosyVoice app, in the book's language", async () => {
    const english = (await provider.getAllVoices()).filter((v) => v.lang === 'en-US');
    expect(provider.pickDefaultVoice(english)).toBe('cosyvoice:en-US:my1');
  });

  it('is unavailable without the CosyVoice app', async () => {
    invokeMock.mockResolvedValue({ voices: [], names: [], languages: [], defaultVoice: '' });
    expect(await provider.init()).toBe(false);
  });

  it('synthesizes with the bare voice id and the language of the voice', async () => {
    const { clip, boundaries } = await provider.synthesize(
      req('Guten Tag.', 'cosyvoice:en-US:my1', 'en'),
      new AbortController().signal,
    );
    expect(synthesized).toEqual([{ id: '1', text: 'Guten Tag.', voice: 'my1', language: 'en-US' }]);
    expect(clip).toEqual({ id: 7, trimStartSec: 0.01, durationSec: 0.09 });
    // The model gives no word timings: the sentence is highlighted instead.
    expect(boundaries).toEqual([]);
  });

  it('skips a sentence with nothing to say', async () => {
    samples = 0;
    await expect(
      provider.synthesize(req('…'), new AbortController().signal),
    ).rejects.toBeInstanceOf(SpeechSynthesisPermanentError);
  });

  it('keeps more sentences ready than Kokoro: it is hardly faster than playback', async () => {
    const texts = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    provider.prefetch(
      texts.map((text) => req(text)),
      'listen',
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(synthesized.map((args) => args['text'])).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('keeps three CosyVoice requests in flight and refills in reading order', async () => {
    const finish: (() => void)[] = [];
    invokeMock.mockImplementation((_cmd: string, args: Record<string, string>) => {
      synthesized.push(args);
      return new Promise((resolve) => {
        finish.push(() => resolve(speech(samples)));
      });
    });
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const texts = () => synthesized.map((args) => args['text']);
    provider.prefetch(
      ['a', 'b', 'c', 'd'].map((text) => req(text)),
      'listen',
      new AbortController().signal,
    );
    await flush();
    expect(texts()).toEqual(['a', 'b', 'c']);
    finish[0]!();
    await flush();
    expect(texts()).toEqual(['a', 'b', 'c', 'd']);
  });
});
