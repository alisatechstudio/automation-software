import { config } from '../../config/env.js';
import { resolveTtsLanguage } from './cleaner.js';
import { SynthesisOptions } from './types.js';

/**
 * Google Gemini TTS adapter with prebuilt voices such as `Charon`.
 *
 * Uses the direct generativelanguage.googleapis.com endpoint with a key from
 * config_variables (the same Google key pool used elsewhere in the project).
 * Gemini returns inline base64 audio — WAV for the 3.x TTS models, raw L16 PCM
 * for the 2.5 preview models — so both formats are normalized here.
 */
export class GeminiTtsService {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly voice: string;
  private readonly fallbackModel: string;

  constructor() {
    this.apiKey = (config.GEMINI_TTS_API_KEY || '').trim();
    this.baseUrl = (
      config.GEMINI_TTS_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta'
    ).replace(/\/+$/, '');
    this.model = config.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
    this.voice = config.GEMINI_TTS_VOICE || 'Charon';
    this.fallbackModel =
      process.env.GEMINI_TTS_FALLBACK_MODEL || 'gemini-3.1-flash-tts-preview';
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  public getDefaultVoice(): string {
    return this.voice;
  }

  /** Wrap raw L16 PCM in a RIFF/WAV header; pass a real WAV through untouched. */
  private normalizeAudio(b64: string, mime: string): Buffer | null {
    const raw = Buffer.from(b64, 'base64');
    if (raw.length <= 500) return null;
    if (raw.toString('ascii', 0, 4) === 'RIFF') return raw;

    const rateMatch = mime.match(/rate=(\d+)/i);
    const sampleRate = Number(rateMatch?.[1] || 24000);
    const channels = 1;
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + raw.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * channels * 2, 28);
    header.writeUInt16LE(channels * 2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(raw.length, 40);
    return Buffer.concat([header, raw]);
  }

  public async synthesize(text: string, options?: SynthesisOptions): Promise<Buffer | null> {
    const cleanText = (text || '').trim();
    if (!cleanText || !this.isConfigured()) return null;

    const { isEnglish } = resolveTtsLanguage(cleanText, options?.isEnglish);
    console.log(
      `[Gemini TTS] 🎙️ ${this.voice} (${isEnglish ? 'en' : 'bn'} / ${this.model}): "${cleanText.substring(0, 50)}..."`
    );

    // Gemini's newest TTS model can return 503 under load. Try the configured
    // model first, then a stable preview model with the same Charon voice,
    // before letting the outer chain fall through to another provider.
    const models = [this.model, this.fallbackModel].filter(
      (m, i, all) => m && all.indexOf(m) === i
    );
    let lastError = '';

    for (const model of models) {
      const url = `${this.baseUrl}/models/${model}:generateContent?key=${encodeURIComponent(
        this.apiKey
      )}`;
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: cleanText }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: options?.voice || this.voice },
                },
              },
            },
          }),
          signal: AbortSignal.timeout(90000),
        });
      } catch (err: any) {
        lastError = String(err?.message || err);
        continue;
      }

      const body = await response.text();
      if (!response.ok) {
        lastError = `HTTP ${response.status}: ${body.replace(/\s+/g, ' ').slice(0, 160)}`;
        continue;
      }

      const parsed = JSON.parse(body) as any;
      const part = (parsed?.candidates?.[0]?.content?.parts || []).find(
        (p: any) => p?.inlineData?.data
      );
      if (!part) continue;

      const audio = this.normalizeAudio(
        part.inlineData.data,
        String(part.inlineData.mimeType || '')
      );
      if (audio) {
        console.log(`[Gemini TTS] ✅ Voiceover generated (${audio.length} bytes, ${this.voice} / ${model})`);
        return audio;
      }
    }

    throw new Error(`Gemini TTS failed: ${lastError || 'no audio returned'}`);
  }
}
