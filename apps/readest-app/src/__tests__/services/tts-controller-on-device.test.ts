import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FoliateView } from '@/types/view';
import type { AppService } from '@/types/system';

// The on-device engines (Kokoro, CosyVoice, Google's ML Kit) as the controller
// offers them: real clients and providers, only the native plugin is faked.

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
  addPluginListener: vi.fn(),
  isTauri: () => true,
}));
vi.mock('@/services/tts/EdgeTTSClient', async () => {
  const { WebSpeechClient } = await import('@/services/tts/WebSpeechClient');
  return {
    DEFAULT_SENTENCE_GAP_SEC: 0.15,
    // Stands in for an Edge that is offline.
    EdgeTTSClient: class extends WebSpeechClient {
      override name = 'edge-tts';
      override init = async () => false;
      override getAllVoices = async () => [];
      override getVoices = async () => [];
      setSentenceGap = vi.fn();
      setParagraphGap = vi.fn();
    },
  };
});
vi.mock('foliate-js/overlayer.js', () => ({ Overlayer: { highlight: 'highlightFn' } }));
vi.mock('@/utils/node', () => ({ createRejectFilter: vi.fn(() => () => 1) }));

import { TTSController } from '@/services/tts/TTSController';

const view = {
  renderer: { primaryIndex: 0, getContents: () => [] },
  book: { sections: [] },
  language: { isCJK: false },
  tts: null,
} as unknown as FoliateView;
const android = { isAndroidApp: true, isIOSApp: false } as unknown as AppService;

describe('on-device engines in the controller', () => {
  let controller: TTSController;

  beforeEach(async () => {
    localStorage.clear();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'plugin:native-tts|kokoro_voices') {
        return { voices: ['af_heart'], defaultVoice: 'af_heart' };
      }
      if (cmd === 'plugin:native-tts|cosyvoice_voices') {
        return {
          voices: ['anastasia'],
          names: ['Анастасия'],
          languages: ['ru-RU', 'en-US'],
          defaultVoice: 'anastasia',
        };
      }
      if (cmd === 'plugin:native-tts|mlkit_voices') {
        return {
          voices: [
            { name: 'en-us-x-star02', lang: 'en-US', gender: 'female' },
            { name: 'pl-pl-x-star04', lang: 'pl-PL', gender: 'male' },
          ],
        };
      }
      if (cmd === 'plugin:native-tts|mlkit_prepare') return { ready: false };
      throw new Error(`unexpected ${cmd}`);
    });
    controller = new TTSController(android, view);
    await controller.init();
  });

  const engines = async (lang: string) =>
    (await controller.getVoices(lang))
      .filter((group) => group.voices.length > 0)
      .map((group) => group.id);

  it('lists each engine for the languages it speaks', async () => {
    expect(await engines('ru')).toEqual(['cosyvoice']);
    expect(await engines('en')).toEqual(['kokoro', 'cosyvoice', 'mlkit']);
    expect(await engines('pl')).toEqual(['mlkit']);
    expect(await engines('zh')).toEqual([]);
  });

  it('is never the default, only chosen by picking one of its voices', async () => {
    await controller.setLang('ru');
    expect(controller.ttsClient.name).not.toBe('cosyvoice');
    await controller.setVoice('cosyvoice:ru-RU:anastasia', 'ru-RU');
    expect(controller.ttsClient.name).toBe('cosyvoice');
    expect(controller.getVoiceId()).toBe('cosyvoice:ru-RU:anastasia');
  });

  it('reads with an ML Kit voice once it is picked', async () => {
    await controller.setLang('pl');
    expect(controller.ttsClient.name).not.toBe('mlkit');
    await controller.setVoice('mlkit:pl-pl-x-star04', 'pl-PL');
    expect(controller.ttsClient.name).toBe('mlkit');
    expect(controller.getVoiceId()).toBe('mlkit:pl-pl-x-star04');
  });

  it('asks only the engine of the picked voice whether it can speak', async () => {
    expect(controller.prepareVoice('some-system-voice')).toBe(true);
    expect(await controller.prepareVoice('kokoro:af_heart')).toBe(true);
    expect(await controller.prepareVoice('mlkit:en-us-x-star02')).toBe(false);
  });

  it('leaves a book in a language it does not speak to the default engine', async () => {
    await controller.setLang('ru');
    await controller.setVoice('cosyvoice:ru-RU:anastasia', 'ru-RU');
    await controller.setLang('pl');
    expect(controller.ttsClient.name).not.toBe('cosyvoice');
  });
});
