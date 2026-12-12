import { config } from '../../config/env.js';
import { resolveTtsLanguage } from './cleaner.js';
import { postTtsAudioRequest } from './http.js';
import { SynthesisOptions } from './types.js';

/**
 * OpenAI TTS adapter (gpt-4o-mini-tts / tts-1 family).
 *
 * Kept separate from FreeLLMAPI: that provider is a router whose upstreams
 * often have no /audio/speech route. This one talks to api.openai.com directly
 * so a real OpenAI key works without depending on a third-party relay.
 */
export class OpenAITtsService {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly voice: string;

  constructor() {
    this.apiKey = (config.OPENAI_TTS_API_KEY || '').trim();
    this.baseUrl = (config.OPENAI_TTS_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.model = config.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';
    this.voice = config.OPENAI_TTS_VOICE || 'alloy';
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  public getDefaultVoice(): string {
    return this.voice;
  }

  public async synthesize(text: string, options?: SynthesisOptions): Promise<Buffer | null> {
    const cleanText = (text || '').trim();
    if (!cleanText || !this.isConfigured()) return null;

    const { isEnglish } = resolveTtsLanguage(cleanText, options?.isEnglish);
    console.log(
      `[OpenAI TTS] 🎙️ Synthesizing (${isEnglish ? 'en' : 'bn'} / ${this.model}): "${cleanText.substring(0, 50)}..."`
    );

    return postTtsAudioRequest({
      providerName: 'OpenAI',
      url: `${this.baseUrl}/audio/speech`,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: {
        model: this.model,
        input: cleanText,
        voice: options?.voice || this.voice,
        response_format: 'mp3',
      },
      timeoutMs: 60000,
    });
  }
}
