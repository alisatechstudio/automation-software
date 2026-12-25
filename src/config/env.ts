import dotenv from 'dotenv';
import path from 'path';
import {
  is1mContextModel,
  isLoopbackLlmUrl,
  isNaraRouterEndpoint,
  isOmniRouteEndpoint,
  NARAROUTER_BASE_URL,
  NARAROUTER_DEFAULT_CHAT_MODEL,
  OMNIROUTE_BASE_URL,
  OMNIROUTE_DEFAULT_CHAT_MODEL,
} from '../services/llm/client.js';

dotenv.config();

export interface AppConfig {
  PORT: number;
  NODE_ENV: string;
  MONGODB_URI: string;
  MONGODB_DB_NAME: string;
  DRY_RUN: boolean;

  // Google OAuth / Drive (shared by both stages)
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  GOOGLE_DRIVE_API_KEY?: string;
  GDRIVE_FOLDER_ID?: string;

  // Input stage extras
  MAX_ARTICLE_AGE_HOURS: number;
  REEL_DEFAULT_DURATION: number;
  REEL_DEFAULT_THEME: string;
  REEL_RESOLUTION: string;
  NEWSDATA_API_KEY?: string;
  LLM_API_KEY: string;
  LLM_BASE_URL: string;
  LLM_CHAT_MODEL: string;
  LLM_SCRIPT_REWRITE: boolean;
  LLM_TTS_API_KEY: string;
  LLM_TTS_BASE_URL: string;
  LLM_TTS_MODEL: string;
  LLM_TTS_MODEL_BN: string;
  LLM_TTS_VOICE: string;
  LLM_TTS_VOICE_BN: string;
  ELEVENLABS_API_KEY: string;
  ELEVENLABS_BASE_URL: string;
  ELEVENLABS_MODEL_ID: string;
  ELEVENLABS_VOICE_ID: string;
  ELEVENLABS_VOICE_ID_BN: string;
  CARTESIA_API_KEY: string;
  CARTESIA_BASE_URL: string;
  CARTESIA_VERSION: string;
  CARTESIA_MODEL_ID: string;
  CARTESIA_VOICE_ID: string;
  CARTESIA_VOICE_ID_BN: string;
  MURF_API_KEY: string;
  MURF_BASE_URL: string;
  MURF_MODEL: string;
  MURF_VOICE_ID: string;
  MURF_VOICE_ID_BN: string;
  MURF_LOCALE_EN: string;
  MURF_LOCALE_BN: string;
  EASYVOICE_API_KEY: string;
  EASYVOICE_BASE_URL: string;
  EASYVOICE_MODEL: string;
  EASYVOICE_VOICE: string;

  // SapieLab (async TTS with Bangla-specific engines)
  GEMINI_TTS_API_KEY?: string;
  GEMINI_TTS_BASE_URL?: string;
  GEMINI_TTS_MODEL?: string;
  GEMINI_TTS_VOICE?: string;

  OPENROUTER_TTS_API_KEY?: string;
  OPENROUTER_TTS_BASE_URL?: string;
  OPENROUTER_TTS_MODEL?: string;
  OPENROUTER_TTS_VOICE?: string;

  OPENAI_TTS_API_KEY?: string;
  OPENAI_TTS_BASE_URL?: string;
  OPENAI_TTS_MODEL?: string;
  OPENAI_TTS_VOICE?: string;

  SAPIELAB_API_KEY?: string;
  SAPIELAB_BASE_URL?: string;
  SAPIELAB_VOICE_ID?: string;
  SAPIELAB_VOICE_ID_BN?: string;
  SAPIELAB_SERVER?: string;
  SAPIELAB_SERVER_BN?: string;
  SAPIELAB_MODEL?: string;
  SAPIELAB_MODEL_BN?: string;

  // Output stage: Facebook
  FACEBOOK_PAGE_ID?: string;
  FACEBOOK_PAGE_ACCESS_TOKEN?: string;
  DEFAULT_HASHTAGS: string;
  DEFAULT_CAPTION_FORMAT: string;
  DEFAULT_COMMENT_FORMAT: string;

  // Output stage: YouTube
  YOUTUBE_CLIENT_ID?: string;
  YOUTUBE_CLIENT_SECRET?: string;
  YOUTUBE_REFRESH_TOKEN?: string;
  YOUTUBE_AUTO_UPLOAD: boolean;

