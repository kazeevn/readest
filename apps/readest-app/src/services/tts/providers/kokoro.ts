// Kokoro TTS (io.github.kazeevn.kokorotts): Kokoro-82M on the device.

import { invoke } from '@tauri-apps/api/core';
import type { TTSVoice } from '../types';
import { OnDeviceSpeechProvider } from './onDevice';

export const KOKORO_PROVIDER_ID = 'kokoro';
const VOICE_PREFIX = 'kokoro:';

// Kokoro voice ids spell accent and gender: af_heart = American female.
const ACCENTS: Record<string, { lang: string; label: string }> = {
  a: { lang: 'en-US', label: 'American' },
  b: { lang: 'en-GB', label: 'British' },
};

export const kokoroVoice = (id: string): TTSVoice | null => {
  const accent = ACCENTS[id[0] ?? ''];
  const gender = id[1] === 'f' ? 'female' : id[1] === 'm' ? 'male' : '';
  const name = id.slice(3);
  if (!accent || !gender || !name) return null;
  return {
    id: VOICE_PREFIX + id,
    name: `${name[0]!.toUpperCase()}${name.slice(1)} (${accent.label} ${gender})`,
    lang: accent.lang,
  };
};

export class KokoroSpeechProvider extends OnDeviceSpeechProvider {
  readonly id = KOKORO_PROVIDER_ID;
  readonly label = 'Kokoro TTS';
  #defaultVoice = '';

  protected async listVoices() {
    const { voices, defaultVoice } = await invoke<{ voices: string[]; defaultVoice: string }>(
      'plugin:native-tts|kokoro_voices',
    );
    this.#defaultVoice = VOICE_PREFIX + defaultVoice;
    return voices.map(kokoroVoice).filter((v): v is TTSVoice => !!v);
  }

  protected engineVoice(voiceId: string) {
    return { voice: voiceId.slice(VOICE_PREFIX.length) };
  }

  protected isAppDefault(voiceId: string) {
    return voiceId === this.#defaultVoice;
  }
}
