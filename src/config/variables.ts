import { getDatabase, initDatabase, isDbConnected } from '../db/index.js';
import { reloadConfig } from './env.js';
import { logger } from '../logger.js';

/**
 * The database-backed configuration store.
 *
 * Every credential and tunable lives in the `config_variables` collection as a
 * simple two-column row: `{ variable, value }`. The database is the source of
 * truth — `.env` and the host's environment variables are only a bootstrap for
 * the few settings needed to *reach* the database (see BOOTSTRAP_ONLY below).
 *
 * At boot (and on every reload) every row is written into `process.env` and
 * `reloadConfig()` recomputes the derived config object, so the rest of the app
 * keeps reading `config.*` exactly as before while the values themselves come
 * from Mongo.
 */
export const CONFIG_VARIABLES_COLLECTION = 'config_variables';

export interface ConfigVariableDoc {
  /** Primary key: the variable name, e.g. `ELEVENLABS_API_KEY`. */
  _id: string;
  /** Column 1: the variable name. Mirrors `_id` so plain `variable` queries work. */
  variable: string;
  /** Column 2: the value. Stored verbatim. */
  value: string;
  isSecret: boolean;
  category: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ConfigVariableView {
  variable: string;
  value: string | null;
  hasValue: boolean;
  isSecret: boolean;
  category: string;
  description: string;
  source: 'database' | 'bootstrap';
  updatedAt: Date | null;
}

/**
 * Settings that must come from the environment because they are required to
 * open the database connection in the first place. Everything else is DB-driven.
 */
export const BOOTSTRAP_ONLY = new Set([
  'MONGODB_URI',
  'MONGODB_DB_NAME',
  'PORT',
  'NODE_ENV',
]);

const SECRET_PATTERN = /(API_KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|_KEY$)/i;

export function isSecretVariable(name: string): boolean {
  return SECRET_PATTERN.test(name);
}

/** Known variables, with the metadata the dashboard needs to present them. */
interface VariableMeta {
  category: string;
  description: string;
}

export const VARIABLE_REGISTRY: Record<string, VariableMeta> = {
  // --- LLM (chat / script rewriting) ---
  LLM_API_KEY: { category: 'LLM', description: 'API key for the chat/script-rewrite provider.' },
  LLM_BASE_URL: { category: 'LLM', description: 'OpenAI-compatible base URL for chat completions.' },
  LLM_CHAT_MODEL: { category: 'LLM', description: 'Chat model used to rewrite article scripts.' },
  NARAROUTER_API_KEY: { category: 'LLM', description: 'NaraRouter key (sk-nry-…).' },
  NARAROUTER_BASE_URL: { category: 'LLM', description: 'NaraRouter base URL.' },
  OMNIROUTE_API_KEY: {
    category: 'LLM',
    description: 'OmniRoute key from Dashboard → API Keys. Enables OmniRoute free-tier routing.',
  },
  OMNIROUTE_BASE_URL: {
    category: 'LLM',
    description: 'OmniRoute OpenAI-compatible base URL (default http://localhost:20128/v1; use a public URL on Vercel).',
  },
  OMNIROUTE_CHAT_MODEL: {
    category: 'LLM',
    description: 'OmniRoute model alias, e.g. auto, auto/cheap or auto/thrifty (default auto).',
  },
  FREELMAPI_API_KEY: { category: 'LLM', description: 'FreeLLMAPI key used for TTS and 1M-context models.' },
  FREELMAPI_BASE_URL: { category: 'LLM', description: 'FreeLLMAPI base URL.' },

  // --- TTS ---
  LLM_TTS_API_KEY: { category: 'TTS', description: 'Key for the generic OpenAI-compatible TTS provider.' },
  LLM_TTS_BASE_URL: { category: 'TTS', description: 'Base URL for the generic TTS provider.' },
  LLM_TTS_MODEL: { category: 'TTS', description: 'TTS model for English narration.' },
  LLM_TTS_MODEL_BN: { category: 'TTS', description: 'TTS model for Bangla narration.' },
  LLM_TTS_VOICE: { category: 'TTS', description: 'TTS voice for English narration.' },
  LLM_TTS_VOICE_BN: { category: 'TTS', description: 'TTS voice for Bangla narration.' },
  TTS_DISABLED_PROVIDERS: {
    category: 'TTS',
    description: 'Comma-separated provider names to skip, e.g. "Cartesia,ElevenLabs".',
  },
  TTS_PROVIDER_ORDER: {
    category: 'TTS',
    description:
      'Default fallback order, comma-separated: MurfAI, Gemini, Cartesia, SapieLab, OpenRouter, OpenAI, ElevenLabs, FreeLLMAPI, EasyVoice, EdgeTTS.',
  },
  TTS_PROVIDER_ORDER_BD_NEWS: {
    category: 'TTS',
    description: 'TTS chain for BD News (Bangla). Gemini/Charon first, free voices next.',
  },
  TTS_PROVIDER_ORDER_TRENDING_NEWS_WORLD: {
    category: 'TTS',
    description: 'TTS chain for Trending News World (English). Free/universal voices first.',
  },
  ELEVENLABS_API_KEY: { category: 'TTS', description: 'ElevenLabs API key (exactly 51 characters).' },
  ELEVENLABS_BASE_URL: { category: 'TTS', description: 'ElevenLabs base URL.' },
  ELEVENLABS_MODEL_ID: { category: 'TTS', description: 'ElevenLabs model id.' },
  ELEVENLABS_VOICE_ID: { category: 'TTS', description: 'ElevenLabs voice for English.' },
  ELEVENLABS_VOICE_ID_BN: { category: 'TTS', description: 'ElevenLabs voice for Bangla.' },
  CARTESIA_API_KEY: { category: 'TTS', description: 'Cartesia API key.' },
  CARTESIA_BASE_URL: { category: 'TTS', description: 'Cartesia base URL.' },
  CARTESIA_VERSION: { category: 'TTS', description: 'Cartesia API version header.' },
  CARTESIA_MODEL_ID: { category: 'TTS', description: 'Cartesia model id.' },
  CARTESIA_VOICE_ID: { category: 'TTS', description: 'Cartesia voice for English.' },
  CARTESIA_VOICE_ID_BN: { category: 'TTS', description: 'Cartesia voice for Bangla.' },
  MURF_API_KEY: { category: 'TTS', description: 'Murf AI API key.' },
  MURF_BASE_URL: { category: 'TTS', description: 'Murf AI base URL.' },
  MURF_MODEL: { category: 'TTS', description: 'Murf model id.' },
  MURF_VOICE_ID: { category: 'TTS', description: 'Murf voice for English.' },
  MURF_VOICE_ID_BN: { category: 'TTS', description: 'Murf voice for Bangla.' },
  MURF_LOCALE_EN: { category: 'TTS', description: 'Murf locale for English.' },
  MURF_LOCALE_BN: { category: 'TTS', description: 'Murf locale for Bangla.' },
  EASYVOICE_API_KEY: { category: 'TTS', description: 'EasyVoice API key.' },
  EASYVOICE_BASE_URL: { category: 'TTS', description: 'EasyVoice base URL.' },
  EASYVOICE_MODEL: { category: 'TTS', description: 'EasyVoice model id.' },
  EASYVOICE_VOICE: { category: 'TTS', description: 'EasyVoice default voice.' },
  GEMINI_TTS_API_KEY: { category: 'TTS', description: 'Google Gemini API key for Gemini TTS (Charon voice).' },
  GEMINI_TTS_BASE_URL: { category: 'TTS', description: 'Gemini API base URL.' },
  GEMINI_TTS_MODEL: { category: 'TTS', description: 'Gemini TTS model, e.g. gemini-3.8-flash-tts.' },
  GEMINI_TTS_VOICE: { category: 'TTS', description: 'Gemini prebuilt voice, e.g. Charon.' },
  OPENROUTER_TTS_API_KEY: { category: 'TTS', description: 'OpenRouter key for free-tier TTS (sk-or-v1-…).' },
  OPENROUTER_TTS_BASE_URL: { category: 'TTS', description: 'OpenRouter API base URL.' },
  OPENROUTER_TTS_MODEL: { category: 'TTS', description: 'OpenRouter TTS model; free HeyGen English model by default.' },
  OPENROUTER_TTS_VOICE: { category: 'TTS', description: 'OpenRouter free TTS voice (e.g. nadine).' },
  OPENAI_TTS_API_KEY: { category: 'TTS', description: 'OpenAI API key for audio/speech (sk-proj-…).' },
  OPENAI_TTS_BASE_URL: { category: 'TTS', description: 'OpenAI API base URL.' },
  OPENAI_TTS_MODEL: { category: 'TTS', description: 'OpenAI TTS model, e.g. gpt-4o-mini-tts or tts-1-hd.' },
  OPENAI_TTS_VOICE: { category: 'TTS', description: 'OpenAI TTS voice, e.g. alloy, nova, onyx.' },
  SAPIELAB_API_KEY: { category: 'TTS', description: 'SapieLab API key (sl_live_…).' },
  SAPIELAB_BASE_URL: { category: 'TTS', description: 'SapieLab API base URL.' },
  SAPIELAB_VOICE_ID: { category: 'TTS', description: 'SapieLab provider voice ID for English.' },
  SAPIELAB_VOICE_ID_BN: { category: 'TTS', description: 'SapieLab provider voice ID for Bangla.' },
  SAPIELAB_SERVER: { category: 'TTS', description: 'SapieLab English engine, e.g. tts-auralis-11l.' },
  SAPIELAB_SERVER_BN: { category: 'TTS', description: 'SapieLab Bangla engine, e.g. tts-kotha-11l.' },
  SAPIELAB_MODEL: { category: 'TTS', description: 'SapieLab English model, e.g. eleven_v3.' },
  SAPIELAB_MODEL_BN: { category: 'TTS', description: 'SapieLab Bangla model, e.g. eleven_v4.' },

  // --- Google / Drive / YouTube ---
  GOOGLE_CLIENT_ID: { category: 'Google', description: 'Google OAuth client id.' },
  GOOGLE_CLIENT_SECRET: { category: 'Google', description: 'Google OAuth client secret.' },
  GOOGLE_REFRESH_TOKEN: { category: 'Google', description: 'Google OAuth refresh token for Drive/YouTube.' },
  GDRIVE_REFRESH_TOKEN: { category: 'Google', description: 'Alias refresh token for Google Drive.' },
  GOOGLE_DRIVE_API_KEY: { category: 'Google', description: 'Google Drive API key (read-only access).' },
  GDRIVE_FOLDER_ID: { category: 'Google', description: 'Default Drive folder id.' },
  YOUTUBE_CLIENT_ID: { category: 'YouTube', description: 'YouTube OAuth client id.' },
  YOUTUBE_CLIENT_SECRET: { category: 'YouTube', description: 'YouTube OAuth client secret.' },
  YOUTUBE_REFRESH_TOKEN: { category: 'YouTube', description: 'YouTube OAuth refresh token.' },
  YOUTUBE_AUTO_UPLOAD: { category: 'YouTube', description: 'Upload to YouTube automatically (true/false).' },

  // --- Social publishing ---
  FACEBOOK_PAGE_ID: { category: 'Facebook', description: 'Default Facebook page id.' },
  FACEBOOK_PAGE_ACCESS_TOKEN: { category: 'Facebook', description: 'Facebook page access token.' },
  TIKTOK_ACCESS_TOKEN: { category: 'TikTok', description: 'TikTok access token.' },
  TIKTOK_AUTO_UPLOAD: { category: 'TikTok', description: 'Upload to TikTok automatically (true/false).' },
  TELEGRAM_BOT_TOKEN: { category: 'Telegram', description: 'Telegram bot token.' },
  TELEGRAM_CHANNEL_ID: { category: 'Telegram', description: 'Default Telegram channel id.' },
  TELEGRAM_CHAT_ID: { category: 'Telegram', description: 'Default Telegram chat id.' },
  TELEGRAM_AUTO_UPLOAD: { category: 'Telegram', description: 'Post to Telegram automatically (true/false).' },

  // --- Content & rendering ---
  NEWSDATA_API_KEY: { category: 'Content', description: 'NewsData.io API key (optional).' },
  MAX_ARTICLE_AGE_HOURS: { category: 'Content', description: 'Ignore articles older than this many hours.' },
  REEL_DEFAULT_DURATION: { category: 'Rendering', description: 'Default reel duration in seconds.' },
  REEL_DEFAULT_THEME: { category: 'Rendering', description: 'Default reel theme id.' },
  REEL_RESOLUTION: { category: 'Rendering', description: 'Reel resolution: 540p, 720p or 1080p.' },
  DEFAULT_HASHTAGS: { category: 'Content', description: 'Default hashtags appended to captions.' },
  DEFAULT_CAPTION_FORMAT: { category: 'Content', description: 'Caption template.' },
  DEFAULT_COMMENT_FORMAT: { category: 'Content', description: 'First-comment template.' },
  DELETE_AFTER_POSTING: { category: 'Content', description: 'Trash Drive files after posting (true/false).' },
  ORDER_STRATEGY: { category: 'Content', description: 'oldest_first | newest_first | alphabetical | random.' },

  // --- Scheduling ---
  CRON_ENABLED: { category: 'Scheduling', description: 'Enable internal scheduling (true/false).' },
  CRON_SCHEDULE: { category: 'Scheduling', description: 'Internal cron expression.' },
  CRONJOB_API_KEY: { category: 'Scheduling', description: 'cron-job.org API key.' },
};

function metaFor(name: string): VariableMeta {
  return (
    VARIABLE_REGISTRY[name] || {
      category: 'Other',
      description: 'Custom configuration variable.',
    }
  );
}

async function ensureConnected(): Promise<void> {
  if (isDbConnected()) return;
  await initDatabase();
}

/** Creates the indexes the store relies on. Safe to call repeatedly. */
export async function ensureConfigVariableIndexes(): Promise<void> {
  try {
    await ensureConnected();
    const col = getDatabase().collection<ConfigVariableDoc>(CONFIG_VARIABLES_COLLECTION);
    await col.createIndex({ variable: 1 }, { unique: true, name: 'uniq_variable' });
    await col.createIndex({ category: 1 }, { name: 'by_category' });
  } catch (err: any) {
    logger.warn({ err: err?.message || err }, 'Could not create config_variables indexes');
  }
}

/** Variable names whose current process value came from the database. */
const appliedFromDatabase = new Set<string>();

/**
 * True when the variable's live value was supplied by `config_variables` rather
 * than the environment. Lets diagnostics report where a credential really came
 * from instead of blaming the env.
 */
export function isDbManagedVariable(name: string): boolean {
  return appliedFromDatabase.has(name);
}

/**
 * Writes every stored variable into `process.env` and recomputes `config`.
 *
 * Database rows always win over values already present in the environment, so a
 * key can be rotated purely from the database. Bootstrap-only settings are
 * skipped: they have already been consumed to open the connection.
 */
export async function loadConfigVariables(): Promise<{ applied: number; skipped: number }> {
  await ensureConnected();
  const col = getDatabase().collection<ConfigVariableDoc>(CONFIG_VARIABLES_COLLECTION);
  const rows = await col.find({}).toArray();

  let applied = 0;
  let skipped = 0;
  appliedFromDatabase.clear();
  for (const row of rows) {
    const name = String(row.variable || row._id || '').trim();
    if (!name) continue;
    if (BOOTSTRAP_ONLY.has(name)) {
      skipped++;
      continue;
    }
    process.env[name] = String(row.value ?? '');
    appliedFromDatabase.add(name);
    applied++;
  }

  reloadConfig();
  if (applied > 0) {
    logger.info({ applied, skipped }, 'Loaded configuration variables from database');
  }
  return { applied, skipped };
}

function toView(row: ConfigVariableDoc, redact: boolean): ConfigVariableView {
  const meta = metaFor(row.variable);
  const isSecret = row.isSecret ?? isSecretVariable(row.variable);
  const value = String(row.value ?? '');
  return {
    variable: row.variable,
    value: redact && isSecret ? null : value,
    hasValue: value.length > 0,
    isSecret,
    category: row.category || meta.category,
    description: row.description || meta.description,
    source: 'database',
    updatedAt: row.updatedAt || null,
  };
}

/**
 * Known variables that still have an environment value but no database row.
 *
 * These are the ones still effectively coming from .env / the host. Running the
 * seed endpoint moves them into the table so the database becomes the only
 * source.
 */
export function listEnvOnlyVariables(): string[] {
  return Object.keys(VARIABLE_REGISTRY).filter(
    (name) =>
      !BOOTSTRAP_ONLY.has(name) &&
      (process.env[name] || '').trim().length > 0 &&
      !appliedFromDatabase.has(name)
  );
}

/** Lists every stored variable. Secrets are returned without their value. */
export async function listConfigVariables(redact = true): Promise<ConfigVariableView[]> {
  await ensureConnected();
  const col = getDatabase().collection<ConfigVariableDoc>(CONFIG_VARIABLES_COLLECTION);
  const rows = await col.find({}).sort({ category: 1, variable: 1 }).toArray();
  return rows.map((r) => toView(r, redact));
}

/** Reads a single variable straight from the database. */
export async function getConfigVariable(
  variable: string
): Promise<ConfigVariableView | null> {
  await ensureConnected();
  const col = getDatabase().collection<ConfigVariableDoc>(CONFIG_VARIABLES_COLLECTION);
  const row = await col.findOne({ $or: [{ _id: variable as any }, { variable }] });
  return row ? toView(row, false) : null;
}

/**
 * Creates or updates a variable, then applies it immediately so the change takes
 * effect without a restart.
 */
export async function setConfigVariable(
  variable: string,
  value: string,
  extra?: { description?: string; category?: string }
): Promise<ConfigVariableView> {
  const name = String(variable || '').trim();
  if (!name) throw new Error('variable is required');
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
    throw new Error('variable must be upper-case letters, digits and underscores (e.g. MURF_API_KEY)');
  }

