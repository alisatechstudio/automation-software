import { config } from '../../config/env.js';
import { resolveTtsLanguage } from './cleaner.js';
import { postTtsAudioRequest } from './http.js';
import { SynthesisOptions } from './types.js';

/**
 * Wraps raw PCM16 data in a RIFF/WAV header so the renderer can ffprobe the
 * exact voice duration (it cannot derive duration from bare PCM bytes).
 */
function pcmToWav(pcm: Buffer, sampleRate: number, channels: number): Buffer {
  const bytesPerSample = 2;
  const dataSize = pcm.length - (pcm.length % (channels * bytesPerSample));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  header.writeUInt16LE(channels * bytesPerSample, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcm.subarray(0, dataSize)]);
}

/**
 * OpenRouter TTS adapter for the free-tier HeyGen voice.
 *
 * `heygen/heygen-voice-1-turbo:free` costs no credits and returns raw PCM,
 * but only supports English (it rejects Bangla with HTTP 400). The service is
 * therefore intentionally English-only: synthesize() returns null for Bangla
 * so the chain moves on to a Bangla-capable provider instead of burning a call.
 */
export class OpenRouterTtsService {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly voice: string;
  private readonly sampleRate: number;
  private readonly channels: number;

  constructor() {
    this.apiKey = (config.OPENROUTER_TTS_API_KEY || '').trim();
    this.baseUrl = (config.OPENROUTER_TTS_BASE_URL || 'https://openrouter.ai/api/v1').replace(
      /\/+$/,
      ''
    );
    this.model = config.OPENROUTER_TTS_MODEL || 'heygen/heygen-voice-1-turbo:free';
    this.voice = config.OPENROUTER_TTS_VOICE || 'nadine';
    this.sampleRate = Number(process.env.OPENROUTER_TTS_SAMPLE_RATE || 44100);
    this.channels = Number(process.env.OPENROUTER_TTS_CHANNELS || 1);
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
    if (!isEnglish) return null; // free model has no Bangla support

    console.log(
      `[OpenRouter TTS] 🎙️ Free ${this.model} (${this.voice}): "${cleanText.substring(0, 50)}..."`
    );

    const pcm = await postTtsAudioRequest({
      providerName: 'OpenRouter',
      url: `${this.baseUrl}/audio/speech`,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: {
        model: this.model,
        input: cleanText,
        voice: options?.voice || this.voice,
        response_format: 'pcm',
      },
      timeoutMs: 60000,
    });
    if (!pcm) return null;

    return pcmToWav(pcm, this.sampleRate, this.channels);
  }
}
