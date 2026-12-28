// Google's on-device voices (ML Kit GenAI Text to Speech), part of Android's
// Speech Recognition & Synthesis app. A language's model is downloaded when one
// of its voices is first picked, and the voice in use reads on until it can be
// used (prepareVoice). Asked to speak without that, for a sentence in another
// language, one of Google's older voices stands in.

import { invoke } from '@tauri-apps/api/core';
import i18n from '@/i18n/i18n';
import { eventDispatcher } from '@/utils/event';
import type { TTSVoice } from '../types';
import { OnDeviceSpeechProvider, type OnDeviceSpeech } from './onDevice';

const _ = (key: string) => i18n.t(key, { defaultValue: key });

const VOICE_PREFIX = 'mlkit:';

// Google names them by number only: en-us-x-star02.
const voiceName = (name: string) => {
  const number = name.match(/-star(\d+)$/)?.[1];
  return number ? `Star ${number}` : name;
};

export class MLKitSpeechProvider extends OnDeviceSpeechProvider {
  readonly id = 'mlkit';
  readonly label = 'Google ML Kit';
  #announced = new Set<string>();

  protected async listVoices() {
    const { voices } = await invoke<{ voices: { name: string; lang: string; gender: string }[] }>(
      'plugin:native-tts|mlkit_voices',
    );
    return voices.map(
      ({ name, lang, gender }): TTSVoice => ({
        id: VOICE_PREFIX + name,
        name: voiceName(name),
        lang,
        literalName: true,
        ...(gender === 'female' || gender === 'male' ? { gender } : {}),
      }),
    );
  }

  protected engineVoice(voiceId: string) {
    return { voice: voiceId.slice(VOICE_PREFIX.length) };
  }

  async prepareVoice(voiceId: string) {
    try {
      const { ready } = await invoke<{ ready: boolean }>(
        'plugin:native-tts|mlkit_prepare',
        this.engineVoice(voiceId),
      );
      return ready;
    } catch (err) {
      // Not about the download: reading will tell.
      console.warn('Could not prepare the ML Kit voice', err);
      return true;
    }
  }

  // Google's app has no choice of its own among these voices.
  protected isAppDefault() {
    return false;
  }

  protected override onSpeech(voiceId: string, { standIn }: OnDeviceSpeech) {
    if (!standIn || this.#announced.has(voiceId)) return;
    this.#announced.add(voiceId);
    eventDispatcher.dispatch('toast', {
      // Not 'info', which is cut off after one line.
      type: 'warning',
      timeout: 8000,
      message: _(
        'Google is getting this voice ready, which can take an hour. Until then another voice reads.',
      ),
    });
  }
}