  await ensureConnected();
  const col = getDatabase().collection<ConfigVariableDoc>(CONFIG_VARIABLES_COLLECTION);
  const meta = metaFor(name);
  const now = new Date();

  const existing = await col.findOne({ $or: [{ _id: name as any }, { variable: name }] });
  const doc: ConfigVariableDoc = {
    _id: name,
    variable: name,
    value: String(value ?? ''),
    isSecret: isSecretVariable(name),
    category: extra?.category || existing?.category || meta.category,
    description: extra?.description || existing?.description || meta.description,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  await col.updateOne({ _id: name as any }, { $set: doc }, { upsert: true });

  // Apply immediately (bootstrap-only keys cannot be changed at runtime).
  if (!BOOTSTRAP_ONLY.has(name)) {
    process.env[name] = doc.value;
    reloadConfig();
  }

  return toView(doc, false);
}

/** Bulk upsert, used by seeding and by the dashboard's "save all" action. */
export async function setConfigVariables(
  entries: Record<string, string>
): Promise<{ saved: string[] }> {
  const saved: string[] = [];
  for (const [name, value] of Object.entries(entries)) {
    if (value === undefined || value === null) continue;
    await setConfigVariable(name, String(value));
    saved.push(name);
  }
  return { saved };
}

/** Removes a variable from the database and from the running process. */
export async function deleteConfigVariable(variable: string): Promise<boolean> {
  const name = String(variable || '').trim();
  if (!name) return false;
  await ensureConnected();
  const col = getDatabase().collection<ConfigVariableDoc>(CONFIG_VARIABLES_COLLECTION);
  const res = await col.deleteOne({ $or: [{ _id: name as any }, { variable: name }] });
  if (res.deletedCount > 0) {
    if (!BOOTSTRAP_ONLY.has(name)) {
      delete process.env[name];
      reloadConfig();
    }
    return true;
  }
  return false;
}

/**
 * One-time migration: copies known variables that currently exist only in the
 * environment into the database so they become DB-managed.
 *
 * Existing rows are never overwritten unless `overwrite` is true, so running
 * this repeatedly cannot clobber values already managed in the database.
 */
export async function seedConfigVariablesFromEnv(
  overwrite = false
): Promise<{ inserted: string[]; skipped: string[] }> {
  await ensureConnected();
  const col = getDatabase().collection<ConfigVariableDoc>(CONFIG_VARIABLES_COLLECTION);
  const existing = await col.find({}, { projection: { variable: 1 } }).toArray();
  const have = new Set(existing.map((d) => String(d.variable)));

  const inserted: string[] = [];
  const skipped: string[] = [];
  const now = new Date();

  for (const name of Object.keys(VARIABLE_REGISTRY)) {
    if (BOOTSTRAP_ONLY.has(name)) continue;
    const value = (process.env[name] || '').trim();
    if (!value) {
      skipped.push(name);
      continue;
    }
    if (have.has(name) && !overwrite) {
      skipped.push(name);
      continue;
    }
    const meta = metaFor(name);
    await col.updateOne(
      { _id: name as any },
      {
        $set: {
          _id: name,
          variable: name,
          value,
          isSecret: isSecretVariable(name),
          category: meta.category,
          description: meta.description,
          updatedAt: now,
        },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true }
    );
    inserted.push(name);
  }

  if (inserted.length > 0) {
    logger.info({ count: inserted.length }, 'Seeded configuration variables from environment');
  }
  return { inserted, skipped };
}

/**
 * Imports legacy `settings` documents (shaped `{ _id, value }` or `{ key, value }`)
 * into `config_variables` so credentials stored by older builds keep working.
 */
export async function migrateLegacySettings(): Promise<{ migrated: string[] }> {
  await ensureConnected();
  const db = getDatabase();
  const legacy = await db.collection('settings').find({}).toArray().catch(() => [] as any[]);
  const migrated: string[] = [];

  for (const doc of legacy) {
    const name = String(doc?.variable || doc?.key || doc?._id || '').trim();
    if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) continue;
    if (BOOTSTRAP_ONLY.has(name)) continue;
    const value = String(doc?.value ?? doc?.refreshToken ?? '').trim();
    if (!value) continue;

    const existing = await db
      .collection<ConfigVariableDoc>(CONFIG_VARIABLES_COLLECTION)
      .findOne({ _id: name as any });
    if (existing?.value) continue; // database already authoritative

    await setConfigVariable(name, value);
    migrated.push(name);
  }

  return { migrated };
}

/** Convenience: the value of a variable, DB first then process.env. */
export async function resolveVariable(name: string): Promise<string> {
  const row = await getConfigVariable(name).catch(() => null);
  if (row?.value) return row.value;
  return (process.env[name] || '').trim();
}
