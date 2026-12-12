import { config } from '../../config/env.js';
import { resolveTtsLanguage } from './cleaner.js';
import { quarantineTtsProvider } from './http.js';
import { SynthesisOptions } from './types.js';

/**
 * SapieLab TTS adapter.
 *
 * Unlike the other providers this API is asynchronous: submitting a job returns
 * a task id, which must be polled until `completed` and then the resulting MP3
 * downloaded. Defaults use the engines that are actually enabled for the
 * account (Apex/Pulse are disabled on the free tier).
 */
export class SapieLabTtsService {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly englishVoiceId: string;
  private readonly banglaVoiceId: string;
  private readonly englishServer: string;
  private readonly banglaServer: string;
  private readonly model: string;
  private readonly banglaModel: string;
  private readonly maxWaitMs: number;

  constructor() {
    this.apiKey = (config.SAPIELAB_API_KEY || '').trim();
    this.baseUrl = (config.SAPIELAB_BASE_URL || 'https://api.sapielab.com').replace(/\/+$/, '');
    // These are provider voice IDs (not the public voice UUIDs) — the API
    // rejects the UUIDs with "Voice configuration is invalid or missing
    // provider ID".
    this.englishVoiceId =
      config.SAPIELAB_VOICE_ID || 'pn8ABB5WQQBNyhFA5uEG'; // Roman Sharp
    this.banglaVoiceId =
      config.SAPIELAB_VOICE_ID_BN || 'TMEKx8dp8tMyjFHMU2YO'; // Palak M
    this.englishServer = config.SAPIELAB_SERVER || 'tts-auralis-11l';
    this.banglaServer = config.SAPIELAB_SERVER_BN || 'tts-kotha-11l';
    this.model = config.SAPIELAB_MODEL || 'eleven_v3';
    this.banglaModel = config.SAPIELAB_MODEL_BN || 'eleven_v4';
    this.maxWaitMs = Number(process.env.SAPIELAB_MAX_WAIT_MS || 120000);
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  public getDefaultVoice(isEnglish: boolean): string {
    return isEnglish ? this.englishVoiceId : this.banglaVoiceId;
  }

  private headers(): Record<string, string> {
    return {
      'x-api-key': this.apiKey,
      'Content-Type': 'application/json',
    };
  }

  public async synthesize(text: string, options?: SynthesisOptions): Promise<Buffer | null> {
    const cleanText = (text || '').trim();
    if (!cleanText || !this.isConfigured()) return null;

    const { isEnglish } = resolveTtsLanguage(cleanText, options?.isEnglish);
    const voiceId =
      options?.voice || (isEnglish ? this.englishVoiceId : this.banglaVoiceId);
    const language = isEnglish ? 'en' : 'bn';

    const submit = await fetch(`${this.baseUrl}/v1/text-to-speech`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        title: `News reel ${language} ${Date.now()}`.slice(0, 100),
        text: cleanText,
        voiceId,
        model: isEnglish ? this.model : this.banglaModel,
        language,
        server: isEnglish ? this.englishServer : this.banglaServer,
      }),
      signal: AbortSignal.timeout(30000),
    });

    if (!submit.ok) {
      const body = (await submit.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
      const msg = `SapieLab submit HTTP ${submit.status}: ${body}`;
      if ([401, 402, 403, 404, 405, 501].includes(submit.status)) {
        quarantineTtsProvider('SapieLab', msg);
      }
      throw new Error(msg);
    }

    const submitted = (await submit.json()) as any;
    const taskId = submitted?.data?.task?.id;
    if (!taskId) {
      throw new Error('SapieLab submit returned no task id');
    }

    console.log(`[SapieLab] 🎙️ Synthesizing (${language}): "${cleanText.substring(0, 50)}..."`);

    const deadline = Date.now() + this.maxWaitMs;
    let audioUrl: string | null = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2500));
      const poll = await fetch(`${this.baseUrl}/v1/tasks/${taskId}`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(20000),
      });
      if (!poll.ok) {
        const body = (await poll.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
        const msg = `SapieLab poll HTTP ${poll.status}: ${body}`;
        if ([401, 402, 403, 404, 405, 501].includes(poll.status)) {
          quarantineTtsProvider('SapieLab', msg);
        }
        throw new Error(msg);
      }
      const pollBody = (await poll.json()) as any;
      const task = pollBody?.data?.task;
      const status = String(task?.status || '').toLowerCase();
      if (status === 'completed') {
        audioUrl = task?.result?.audioUrl || null;
        break;
      }
      if (status === 'failed') {
        throw new Error(`SapieLab task failed: ${task?.errorMessage || 'unknown error'}`);
      }
    }

    if (!audioUrl) {
      throw new Error(`SapieLab task ${taskId} did not finish within ${this.maxWaitMs}ms`);
    }

    const audioRes = await fetch(audioUrl, {
      headers: { 'x-api-key': this.apiKey },
      signal: AbortSignal.timeout(30000),
    });
    if (!audioRes.ok) {
      const msg = `SapieLab audio download HTTP ${audioRes.status}`;
      if ([401, 402, 403, 404, 405].includes(audioRes.status)) {
        quarantineTtsProvider('SapieLab', msg);
      }
      throw new Error(msg);
    }
    const audio = Buffer.from(await audioRes.arrayBuffer());
    if (audio.length <= 500) {
      throw new Error(`SapieLab returned audio that was too small (${audio.length} bytes)`);
    }
    console.log(`[SapieLab] ✅ Voiceover generated (${audio.length} bytes, ${language})`);
    return audio;
  }
}
