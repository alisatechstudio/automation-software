import { config } from '../../config/env.js';
import { resolveTtsLanguage } from './cleaner.js';
import { isTtsProviderQuarantined, postTtsAudioRequest, quarantineTtsProvider } from './http.js';
import { SynthesisOptions, TtsSynthesisResult, WordTiming } from './types.js';

interface ElevenLabsAlignment {
  characters?: string[];
  character_start_times_seconds?: number[];
  character_end_times_seconds?: number[];
}

/**
 * Collapse ElevenLabs per-character alignment arrays into word-level timings
 * by grouping contiguous non-whitespace characters.
 */
export function extractElevenLabsWordTimings(alignment?: ElevenLabsAlignment | null): WordTiming[] {
  const chars = alignment?.characters;
  const starts = alignment?.character_start_times_seconds;
  const ends = alignment?.character_end_times_seconds;
  if (!Array.isArray(chars) || !Array.isArray(starts) || !Array.isArray(ends)) return [];
  const len = Math.min(chars.length, starts.length, ends.length);
  if (len === 0) return [];

  const timings: WordTiming[] = [];
  let word = '';
  let wordStart = 0;
  let wordEnd = 0;

  const flush = () => {
    const trimmed = word.trim();
    if (trimmed && Number.isFinite(wordStart) && Number.isFinite(wordEnd)) {
      timings.push({
        word: trimmed,
        startSec: Math.max(0, wordStart),
        endSec: Math.max(wordStart + 0.02, wordEnd),
      });
    }
    word = '';
  };

  for (let i = 0; i < len; i++) {
    const ch = String(chars[i] ?? '');
    const s = Number(starts[i]);
    const e = Number(ends[i]);
    if (!ch || /^\s+$/.test(ch)) {
      flush();
      continue;
    }
    if (!word) {
      wordStart = Number.isFinite(s) ? s : wordEnd;
    }
    word += ch;
    if (Number.isFinite(e)) {
      wordEnd = e;
    } else if (Number.isFinite(s)) {
      wordEnd = s + 0.02;
    }
  }
  flush();
  return timings;
}

/**
 * Text-to-Speech adapter for the ElevenLabs REST API (`eleven_v3` by default for English & Bangla).
 */
export class ElevenLabsTtsService {
  private apiKey: string;
  private baseUrl: string;
  private modelId: string;
  private englishVoiceId: string;
  private banglaVoiceId: string;

  constructor() {
    this.apiKey = (config.ELEVENLABS_API_KEY || '').trim();
    this.baseUrl = (config.ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io/v1').replace(/\/+$/, '');
    this.modelId = config.ELEVENLABS_MODEL_ID || 'eleven_v3';
    this.englishVoiceId = config.ELEVENLABS_VOICE_ID || 'onwK4e9ZLuTAKqWW03F9';
    this.banglaVoiceId = config.ELEVENLABS_VOICE_ID_BN || this.englishVoiceId;
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  public getDefaultVoice(isEnglish: boolean = true): string {
    return isEnglish ? this.englishVoiceId : this.banglaVoiceId;
  }

  public async synthesizeWithTimings(
    text: string,
    options?: SynthesisOptions
  ): Promise<TtsSynthesisResult | null> {
    const cleanText = (text || '').trim();
    if (!cleanText || !this.isConfigured() || isTtsProviderQuarantined('ElevenLabs')) return null;

    const { isEnglish, languageCode } = resolveTtsLanguage(cleanText, options?.isEnglish);
    const voiceId = options?.voice || this.getDefaultVoice(isEnglish);
    const modelId = !isEnglish && this.modelId === 'eleven_multilingual_v2' ? 'eleven_v3' : this.modelId;

    console.log(
      `[ElevenLabs] 🎙️ Synthesizing voiceover with timestamps (${modelId} / ${languageCode} / ${voiceId}): "${cleanText.substring(0, 50)}..."`
    );

    try {
      const response = await fetch(
        `${this.baseUrl}/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=mp3_44100_128`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': this.apiKey,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            text: cleanText,
            model_id: modelId,
            language_code: languageCode,
            voice_settings: {
              stability: 0.5,
              similarity_boost: 0.75,
            },
          }),
          signal: AbortSignal.timeout(20000),
        }
      );

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        const snippet = errText.replace(/\s+/g, ' ').slice(0, 240) || response.statusText;
        const quotaExhausted =
          response.status === 429 &&
          /insufficient_quota|no credits remaining|billing hard limit/i.test(errText);
        if ([401, 402, 403].includes(response.status) || quotaExhausted) {
          quarantineTtsProvider('ElevenLabs', `HTTP ${response.status}: ${snippet}`);
          console.warn(
            `[ElevenLabs] ⛔ Disabled for this process after HTTP ${response.status} — falling through to the next TTS provider.`
          );
          return null;
        }
        // Fallback to plain audio endpoint when /with-timestamps isn't supported.
        const audio = await this.synthesize(cleanText, options);
        return audio ? { audio, provider: 'ElevenLabs' } : null;
      }

      const payload = (await response.json()) as any;
      if (typeof payload?.audio_base64 === 'string' && payload.audio_base64.length > 0) {
        const audio = Buffer.from(payload.audio_base64, 'base64');
        if (audio.length > 500) {
          const wordTimings = extractElevenLabsWordTimings(payload.alignment || payload.normalized_alignment);
          console.log(
            `[ElevenLabs] ✅ Voiceover generated successfully (${audio.length} bytes, ${wordTimings.length} word timings, lang: ${languageCode})`
          );
          return {
            audio,
            provider: 'ElevenLabs',
            ...(wordTimings.length > 0 ? { wordTimings } : {}),
          };
        }
      }
    } catch (err: any) {
      console.warn(`[ElevenLabs] ⚠️ /with-timestamps error, retrying audio-only: ${err?.message || err}`);
    }

    const audio = await this.synthesize(cleanText, options);
    return audio ? { audio, provider: 'ElevenLabs' } : null;
  }

  public async synthesize(text: string, options?: SynthesisOptions): Promise<Buffer | null> {
    const cleanText = (text || '').trim();
    if (!cleanText || !this.isConfigured()) return null;

    const { isEnglish, languageCode } = resolveTtsLanguage(cleanText, options?.isEnglish);
    const voiceId = options?.voice || this.getDefaultVoice(isEnglish);
    // eleven_multilingual_v2 does not support Bengali; upgrade automatically to eleven_v3 for Bangla text.
    const modelId = !isEnglish && this.modelId === 'eleven_multilingual_v2' ? 'eleven_v3' : this.modelId;

    console.log(
      `[ElevenLabs] 🎙️ Synthesizing voiceover (${modelId} / ${languageCode} / ${voiceId}): "${cleanText.substring(0, 50)}..."`
    );

    return postTtsAudioRequest({
      providerName: 'ElevenLabs',
      url: `${this.baseUrl}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
      headers: {
        'xi-api-key': this.apiKey,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: {
        text: cleanText,
        model_id: modelId,
        language_code: languageCode,
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.75,
        },
      },
      successDetail: `lang: ${languageCode}, voice: ${voiceId}`,
    });
  }
}