  // Output stage: TikTok
  TIKTOK_ACCESS_TOKEN?: string;
  TIKTOK_AUTO_UPLOAD: boolean;

  // Output stage: Telegram
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHANNEL_ID?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_AUTO_UPLOAD: boolean;

  // Cron & Execution (scheduling is external via cron-job.org)
  CRON_ENABLED: boolean;
  CRON_SCHEDULE: string;
  CRONJOB_API_KEY?: string;
  DELETE_AFTER_POSTING: boolean;
  ORDER_STRATEGY: 'oldest_first' | 'newest_first' | 'alphabetical' | 'random';

  DATA_DIR: string;
  ASSETS_DIR: string;
}

const rootDir = process.cwd();

// Bootstrap credential: required to open the database connection, so it cannot
// itself live in the database. Override with MONGODB_URI to avoid using this
// committed default (see SECURITY note in the README/memory notes).
const ATLAS_DEFAULT_URI =
  "mongodb+srv://Vercel-Admin-atlas-copper-notebook:BNp8pQVDocNKaDwL@atlas-copper-notebook.0czlcmy.mongodb.net/?retryWrites=true&w=majority";

/**
 * Builds the effective configuration from `process.env`.
 *
 * `process.env` is the *runtime* source: the database layer (config/variables.ts)
 * loads `config_variables` rows into it at boot and on every reload, so DB values
 * take precedence over anything baked into .env or the host's environment. This
 * function only knows how to read env — it never touches the DB itself, which
 * keeps it synchronous and safe to call from anywhere.
 */
