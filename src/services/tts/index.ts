import { CartesiaTtsService } from './cartesia.js';
import { isBengaliText, resolveTtsLanguage } from './cleaner.js';
import { EasyVoiceTtsService } from './easyvoice.js';
import { EdgeTtsService } from './edge-tts.js';
import { ElevenLabsTtsService } from './elevenlabs.js';
import { FreeLlmApiTtsService } from './freellmapi.js';
import { getTtsProviderQuarantine, isTtsProviderQuarantined } from './http.js';
import { GeminiTtsService } from './gemini.js';
import { MurfTtsService } from './murf.js';
import { OpenAITtsService } from './openai.js';
import { OpenRouterTtsService } from './openrouter.js';
import { SapieLabTtsService } from './sapielab.js';
import { SynthesisOptions, TtsConnectionStatus, TtsSynthesisResult } from './types.js';

interface TtsProviderStep {
  name: string;
  enabled: boolean;
  synthesize: () => Promise<TtsSynthesisResult | null>;
}

async function wrapAudioOnly(
  provider: string,
  promise: Promise<Buffer | null>
): Promise<TtsSynthesisResult | null> {
  const audio = await promise;
  return audio ? { audio, provider } : null;
}

/**
 * Provider order is configurable from the database: `config_variables` rows are
 * loaded into process.env at boot, so TTS_PROVIDER_ORDER can be changed without
 * a deploy. Unknown names are ignored; omitted providers keep their default
 * position and no provider is duplicated.
 *
 * Default: MurfAI first (working, no per-request credits), then Cartesia, then
 * ElevenLabs. ElevenLabs used to be first, but with an exhausted quota it added
 * a guaranteed failing 401 round-trip to every reel before MurfAI ran. Keeping
 * it as a fallback means it is picked up automatically once credits exist,
 * without wasting a call while it cannot synthesize.
 */
const DEFAULT_PROVIDER_ORDER = [
  'MurfAI',
  'Gemini',
  'Cartesia',
  'SapieLab',
  'OpenRouter',
  'OpenAI',
  'ElevenLabs',
  'FreeLLMAPI',
  'EasyVoice',
  'EdgeTTS',
];

