// CosyVoice (io.github.kazeevn.cosyvoice): Fun-CosyVoice 3 on the device, with
// the voices built into the app and those cloned in it. A voice is a recording
// that the model imitates in any of its languages, so each is offered once per
// language, as the app's system engine does: `cosyvoice:<language>:<voice>`.

import { invoke } from '@tauri-apps/api/core';
import type { TTSVoice } from '../types';
import { OnDeviceSpeechProvider } from './onDevice';

const VOICE_PREFIX = 'cosyvoice:';

const parseVoiceId = (voiceId: string) => {
  const [language = '', ...voice] = voiceId.slice(VOICE_PREFIX.length).split(':');
  return { language, voice: voice.join(':') };
};

export class CosyVoiceSpeechProvider extends OnDeviceSpeechProvider {
  readonly id = 'cosyvoice';
  readonly label = 'CosyVoice';
  // Hardly faster than playback, and slower than it for a short sentence: a
  // run of those (dialogue) lives off what longer ones left ready.
  protected override readonly readyAhead = 6;
  // If the next sentence is short, the language model can start a third
  // while the first is still rendering.
  protected override readonly inFlight = 3;
  // Short replies often repeat. Play the same clip again without waiting
  // behind the three sentences already submitted to the engine.
  readonly recentClipLimit = 6;
  #defaultVoice = '';

  protected async listVoices() {
    const { voices, names, languages, defaultVoice } = await invoke<{
      voices: string[];
      names: string[];
      languages: string[];
      defaultVoice: string;
    }>('plugin:native-tts|cosyvoice_voices');
    this.#defaultVoice = defaultVoice;
    return languages.flatMap((lang) =>
      voices.map(
        (voice, i): TTSVoice => ({
          id: `${VOICE_PREFIX}${lang}:${voice}`,
          name: names[i] ?? voice,
          lang,
          literalName: true,
        }),
      ),
    );
  }

  protected engineVoice(voiceId: string) {
    return parseVoiceId(voiceId);
  }

  protected isAppDefault(voiceId: string) {
    return parseVoiceId(voiceId).voice === this.#defaultVoice;
  }
}