function buildConfig(): AppConfig {
  const dataDir = process.env.DATA_DIR || path.join(rootDir, 'data');
  const assetsDir = process.env.ASSETS_DIR || path.join(rootDir, 'assets');

  // Chat provider priority: explicit OmniRoute key > NaraRouter > generic LLM_* > freeLMAPI.
  // An explicit OMNIROUTE_API_KEY overrides a leftover NaraRouter key so OmniRoute
  // can be enabled from the dashboard without deleting other router rows.
  const omniApiKey = (process.env.OMNIROUTE_API_KEY || '').trim();
  const explicitLlmApiKey = (process.env.LLM_API_KEY || '').trim();
  const explicitLlmBaseUrl = (process.env.LLM_BASE_URL || '').trim();
  const naraApiKey = omniApiKey ? '' : (process.env.NARAROUTER_API_KEY || '').trim();
  const freeLlmApiKey = (process.env.FREELMAPI_API_KEY || '').trim();
  const omniConfigured =
    Boolean(omniApiKey) ||
    (!naraApiKey && isOmniRouteEndpoint(explicitLlmApiKey, explicitLlmBaseUrl));
  const resolvedLlmApiKey = omniApiKey || naraApiKey || explicitLlmApiKey || freeLlmApiKey;
  const isNaraKey = Boolean(naraApiKey) || resolvedLlmApiKey.startsWith('sk-nry-');
  const rawChatBaseUrl = (
    omniConfigured
      ? process.env.OMNIROUTE_BASE_URL ||
        (isOmniRouteEndpoint(explicitLlmApiKey, explicitLlmBaseUrl) ? explicitLlmBaseUrl : '') ||
        OMNIROUTE_BASE_URL
      : naraApiKey
      ? process.env.NARAROUTER_BASE_URL ||
        (isNaraRouterEndpoint('', explicitLlmBaseUrl) ? explicitLlmBaseUrl : '')
      : process.env.NARAROUTER_BASE_URL || explicitLlmBaseUrl
  ).trim();
  const resolvedLlmBaseUrl =
    rawChatBaseUrl && !(isNaraKey && isLoopbackLlmUrl(rawChatBaseUrl))
      ? rawChatBaseUrl
      : isNaraKey
      ? NARAROUTER_BASE_URL
      : process.env.FREELMAPI_BASE_URL || 'http://127.0.0.1:31415/v1';
  const isNaraConfigured = isNaraRouterEndpoint(resolvedLlmApiKey, resolvedLlmBaseUrl);
  const isOmniRouteConfigured =
    omniConfigured || isOmniRouteEndpoint(resolvedLlmApiKey, resolvedLlmBaseUrl);
  const rawChatModel = (
    (omniConfigured ? process.env.OMNIROUTE_CHAT_MODEL : process.env.NARAROUTER_CHAT_MODEL) ||
    process.env.LLM_CHAT_MODEL ||
    process.env.FREELMAPI_CHAT_MODEL ||
    ''
  ).trim();
  // 1M-context models (e.g. `claude-sonnet-4-6[1m]`) are only available through the
  // freeLMAPI router: force the freeLMAPI endpoint + key for them and never let the
  // NaraRouter default-model override swap in a different model.
  const forceFreeLlmApi = is1mContextModel(rawChatModel);
  const freeLlmBaseUrl = (process.env.FREELMAPI_BASE_URL || 'http://127.0.0.1:31415/v1').trim();
  const resolvedChatModel =
    !forceFreeLlmApi &&
    isNaraConfigured &&
    (!rawChatModel || /^(mistral-small-3\.2-24b|free-router)$/i.test(rawChatModel))
      ? NARAROUTER_DEFAULT_CHAT_MODEL
      : rawChatModel ||
        (omniConfigured ? OMNIROUTE_DEFAULT_CHAT_MODEL : 'mistral-small-3.2-24b');
  // OmniRoute is a chat router, not a TTS provider: never leak its key/URL into
  // the generic OpenAI-compatible TTS fallback chain.
  const resolvedTtsApiKey = (
    process.env.LLM_TTS_API_KEY ||
    freeLlmApiKey ||
    (isNaraConfigured || isOmniRouteConfigured ? '' : resolvedLlmApiKey)
  ).trim();
  const resolvedTtsBaseUrl = (
    process.env.LLM_TTS_BASE_URL ||
    process.env.FREELMAPI_BASE_URL ||
    (isNaraConfigured || isOmniRouteConfigured ? '' : resolvedLlmBaseUrl)
  ).trim();

  return {
    PORT: process.env.PORT ? parseInt(process.env.PORT, 10) : 3001,
    NODE_ENV: process.env.NODE_ENV || 'development',
    MONGODB_URI:
      process.env.MONGODB_URI ||
      process.env.MONGODB_URL ||
      process.env.MONGO_URL ||
      (process.env.DATABASE_URL?.startsWith('mongodb') ? process.env.DATABASE_URL : '') ||
      ATLAS_DEFAULT_URI,
    MONGODB_DB_NAME: process.env.MONGODB_DB_NAME || 'news_automation',
    DRY_RUN: process.env.DRY_RUN === 'true' || process.env.DRY_RUN === '1',

    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || process.env.YOUTUBE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || process.env.YOUTUBE_CLIENT_SECRET,
    GOOGLE_REFRESH_TOKEN:
      process.env.GOOGLE_REFRESH_TOKEN ||
      process.env.GDRIVE_REFRESH_TOKEN ||
      process.env.YOUTUBE_REFRESH_TOKEN,
    GOOGLE_DRIVE_API_KEY:
      process.env.GOOGLE_DRIVE_API_KEY ||
      process.env.GDRIVE_API_KEY ||
      'AIzaSyBNHbV-WItof0jq2j32oj3MFCHOYHfdkxw',
    GDRIVE_FOLDER_ID: process.env.GDRIVE_FOLDER_ID || process.env.GDRIVE_SPORTS_FOLDER_ID || '',

    MAX_ARTICLE_AGE_HOURS: process.env.MAX_ARTICLE_AGE_HOURS
      ? parseInt(process.env.MAX_ARTICLE_AGE_HOURS, 10)
      : 24,
    REEL_DEFAULT_DURATION: process.env.REEL_DEFAULT_DURATION
      ? parseInt(process.env.REEL_DEFAULT_DURATION, 10)
      : 20,
    REEL_DEFAULT_THEME: process.env.REEL_DEFAULT_THEME || 'canva-studio-rotate',
    REEL_RESOLUTION: process.env.REEL_RESOLUTION || '720p',
    LLM_API_KEY: forceFreeLlmApi ? freeLlmApiKey : resolvedLlmApiKey,
    LLM_BASE_URL: forceFreeLlmApi ? freeLlmBaseUrl : resolvedLlmBaseUrl,
    LLM_CHAT_MODEL: resolvedChatModel,
    LLM_SCRIPT_REWRITE: process.env.LLM_SCRIPT_REWRITE !== 'false',
    LLM_TTS_API_KEY: resolvedTtsApiKey,
    LLM_TTS_BASE_URL: resolvedTtsBaseUrl,
    LLM_TTS_MODEL: process.env.LLM_TTS_MODEL || process.env.FREELMAPI_TTS_MODEL || 'auto',
    LLM_TTS_MODEL_BN:
      process.env.LLM_TTS_MODEL_BN ||
      process.env.LLM_TTS_MODEL ||
      process.env.FREELMAPI_TTS_MODEL ||
      'auto',
    LLM_TTS_VOICE: process.env.LLM_TTS_VOICE || process.env.FREELMAPI_TTS_VOICE || '',
    LLM_TTS_VOICE_BN:
      process.env.LLM_TTS_VOICE_BN ||
      process.env.LLM_TTS_VOICE ||
      process.env.FREELMAPI_TTS_VOICE ||
      '',
    ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY || '',
    ELEVENLABS_BASE_URL: process.env.ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io/v1',
    ELEVENLABS_MODEL_ID: process.env.ELEVENLABS_MODEL_ID || 'eleven_v3',
    ELEVENLABS_VOICE_ID: process.env.ELEVENLABS_VOICE_ID || 'onwK4e9ZLuTAKqWW03F9',
    ELEVENLABS_VOICE_ID_BN:
      process.env.ELEVENLABS_VOICE_ID_BN || process.env.ELEVENLABS_VOICE_ID || 'onwK4e9ZLuTAKqWW03F9',
    CARTESIA_API_KEY: process.env.CARTESIA_API_KEY || '',
    CARTESIA_BASE_URL: process.env.CARTESIA_BASE_URL || 'https://api.cartesia.ai',
    CARTESIA_VERSION: process.env.CARTESIA_VERSION || '2025-04-16',
    CARTESIA_MODEL_ID: process.env.CARTESIA_MODEL_ID || 'sonic-3',
    CARTESIA_VOICE_ID: process.env.CARTESIA_VOICE_ID || 'a33f7a4c-100f-41cf-a1fd-5822e8fc253f',
    CARTESIA_VOICE_ID_BN: process.env.CARTESIA_VOICE_ID_BN || '314be1d2-3d14-468d-be40-08a1af7df49d',
    MURF_API_KEY: process.env.MURF_API_KEY || '',
    MURF_BASE_URL: process.env.MURF_BASE_URL || 'https://global.api.murf.ai/v1',
    MURF_MODEL: process.env.MURF_MODEL || 'falcon-2.1',
    MURF_VOICE_ID: process.env.MURF_VOICE_ID || 'Judith',
    MURF_VOICE_ID_BN: process.env.MURF_VOICE_ID_BN || 'bn-IN-arnab',
    MURF_LOCALE_EN: process.env.MURF_LOCALE_EN || 'en-US',
    MURF_LOCALE_BN: process.env.MURF_LOCALE_BN || 'bn-IN',
    EASYVOICE_API_KEY:
      process.env.EASYVOICE_API_KEY ||
      'ev_fdd375170e510aad890bbac22db2e635a6d0a44a5dd2546ced2a8366172b8d0a',
    EASYVOICE_BASE_URL: process.env.EASYVOICE_BASE_URL || 'https://easyvoice.ae/api/v1',
    EASYVOICE_MODEL: process.env.EASYVOICE_MODEL || 'kokoro-82m',
    EASYVOICE_VOICE: process.env.EASYVOICE_VOICE || 'af_aoede',

    GEMINI_TTS_API_KEY: process.env.GEMINI_TTS_API_KEY || '',
    GEMINI_TTS_BASE_URL:
      process.env.GEMINI_TTS_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta',
    GEMINI_TTS_MODEL: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
    GEMINI_TTS_VOICE: process.env.GEMINI_TTS_VOICE || 'Charon',

    OPENROUTER_TTS_API_KEY: process.env.OPENROUTER_TTS_API_KEY || '',
    OPENROUTER_TTS_BASE_URL: process.env.OPENROUTER_TTS_BASE_URL || 'https://openrouter.ai/api/v1',
    OPENROUTER_TTS_MODEL: process.env.OPENROUTER_TTS_MODEL || 'heygen/heygen-voice-1-turbo:free',
    OPENROUTER_TTS_VOICE: process.env.OPENROUTER_TTS_VOICE || 'nadine',

    OPENAI_TTS_API_KEY: process.env.OPENAI_TTS_API_KEY || '',
    OPENAI_TTS_BASE_URL: process.env.OPENAI_TTS_BASE_URL || 'https://api.openai.com/v1',
    OPENAI_TTS_MODEL: process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts',
    OPENAI_TTS_VOICE: process.env.OPENAI_TTS_VOICE || 'alloy',

    SAPIELAB_API_KEY: process.env.SAPIELAB_API_KEY || '',
    SAPIELAB_BASE_URL: process.env.SAPIELAB_BASE_URL || 'https://api.sapielab.com',
    SAPIELAB_VOICE_ID: process.env.SAPIELAB_VOICE_ID || '',
    SAPIELAB_VOICE_ID_BN: process.env.SAPIELAB_VOICE_ID_BN || '',
    SAPIELAB_SERVER: process.env.SAPIELAB_SERVER || '',
    SAPIELAB_SERVER_BN: process.env.SAPIELAB_SERVER_BN || '',
    SAPIELAB_MODEL: process.env.SAPIELAB_MODEL || '',
    SAPIELAB_MODEL_BN: process.env.SAPIELAB_MODEL_BN || '',

    FACEBOOK_PAGE_ID: process.env.FACEBOOK_PAGE_ID,
    FACEBOOK_PAGE_ACCESS_TOKEN: process.env.FACEBOOK_PAGE_ACCESS_TOKEN,
    DEFAULT_HASHTAGS:
      process.env.DEFAULT_HASHTAGS ||
      '#BreakingNews #BanglaNews #ViralNews #Bangladesh #NewsUpdate',
    DEFAULT_CAPTION_FORMAT:
      process.env.DEFAULT_CAPTION_FORMAT || '{headline}\n\n{summary}\n\n{hashtags}',
    DEFAULT_COMMENT_FORMAT:
      process.env.DEFAULT_COMMENT_FORMAT || '📌 বিস্তারিত খবর পড়ুন কমেন্টের লিংকে:',

    YOUTUBE_CLIENT_ID: process.env.YOUTUBE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID,
    YOUTUBE_CLIENT_SECRET: process.env.YOUTUBE_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET,
    YOUTUBE_REFRESH_TOKEN: process.env.YOUTUBE_REFRESH_TOKEN || process.env.GOOGLE_REFRESH_TOKEN,
    YOUTUBE_AUTO_UPLOAD: process.env.YOUTUBE_AUTO_UPLOAD !== 'false',

    TIKTOK_ACCESS_TOKEN: process.env.TIKTOK_ACCESS_TOKEN,
    TIKTOK_AUTO_UPLOAD: process.env.TIKTOK_AUTO_UPLOAD !== 'false',

    TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHANNEL_ID: process.env.TELEGRAM_CHANNEL_ID || process.env.TELEGRAM_CHAT_ID,
    TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
    TELEGRAM_AUTO_UPLOAD: process.env.TELEGRAM_AUTO_UPLOAD !== 'false',

    CRON_ENABLED: process.env.CRON_ENABLED !== 'false',
    CRON_SCHEDULE: process.env.CRON_SCHEDULE || '*/15 * * * *',
    CRONJOB_API_KEY: process.env.CRONJOB_API_KEY?.trim() || undefined,
    DELETE_AFTER_POSTING: process.env.DELETE_AFTER_POSTING !== 'false',
    ORDER_STRATEGY: (process.env.ORDER_STRATEGY as AppConfig['ORDER_STRATEGY']) || 'oldest_first',

    DATA_DIR: dataDir,
    ASSETS_DIR: assetsDir,
  };
}

/**
 * The single live config object every module imports.
 *
 * It is mutated in place by `reloadConfig()` rather than reassigned, so module
 * level `import { config }` references always observe the current values.
 */
export const config: AppConfig = buildConfig();

/**
 * Recomputes every field from `process.env` and applies it to the existing
 * `config` object. Called after the database layer loads `config_variables`,
 * and again whenever a variable is changed at runtime.
 */
export function reloadConfig(): AppConfig {
  Object.assign(config, buildConfig());
  return config;
}

// Back-compat alias for the Input-stage type name
export type InputAppConfig = AppConfig;