function configuredOrder(override?: string): string[] {
  const raw = (override || process.env.TTS_PROVIDER_ORDER || '')
    .split(/[,>-]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!raw.length) return DEFAULT_PROVIDER_ORDER;

  const known = DEFAULT_PROVIDER_ORDER.map((p) => p.toLowerCase());
  const named = raw.filter((name) => known.includes(name));
  if (!named.length) return DEFAULT_PROVIDER_ORDER;

  // Listed providers come first in the given order; the rest follow in the
  // default order so the chain never silently loses a provider.
  return [
    ...named.map((n) => DEFAULT_PROVIDER_ORDER[known.indexOf(n)]),
    ...DEFAULT_PROVIDER_ORDER.filter((p) => !named.includes(p.toLowerCase())),
  ];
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
 * Unified TTS orchestrator with multi-provider fallback.
 *
 * Default order: MurfAI -> Cartesia -> ElevenLabs -> FreeLLMAPI ->
 * EasyVoice / Microsoft Edge TTS. The order is overridable at runtime via
 * TTS_PROVIDER_ORDER in `config_variables`.
 *
 * MurfAI goes first because it is stable and has no per-request credit limit.
 * ElevenLabs is a fallback: with an exhausted quota it added a guaranteed
 * failing 401 round-trip to every reel when placed first. FreeLLMAPI sits late
 * because it is an OpenAI-compatible chat router and most of its upstreams have
 * no `/audio/speech` route. Providers that answer with a fatal HTTP status are
 * quarantined for the process (see tts/http.ts).
 */
export class UnifiedTtsService {
  private freeLlmApiTts: FreeLlmApiTtsService;
  private elevenLabsTts: ElevenLabsTtsService;
  private cartesiaTts: CartesiaTtsService;
  private geminiTts: GeminiTtsService;
  private murfTts: MurfTtsService;
  private sapieLabTts: SapieLabTtsService;
  private openAiTts: OpenAITtsService;
  private openRouterTts: OpenRouterTtsService;
  private easyVoiceTts: EasyVoiceTtsService;
  private edgeTts: EdgeTtsService;
  /** Provider that produced the most recent successful buffer. */
  public lastUsedProvider: string | null = null;

  constructor() {
    this.freeLlmApiTts = new FreeLlmApiTtsService();
    this.elevenLabsTts = new ElevenLabsTtsService();
    this.cartesiaTts = new CartesiaTtsService();
    this.geminiTts = new GeminiTtsService();
    this.murfTts = new MurfTtsService();
    this.sapieLabTts = new SapieLabTtsService();
    this.openAiTts = new OpenAITtsService();
    this.openRouterTts = new OpenRouterTtsService();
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
    const res = await this.synthesizeWithTimings(text, options);
    return res?.audio ?? null;
  }

  public async synthesizeWithTimings(
    text: string,
    options?: SynthesisOptions
  ): Promise<TtsSynthesisResult | null> {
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

    // Every provider is declared once here, then ordered by TTS_PROVIDER_ORDER
    // (from the database) so the chain can be rearranged without a redeploy.
    const allSteps: Record<string, TtsProviderStep> = {
      ElevenLabs: {
        name: 'ElevenLabs',
        enabled: providerUsable('ElevenLabs', this.elevenLabsTts.isConfigured()),
        synthesize: () => this.elevenLabsTts.synthesizeWithTimings(cleanText, stepOptions),
      },
      Gemini: {
        name: 'Gemini',
        enabled: providerUsable('Gemini', this.geminiTts.isConfigured()),
        synthesize: () => wrapAudioOnly('Gemini', this.geminiTts.synthesize(cleanText, stepOptions)),
      },
      Cartesia: {
        name: 'Cartesia',
        enabled: providerUsable('Cartesia', this.cartesiaTts.isConfigured()),
        synthesize: () => wrapAudioOnly('Cartesia', this.cartesiaTts.synthesize(cleanText, stepOptions)),
      },
      SapieLab: {
        name: 'SapieLab',
        enabled: providerUsable('SapieLab', this.sapieLabTts.isConfigured()),
        synthesize: () => wrapAudioOnly('SapieLab', this.sapieLabTts.synthesize(cleanText, stepOptions)),
      },
      OpenAI: {
        name: 'OpenAI',
        enabled: providerUsable('OpenAI', this.openAiTts.isConfigured()),
        synthesize: () => wrapAudioOnly('OpenAI', this.openAiTts.synthesize(cleanText, stepOptions)),
      },
      OpenRouter: {
        name: 'OpenRouter',
        enabled: providerUsable('OpenRouter', this.openRouterTts.isConfigured()),
        synthesize: () => wrapAudioOnly('OpenRouter', this.openRouterTts.synthesize(cleanText, stepOptions)),
      },
      MurfAI: {
        name: 'MurfAI',
        enabled: providerUsable('MurfAI', this.murfTts.isConfigured()),
        synthesize: () => wrapAudioOnly('MurfAI', this.murfTts.synthesize(cleanText, stepOptions)),
      },
      FreeLLMAPI: {
        name: 'FreeLLMAPI',
        enabled: providerUsable('FreeLLMAPI', this.freeLlmApiTts.isConfigured()),
        synthesize: () => wrapAudioOnly('FreeLLMAPI', this.freeLlmApiTts.synthesize(cleanText, stepOptions)),
      },
      EasyVoice: {
        name: 'EasyVoice',
        enabled: providerUsable('EasyVoice', this.easyVoiceTts.isConfigured()),
        synthesize: () => wrapAudioOnly('EasyVoice', this.easyVoiceTts.synthesize(cleanText, stepOptions)),
      },
      EdgeTTS: {
        name: 'EdgeTTS',
        enabled: providerUsable('EdgeTTS', true),
        synthesize: () =>
          this.edgeTts.synthesizeWithTimings(cleanText, {
            ...stepOptions,
            voice: isEnglish ? EdgeTtsService.ENGLISH_VOICE : EdgeTtsService.BENGALI_VOICE,
          }),
      },
    };

    const steps = configuredOrder(stepOptions.providerOrder)
      .map((name) => allSteps[name])
      .filter((step): step is TtsProviderStep => Boolean(step));

    return this.runFallbackChain(steps, isEnglish ? 'English' : 'Bangla');
  }

  private async synthesizeWithExplicitProvider(
    text: string,
    provider: NonNullable<SynthesisOptions['provider']>,
    options: SynthesisOptions
  ): Promise<TtsSynthesisResult | null> {
    const result = await this.dispatchExplicitProvider(text, provider, options);
    if (result && result.audio.length > 500) {
      this.lastUsedProvider = provider;
      return result;
    }
    return null;
  }

  private async dispatchExplicitProvider(
    text: string,
    provider: NonNullable<SynthesisOptions['provider']>,
    options: SynthesisOptions
  ): Promise<TtsSynthesisResult | null> {
    switch (provider) {
      case 'gemini':
        return wrapAudioOnly('Gemini', this.geminiTts.synthesize(text, options));
      case 'freellmapi':
        return wrapAudioOnly('FreeLLMAPI', this.freeLlmApiTts.synthesize(text, options));
      case 'elevenlabs':
        return this.elevenLabsTts.synthesizeWithTimings(text, options);
      case 'cartesia':
        return wrapAudioOnly('Cartesia', this.cartesiaTts.synthesize(text, options));
      case 'sapielab':
        return wrapAudioOnly('SapieLab', this.sapieLabTts.synthesize(text, options));
      case 'openai':
        return wrapAudioOnly('OpenAI', this.openAiTts.synthesize(text, options));
      case 'openrouter':
        return wrapAudioOnly('OpenRouter', this.openRouterTts.synthesize(text, options));
      case 'murf':
        return wrapAudioOnly('MurfAI', this.murfTts.synthesize(text, options));
      case 'easyvoice':
        return wrapAudioOnly('EasyVoice', this.easyVoiceTts.synthesize(text, options));
      case 'edgetts':
        return this.edgeTts.synthesizeWithTimings(text, {
          ...options,
          voice:
            options.voice ||
            (options.isEnglish ? EdgeTtsService.ENGLISH_VOICE : EdgeTtsService.BENGALI_VOICE),
        });
      default:
        return null;
    }
  }

  private async runFallbackChain(
    steps: TtsProviderStep[],
    languageLabel: string
  ): Promise<TtsSynthesisResult | null> {
    const enabledSteps = steps.filter((s) => s.enabled);

    for (let i = 0; i < enabledSteps.length; i++) {
      const step = enabledSteps[i];
      const nextStep = enabledSteps[i + 1];
      try {
        const result = await step.synthesize();
        if (result && result.audio.length > 500) {
          this.lastUsedProvider = step.name;
          return result;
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
    const geminiConfigured = providerUsable('Gemini', this.geminiTts.isConfigured());
    const cartesiaConfigured = providerUsable('Cartesia', this.cartesiaTts.isConfigured());
    const sapieLabConfigured = providerUsable('SapieLab', this.sapieLabTts.isConfigured());
    const openAiConfigured = providerUsable('OpenAI', this.openAiTts.isConfigured());
    const openRouterConfigured = providerUsable('OpenRouter', this.openRouterTts.isConfigured());
    const murfConfigured = providerUsable('MurfAI', this.murfTts.isConfigured());
    const freeLlmConfigured = providerUsable('FreeLLMAPI', this.freeLlmApiTts.isConfigured());
    const evConfigured = providerUsable('EasyVoice', this.easyVoiceTts.isConfigured());
    const edgeConfigured = providerUsable('EdgeTTS', edgeStatus.available);

    // Build the active chain from the same configured order the synthesizer uses.
    const usable: Record<string, boolean> = {
      ElevenLabs: elConfigured,
      Gemini: geminiConfigured,
      Cartesia: cartesiaConfigured,
      SapieLab: sapieLabConfigured,
      OpenAI: openAiConfigured,
      OpenRouter: openRouterConfigured,
      MurfAI: murfConfigured,
      FreeLLMAPI: freeLlmConfigured,
      EasyVoice: evConfigured,
      EdgeTTS: edgeConfigured,
    };
    const activeChain = configuredOrder()
      .filter((name) => usable[name])
      .map((name) =>
        name === 'MurfAI'
          ? 'Murf AI'
          : name === 'EdgeTTS'
          ? 'Edge TTS'
          : name
      );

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
      voice: `Gemini (${this.geminiTts.getDefaultVoice()}, Charon) / ElevenLabs (${this.elevenLabsTts.getDefaultVoice(true)}) / Cartesia (${this.cartesiaTts.getDefaultVoice(false)}) / SapieLab (${this.sapieLabTts.getDefaultVoice(true)}, ${this.sapieLabTts.getDefaultVoice(false)}) / OpenAI (${this.openAiTts.getDefaultVoice()}) / OpenRouter (${this.openRouterTts.getDefaultVoice()}, free EN only) / Murf (${this.murfTts.getDefaultVoice(true)}, ${this.murfTts.getDefaultVoice(false)}) / FreeLLMAPI (${this.freeLlmApiTts.getDefaultVoice(true) || 'default'}) / Edge (${EdgeTtsService.BENGALI_VOICE})`,
      message:
        `Priority chain: ${activeChain.join(' -> ') || 'None'} ` +
        `(${activeChain.length} active providers; TTS_PROVIDER_ORDER=${
          process.env.TTS_PROVIDER_ORDER || '(default)'
        }).` +
        (notes.length > 0 ? ` ${notes.join('; ')}.` : ''),
    };
  }
}

export {
  FreeLlmApiTtsService,
  ElevenLabsTtsService,
  CartesiaTtsService,
  GeminiTtsService,
  MurfTtsService,
  SapieLabTtsService,
  OpenAITtsService,
  OpenRouterTtsService,
  EasyVoiceTtsService,
  EdgeTtsService,
};
export * from './types.js';
export * from './cleaner.js';
