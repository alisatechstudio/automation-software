import { CartesiaTtsService } from './cartesia.js';
import { isBengaliText, resolveTtsLanguage } from './cleaner.js';
import { EasyVoiceTtsService } from './easyvoice.js';
import { EdgeTtsService } from './edge-tts.js';
import { ElevenLabsTtsService } from './elevenlabs.js';
import { FreeLlmApiTtsService } from './freellmapi.js';
import { getTtsProviderQuarantine, isTtsProviderQuarantined } from './http.js';
import { MurfTtsService } from './murf.js';
import { SynthesisOptions, TtsConnectionStatus } from './types.js';

interface TtsProviderStep {
  name: string;
  enabled: boolean;
  synthesize: () => Promise<Buffer | null>;
}

/** Providers that can be force-disabled via TTS_DISABLED_PROVIDERS=FreeLLMAPI,Cartesia. */
function disabledProviders(): Set<string> {
  return new Set(
    (process.env.TTS_DISABLED_PROVIDERS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

/**
 * A provider is usable when it is configured, not manually disabled, and not
 * quarantined after answering with a fatal HTTP status during this process.
 */
function providerUsable(name: string, configured: boolean): boolean {
  if (!configured) return false;
  if (disabledProviders().has(name.toLowerCase())) return false;
  return !isTtsProviderQuarantined(name);
}

/**
 * Unified TTS orchestrator with multi-provider fallback:
 * ElevenLabs -> Cartesia -> Murf AI -> FreeLLMAPI -> EasyVoice / Microsoft Edge TTS.
 *
 * FreeLLMAPI sits *after* the dedicated voice APIs: it is an OpenAI-compatible
 * chat router, and most of its upstreams have no `/audio/speech` route, so
 * putting it first made every reel pay a failing round-trip before reaching a
 * provider that works. Providers that answer with a fatal HTTP status are
 * quarantined for the process (see tts/http.ts), and `TTS_DISABLED_PROVIDERS`
 * can pin the order manually.
 */
export class UnifiedTtsService {
  private freeLlmApiTts: FreeLlmApiTtsService;
  private elevenLabsTts: ElevenLabsTtsService;
  private cartesiaTts: CartesiaTtsService;
  private murfTts: MurfTtsService;
  private easyVoiceTts: EasyVoiceTtsService;
  private edgeTts: EdgeTtsService;
  /** Provider that produced the most recent successful buffer. */
  public lastUsedProvider: string | null = null;

  constructor() {
    this.freeLlmApiTts = new FreeLlmApiTtsService();
    this.elevenLabsTts = new ElevenLabsTtsService();
    this.cartesiaTts = new CartesiaTtsService();
    this.murfTts = new MurfTtsService();
    this.easyVoiceTts = new EasyVoiceTtsService();
    this.edgeTts = new EdgeTtsService();
  }

  public isBengali(text: string): boolean {
    return isBengaliText(text);
  }

  public cleanDescription(description?: string, headline?: string): string {
    return this.edgeTts.cleanDescription(description, headline);
  }

  public async synthesize(
    text: string,
    options?: SynthesisOptions
  ): Promise<Buffer | null> {
    const cleanText = (text || '').trim();
    if (!cleanText) return null;

    const { isEnglish } = resolveTtsLanguage(cleanText, options?.isEnglish);

    if (options?.provider && options.provider !== 'auto') {
      return this.synthesizeWithExplicitProvider(cleanText, options.provider, {
        ...options,
        isEnglish,
      });
    }

    // Strip provider-specific voice overrides in auto fallback mode so each provider uses its native voice.
    const { voice: _ignoredVoice, ...autoOptions } = options || {};
    const stepOptions: SynthesisOptions = { ...autoOptions, isEnglish };

    const primaryCloudSteps: TtsProviderStep[] = [
      {
        name: 'ElevenLabs',
        enabled: providerUsable('ElevenLabs', this.elevenLabsTts.isConfigured()),
        synthesize: () => this.elevenLabsTts.synthesize(cleanText, stepOptions),
      },
      {
        name: 'Cartesia',
        enabled: providerUsable('Cartesia', this.cartesiaTts.isConfigured()),
        synthesize: () => this.cartesiaTts.synthesize(cleanText, stepOptions),
      },
      {
        name: 'MurfAI',
        enabled: providerUsable('MurfAI', this.murfTts.isConfigured()),
        synthesize: () => this.murfTts.synthesize(cleanText, stepOptions),
      },
      {
        name: 'FreeLLMAPI',
        enabled: providerUsable('FreeLLMAPI', this.freeLlmApiTts.isConfigured()),
        synthesize: () => this.freeLlmApiTts.synthesize(cleanText, stepOptions),
      },
    ];

    const fallbackSteps: TtsProviderStep[] = isEnglish
      ? [
          {
            name: 'EasyVoice',
            enabled: providerUsable('EasyVoice', this.easyVoiceTts.isConfigured()),
            synthesize: () => this.easyVoiceTts.synthesize(cleanText, stepOptions),
          },
          {
            name: 'EdgeTTS',
            enabled: providerUsable('EdgeTTS', true),
            synthesize: () =>
              this.edgeTts.synthesize(cleanText, {
                ...stepOptions,
                voice: EdgeTtsService.ENGLISH_VOICE,
              }),
          },
        ]
      : [
          {
            name: 'EdgeTTS',
            enabled: providerUsable('EdgeTTS', true),
            synthesize: () =>
              this.edgeTts.synthesize(cleanText, {
                ...stepOptions,
                voice: EdgeTtsService.BENGALI_VOICE,
              }),
          },
          {
            name: 'EasyVoice',
            enabled: providerUsable('EasyVoice', this.easyVoiceTts.isConfigured()),
            synthesize: () => this.easyVoiceTts.synthesize(cleanText, stepOptions),
          },
        ];

    return this.runFallbackChain([...primaryCloudSteps, ...fallbackSteps], isEnglish ? 'English' : 'Bangla');
  }

  private async synthesizeWithExplicitProvider(
    text: string,
    provider: NonNullable<SynthesisOptions['provider']>,
    options: SynthesisOptions
  ): Promise<Buffer | null> {
    const result = await this.dispatchExplicitProvider(text, provider, options);
    if (result && result.length > 500) {
      this.lastUsedProvider = provider;
    }
    return result;
  }

  private async dispatchExplicitProvider(
    text: string,
    provider: NonNullable<SynthesisOptions['provider']>,
    options: SynthesisOptions
  ): Promise<Buffer | null> {
    switch (provider) {
      case 'freellmapi':
        return this.freeLlmApiTts.synthesize(text, options);
      case 'elevenlabs':
        return this.elevenLabsTts.synthesize(text, options);
      case 'cartesia':
        return this.cartesiaTts.synthesize(text, options);
      case 'murf':
        return this.murfTts.synthesize(text, options);
      case 'easyvoice':
        return this.easyVoiceTts.synthesize(text, options);
      case 'edgetts':
        return this.edgeTts.synthesize(text, {
          ...options,
          voice:
            options.voice ||
            (options.isEnglish ? EdgeTtsService.ENGLISH_VOICE : EdgeTtsService.BENGALI_VOICE),
        });
      default:
        return null;
    }
  }

  private async runFallbackChain(steps: TtsProviderStep[], languageLabel: string): Promise<Buffer | null> {
    const enabledSteps = steps.filter((s) => s.enabled);

    for (let i = 0; i < enabledSteps.length; i++) {
      const step = enabledSteps[i];
      const nextStep = enabledSteps[i + 1];
      try {
        const audioBuffer = await step.synthesize();
        if (audioBuffer && audioBuffer.length > 500) {
          this.lastUsedProvider = step.name;
          return audioBuffer;
        }
        if (nextStep) {
          console.warn(
            `[UnifiedTtsService] ⚠️ ${step.name} returned empty buffer (${languageLabel}), falling back to ${nextStep.name}...`
          );
        }
      } catch (err: any) {
        if (nextStep) {
          console.warn(
            `[UnifiedTtsService] ⚠️ ${step.name} failed (${languageLabel}): ${err?.message || err} -> falling back to ${nextStep.name}...`
          );
        } else {
          console.warn(`[UnifiedTtsService] ❌ ${step.name} failed (${languageLabel}): ${err?.message || err}`);
        }
      }
    }

    return null;
  }

  public async testConnection(): Promise<TtsConnectionStatus> {
    const edgeStatus = await this.edgeTts.testConnection();
    const quarantine = getTtsProviderQuarantine();
    const manuallyDisabled = [...disabledProviders()];

    const elConfigured = providerUsable('ElevenLabs', this.elevenLabsTts.isConfigured());
    const cartesiaConfigured = providerUsable('Cartesia', this.cartesiaTts.isConfigured());
    const murfConfigured = providerUsable('MurfAI', this.murfTts.isConfigured());
    const freeLlmConfigured = providerUsable('FreeLLMAPI', this.freeLlmApiTts.isConfigured());
    const evConfigured = providerUsable('EasyVoice', this.easyVoiceTts.isConfigured());
    const edgeConfigured = providerUsable('EdgeTTS', edgeStatus.available);

    // Mirrors the order used by synthesize() for English (Bengali swaps the last two).
    const activeChain = [
      elConfigured ? 'ElevenLabs' : null,
      cartesiaConfigured ? 'Cartesia' : null,
      murfConfigured ? 'Murf AI' : null,
      freeLlmConfigured ? 'FreeLLMAPI' : null,
      evConfigured ? 'EasyVoice' : null,
      edgeConfigured ? 'Edge TTS' : null,
    ].filter(Boolean) as string[];

    const notes: string[] = [];
    if (Object.keys(quarantine).length > 0) {
      notes.push(`quarantined: ${Object.entries(quarantine).map(([k, v]) => `${k} (${v})`).join(', ')}`);
    }
    if (manuallyDisabled.length > 0) {
      notes.push(`disabled via TTS_DISABLED_PROVIDERS: ${manuallyDisabled.join(', ')}`);
    }
    if (this.lastUsedProvider) {
      notes.push(`last success: ${this.lastUsedProvider}`);
    }

    return {
      available: activeChain.length > 0,
      activeProvider: activeChain.join(' -> ') || 'None',
      voice: `ElevenLabs (${this.elevenLabsTts.getDefaultVoice(true)}) / Cartesia (${this.cartesiaTts.getDefaultVoice(false)}) / Murf (${this.murfTts.getDefaultVoice(true)}, ${this.murfTts.getDefaultVoice(false)}) / FreeLLMAPI (${this.freeLlmApiTts.getDefaultVoice(true) || 'default'}) / Edge (${EdgeTtsService.BENGALI_VOICE})`,
      message:
        `Priority chain: ElevenLabs -> Cartesia -> Murf AI -> FreeLLMAPI -> EasyVoice / Microsoft Edge TTS ` +
        `(${activeChain.length} active providers).` +
        (notes.length > 0 ? ` ${notes.join('; ')}.` : ''),
    };
  }
}

export {
  FreeLlmApiTtsService,
  ElevenLabsTtsService,
  CartesiaTtsService,
  MurfTtsService,
  EasyVoiceTtsService,
  EdgeTtsService,
};
export * from './types.js';
export * from './cleaner.js';
