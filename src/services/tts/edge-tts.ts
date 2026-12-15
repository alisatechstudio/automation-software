import { EdgeTTS } from 'node-edge-tts';
// @ts-ignore
import {
  TRUSTED_CLIENT_TOKEN,
  generateSecMsGecToken_V2,
  SEC_MS_GEC_VERSION_V2,
  CHROMIUM_FULL_VERSION,
} from 'node-edge-tts/dist/drm.js';
import { SynthesisOptions, TtsConnectionStatus, TtsSynthesisResult, WordTiming } from './types.js';
import { cleanSpeechScript, isBengaliText } from './cleaner.js';

let WS: any = globalThis.WebSocket;
try {
  const wsMod = await import('ws');
  WS = wsMod.WebSocket || wsMod.default || globalThis.WebSocket;
} catch {
  WS = globalThis.WebSocket;
}

let HttpsProxyAgent: any = undefined;
try {
  const proxyMod = await import('https-proxy-agent');
  HttpsProxyAgent = proxyMod.HttpsProxyAgent;
} catch {}

(EdgeTTS.prototype as any)._connectWebSocket = async function (): Promise<any> {
  const TargetWS = WS || globalThis.WebSocket;
  const wsConnect = new TargetWS(
    `wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${generateSecMsGecToken_V2()}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION_V2}`,
    {
      origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      headers: {
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_FULL_VERSION.split('.')[0]}.0.0.0 Safari/537.36 Edg/${CHROMIUM_FULL_VERSION.split('.')[0]}.0.0.0`,
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      agent: this.proxy && HttpsProxyAgent ? new HttpsProxyAgent(this.proxy) : undefined,
    }
  );

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('Timed out while connecting to Edge TTS'));
      wsConnect.terminate();
    }, this.timeout || 15000);

    const onOpen = () => {
      clearTimeout(timeout);
      resolve(wsConnect);
    };
    const onError = (error: any) => {
      clearTimeout(timeout);
      reject(error);
    };
    const onClose = () => {
      clearTimeout(timeout);
      wsConnect.off('open', onOpen);
      wsConnect.off('error', onError);
      reject(new Error('WebSocket closed before the connection was established'));
    };

    wsConnect.once('open', onOpen);
    wsConnect.on('error', onError);
    wsConnect.once('close', onClose);
  });
};

export class EdgeTtsService {
  public static readonly BENGALI_VOICE = 'bn-BD-NabanitaNeural';
  public static readonly ENGLISH_VOICE = 'en-US-GuyNeural';

  public cleanDescription(description?: string, headline?: string): string {
    return cleanSpeechScript(description, headline);
  }

  public async synthesize(text: string, options?: SynthesisOptions): Promise<Buffer | null> {
    const res = await this.synthesizeWithTimings(text, options);
    return res?.audio ?? null;
  }

  public async synthesizeWithTimings(
    text: string,
    options?: SynthesisOptions
  ): Promise<TtsSynthesisResult | null> {
    const cleanText = (text || '').trim();
    if (!cleanText) return null;

    const isEn = options?.isEnglish !== undefined ? options.isEnglish : !isBengaliText(cleanText);
    const voice = options?.voice || (isEn ? EdgeTtsService.ENGLISH_VOICE : EdgeTtsService.BENGALI_VOICE);

    console.log(`[EdgeTTS] 🎙️ Synthesizing (${voice}): "${cleanText.substring(0, 50)}..."`);

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const tts = new EdgeTTS({
          voice,
          lang: isEn ? 'en-US' : 'bn-BD',
          outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
          saveSubtitles: true,
          timeout: 15000,
        });

        const audioChunks: Buffer[] = [];
        const wordTimings: WordTiming[] = [];

        for await (const chunk of tts.streamAudio(cleanText)) {
          if (Buffer.isBuffer(chunk)) {
            audioChunks.push(chunk);
          } else if (chunk && typeof chunk === 'object' && typeof chunk.part === 'string') {
            const word = chunk.part.trim();
            const startSec = Number(chunk.start) / 1000;
            const endSec = Number(chunk.end) / 1000;
            if (word && Number.isFinite(startSec) && Number.isFinite(endSec)) {
              wordTimings.push({
                word,
                startSec: Math.max(0, startSec),
                endSec: Math.max(startSec + 0.02, endSec),
              });
            }
          }
        }

        const buffer = Buffer.concat(audioChunks);
        if (buffer.length < 500) {
          console.warn(`[EdgeTTS] Attempt ${attempt}: Generated buffer too small (${buffer.length} bytes)`);
          continue;
        }

        console.log(
          `[EdgeTTS] ✅ Voiceover generated successfully (${buffer.length} bytes, ${wordTimings.length} word boundaries, voice: ${voice})`
        );
        return {
          audio: buffer,
          provider: 'EdgeTTS',
          ...(wordTimings.length > 0 ? { wordTimings } : {}),
        };
      } catch (err: any) {
        console.warn(`[EdgeTTS] Attempt ${attempt} failed: ${err.message || err}`);
        if (attempt < 3) {
          const delay = attempt * 2000;
          console.log(`[EdgeTTS] Retrying in ${delay}ms...`);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }

    console.warn(`[EdgeTTS] ❌ All synthesis attempts failed for voice: ${voice}`);
    return null;
  }

  public async testConnection(): Promise<TtsConnectionStatus> {
    try {
      const audio = await this.synthesize('এটি সংবাদ পরীক্ষার একটি বার্তা।', {
        voice: EdgeTtsService.BENGALI_VOICE,
        isEnglish: false,
      });

      if (audio && audio.length > 500) {
        return {
          available: true,
          activeProvider: 'Edge TTS',
          voice: EdgeTtsService.BENGALI_VOICE,
          message: 'Microsoft Edge Neural TTS is active and generating speech.',
        };
      }

      return {
        available: false,
        activeProvider: 'Edge TTS',
        message: 'Edge TTS synthesis returned empty buffer.',
      };
    } catch (err: any) {
      return {
        available: false,
        activeProvider: 'Edge TTS',
        message: `Edge TTS connection error: ${err.message || err}`,
      };
    }
  }
}
