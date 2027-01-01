import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import { ObjectId } from 'mongodb';
import cors from 'cors';
import { createHash } from 'crypto';
import { logger } from '../logger.js';
import { InputPipelineService } from '../pipeline/input-pipeline.js';
import { OutputPipelineService } from '../pipeline/output-pipeline.js';
import { ReelMetricsService } from '../services/metrics/reel-metrics.js';
import { isLoopbackLlmUrl, isNaraRouterEndpoint, isOmniRouteEndpoint } from '../services/llm/client.js';
import { config } from '../config/env.js';
import { initDatabase, getDatabase, isDbConnected, getLastDbError } from '../db/index.js';
import type { NewsArticle } from '../db/schema.js';
import {
  isEnglishText,
  stripCategoryFromTitle,
  resolveCategoryTheme,
  generateTrendingNewsHashtags,
  generateViralReelHashtags,
  generateGDriveReelHashtags,
} from '../config/constants.js';
import { REEL_THEME_IDS, REEL_THEMES, isReelTheme } from '../services/renderer/reel.js';
import {
  clearGoogleOAuthCache,
  getGoogleOAuthStatus,
  getLastGoogleOAuthError,
  resolveGoogleAccessToken,
} from '../services/gdrive/oauth.js';
import { getTtsProviderQuarantine } from '../services/tts/http.js';
import {
  BOOTSTRAP_ONLY,
  CONFIG_VARIABLES_COLLECTION,
  deleteConfigVariable,
  getConfigVariable,
  listConfigVariables,
  listEnvOnlyVariables,
  loadConfigVariables,
  seedConfigVariablesFromEnv,
  setConfigVariable,
} from '../config/variables.js';
import {
  changePin,
  checkPinAttempts,
  clearPinAttempts,
  createSession,
  getTokenFromHeader,
  isValidSession,
  recordFailedPinAttempt,
  revokeAllSessions,
  revokeSession,
  verifyPin,
} from '../services/auth/pin.js';

import { dashboardFilter, FilterValidationError, parseTimeScope, queryInteger, queryText, timePredicate } from './filters.js';

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const reelMetricsService = new ReelMetricsService();

// --- Shared Health & Diagnostics ---
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    env: process.env.NODE_ENV || 'development',
    dbConnected: isDbConnected(),
  });
});

// --- App lock -----------------------------------------------------------
// Everything under /api requires a database-backed session except the PIN
// exchange itself, the health probe, and the external cron webhooks (which
// are invoked by schedulers, not by a logged-in browser).
const PUBLIC_API_PATHS = new Set(['/api/health', '/api/auth/verify']);

app.use('/api', async (req: Request, res: Response, next: NextFunction) => {
  const path = req.originalUrl.split('?')[0];
  if (PUBLIC_API_PATHS.has(path) || path.startsWith('/api/cron/')) return next();

  const token = getTokenFromHeader(req.header('authorization') || req.header('x-session-token') || undefined);
  try {
    if (!(await isValidSession(token))) {
      return res.status(401).json({ error: 'PIN required', code: 'PIN_REQUIRED' });
    }
    (req as any).authToken = token;
    return next();
  } catch (err: any) {
    logger.error({ err: err.message }, 'Session validation failed');
    return res.status(503).json({ error: 'Authentication service unavailable' });
  }
});

app.post('/api/auth/verify', async (req: Request, res: Response) => {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const throttle = checkPinAttempts(key);
  if (!throttle.allowed) {
    return res.status(429).json({ error: `Too many attempts. Try again in ${throttle.retryAfterSec}s` });
  }
  try {
    if (!(await verifyPin(req.body?.pin))) {
      recordFailedPinAttempt(key);
      return res.status(401).json({ error: 'Incorrect PIN' });
    }
    clearPinAttempts(key);
    const { token, expiresAt } = await createSession();
    return res.json({ ok: true, token, expiresAt: expiresAt.toISOString() });
  } catch (err: any) {
    logger.error({ err: err.message }, 'PIN verification failed');
    return res.status(503).json({ error: 'Authentication service unavailable' });
  }
});

app.get('/api/auth/session', (_req: Request, res: Response) => {
  res.json({ ok: true });
});

app.post('/api/auth/change', async (req: Request, res: Response) => {
  try {
    const result = await changePin(req.body?.currentPin, req.body?.newPin);
    if (!result.ok) return res.status(400).json({ error: result.error });
    await revokeAllSessions();
    return res.json({ ok: true, message: 'PIN changed. Please unlock again.' });
  } catch (err: any) {
    logger.error({ err: err.message }, 'PIN change failed');
    return res.status(503).json({ error: 'Authentication service unavailable' });
  }
});

app.post('/api/auth/logout', async (req: Request, res: Response) => {
  try {
    await revokeSession((req as any).authToken);
    return res.json({ ok: true });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Logout failed');
    return res.status(503).json({ error: 'Authentication service unavailable' });
  }
});

app.get('/api/diagnostics', async (_req: Request, res: Response) => {
  const llmConfigured =
    config.LLM_API_KEY &&
    config.LLM_BASE_URL &&
    !((process.env.VERCEL || process.env.RENDER) && isLoopbackLlmUrl(config.LLM_BASE_URL));
  const naraConfigured = isNaraRouterEndpoint(config.LLM_API_KEY, config.LLM_BASE_URL);
  const omniRouteConfigured = isOmniRouteEndpoint(config.LLM_API_KEY, config.LLM_BASE_URL);
  const ttsConfigured =
    config.LLM_TTS_API_KEY &&
    config.LLM_TTS_BASE_URL &&
    !isLoopbackLlmUrl(config.LLM_TTS_BASE_URL);
  const outputPipeline = (app as any).outputPipeline as OutputPipelineService | undefined;
  const scanner = outputPipeline ? outputPipeline.getScanner() : undefined;
  const scannerToken = await scanner?.getOAuthToken?.().catch(() => null);
  res.json({
    env: process.env.NODE_ENV || 'development',
    vercel: Boolean(process.env.VERCEL),
    render: Boolean(process.env.RENDER),
    db: {
      connected: isDbConnected(),
      lastError: getLastDbError(),
    },
    llm: {
      configured: llmConfigured,
      baseUrl: config.LLM_BASE_URL,
      model: config.LLM_CHAT_MODEL,
      isNaraRouter: naraConfigured,
      isOmniRoute: omniRouteConfigured,
      is1mContext: config.LLM_CHAT_MODEL?.includes('[1m]') || /1m/i.test(config.LLM_CHAT_MODEL || ''),
    },
    tts: {
      configured: ttsConfigured,
      baseUrl: config.LLM_TTS_BASE_URL,
      model: config.LLM_TTS_MODEL,
      // Providers that answered with a fatal HTTP status this process and are
      // skipped by the fallback chain until restart.
      quarantined: getTtsProviderQuarantine(),
      disabledViaEnv: (process.env.TTS_DISABLED_PROVIDERS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    },
    gdrive: {
      scannerTokenPresent: Boolean(scannerToken),
      scannerLastError: (scanner as any)?.lastAuthError || null,
      // Which credential source the shared resolver settled on, and whether the
      // token exchange is currently failing for every candidate.
      oauth: getGoogleOAuthStatus(),
      lastOAuthError: getLastGoogleOAuthError(),
    },
    cron: {
      enabled: config.CRON_ENABLED,
      schedule: config.CRON_SCHEDULE,
    },
  });
});

// Force a fresh Google token exchange and report the outcome, so the dashboard
// can distinguish "no credentials" from "credentials revoked" without guessing.
app.post('/api/diagnostics/gdrive-token', async (_req: Request, res: Response) => {
  try {
    clearGoogleOAuthCache();
    const result = await resolveGoogleAccessToken(true);
    const status = getGoogleOAuthStatus();
    res.json({
      success: Boolean(result.accessToken),
      source: status.source,
      error: result.error || status.lastError || null,
      status,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Run a short TTS round-trip and report which provider actually produced audio.
app.post('/api/diagnostics/tts', async (_req: Request, res: Response) => {
  try {
    const renderer = (app as any).inputPipeline?.getReelRenderer?.();
    const tts = renderer?.getTtsService?.();
    if (!tts) return res.status(503).json({ error: 'TTS service not available' });
    const started = Date.now();
    const connection = await tts.testConnection?.();
    const buffer = await tts.synthesize('Test audio from the news automation pipeline.');
    res.json({
      success: Boolean(buffer && buffer.length > 500),
      provider: tts.lastUsedProvider || null,
      chain: connection?.activeProvider || null,
      chainConfig: process.env.TTS_PROVIDER_ORDER || '(default)',
      bytes: buffer?.length || 0,
      elapsedMs: Date.now() - started,
      quarantined: getTtsProviderQuarantine(),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/db/connect', async (_req: Request, res: Response) => {
  try {
    await initDatabase();
    res.json({ success: true, message: 'Database connected', dbName: config.MONGODB_DB_NAME });
  } catch (err: any) {
    logger.error({ err: err.message }, 'DB connect failed');
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- Input Pipeline Status ---
app.get('/api/pipeline/status', (_req: Request, res: Response) => {
  const inputPipeline = (app as any).inputPipeline as InputPipelineService | undefined;
  if (!inputPipeline) {
    return res.status(503).json({ error: 'Input pipeline not initialized' });
  }
  res.json(inputPipeline.getStatus());
});

// --- Input Cron Handlers (ASYNC by default, ?sync=true for sync) ---
app.all(['/api/cron/fetch', '/api/cron/fetch-rss', '/api/cron/folder/fetch'], async (req: Request, res: Response) => {
  const folderId = req.query.folderId as string | undefined;
  const inputPipeline = (app as any).inputPipeline as InputPipelineService | undefined;
  if (!inputPipeline) {
    return res.status(503).json({ error: 'Input pipeline not initialized' });
  }
  const sync = req.query.sync === 'true';
  const options = folderId ? { folderId } : undefined;
  if (sync) {
    try {
      const result = await inputPipeline.runFetchRss(options);
      return res.json(result);
    } catch (err: any) {
      logger.error({ err: err.message }, 'Cron fetch-rss sync failed');
      return res.status(500).json({ success: false, error: err.message });
    }
  }
  if (inputPipeline.isJobRunning()) {
    return res.json({ success: true, skipped: true, reason: 'Job already running' });
  }
  inputPipeline.runFetchRss(options).catch((err: any) => logger.error({ err: err.message }, 'Background fetch-rss failed'));
  res.json({ success: true, started: true, async: true });
});

app.all(['/api/cron/render', '/api/cron/render-reels', '/api/cron/folder/render'], async (req: Request, res: Response) => {
  const folderId = req.query.folderId as string | undefined;
  const inputPipeline = (app as any).inputPipeline as InputPipelineService | undefined;
  if (!inputPipeline) {
    return res.status(503).json({ error: 'Input pipeline not initialized' });
  }
  const sync = req.query.sync === 'true';
  const options = folderId ? { folderId } : undefined;
  if (sync) {
    try {
      const result = await inputPipeline.runRenderReels(options);
      return res.json(result);
    } catch (err: any) {
      logger.error({ err: err.message }, 'Cron render-reels sync failed');
      return res.status(500).json({ success: false, error: err.message });
    }
  }
  if (inputPipeline.isJobRunning()) {
    return res.json({ success: true, skipped: true, reason: 'Job already running' });
  }
  inputPipeline.runRenderReels(options).catch((err: any) => logger.error({ err: err.message }, 'Background render-reels failed'));
  res.json({ success: true, started: true, async: true });
});

app.all(['/api/cron/upload', '/api/cron/upload-drive', '/api/cron/folder/upload'], async (req: Request, res: Response) => {
  const folderId = req.query.folderId as string | undefined;
  const inputPipeline = (app as any).inputPipeline as InputPipelineService | undefined;
  if (!inputPipeline) {
    return res.status(503).json({ error: 'Input pipeline not initialized' });
  }
  const sync = req.query.sync === 'true';
  const options = folderId ? { folderId } : undefined;
  if (sync) {
    try {
      const result = await inputPipeline.runUploadDrive(options);
      return res.json(result);
    } catch (err: any) {
      logger.error({ err: err.message }, 'Cron upload-drive sync failed');
      return res.status(500).json({ success: false, error: err.message });
    }
  }
  if (inputPipeline.isJobRunning()) {
    return res.json({ success: true, skipped: true, reason: 'Job already running' });
  }
  inputPipeline.runUploadDrive(options).catch((err: any) => logger.error({ err: err.message }, 'Background upload-drive failed'));
  res.json({ success: true, started: true, async: true });
});

app.all(['/api/cron/full', '/api/cron/folder/full'], async (req: Request, res: Response) => {
  const folderId = req.query.folderId as string | undefined;
  const inputPipeline = (app as any).inputPipeline as InputPipelineService | undefined;
  if (!inputPipeline) {
    return res.status(503).json({ error: 'Input pipeline not initialized' });
  }
  const sync = req.query.sync === 'true';
  const options = folderId ? { folderId } : undefined;
  if (sync) {
    try {
      const result = await inputPipeline.runFullPipeline(options);
      return res.json(result);
    } catch (err: any) {
      logger.error({ err: err.message }, 'Cron full-pipeline sync failed');
      return res.status(500).json({ success: false, error: err.message });
    }
  }
  if (inputPipeline.isJobRunning()) {
    return res.json({ success: true, skipped: true, reason: 'Job already running' });
  }
  inputPipeline.runFullPipeline(options).catch((err: any) => logger.error({ err: err.message }, 'Background full-pipeline failed'));
  res.json({ success: true, started: true, async: true });
});

// --- Output Cron Handler (SYNC for cron-job.org) ---
app.all('/api/cron/output', async (req: Request, res: Response) => {
  const outputPipeline = (app as any).outputPipeline as OutputPipelineService | undefined;
  if (!outputPipeline) {
    return res.status(503).json({ error: 'Output pipeline not initialized' });
  }
  try {
    const result = await outputPipeline.runOutputCron({
      folderId: req.query.folderId as string | undefined,
    });
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Output cron failed');
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- Reel Metrics Cron Handler (SYNC for cron-job.org) ---
// Pulls Facebook Reels insights for recent publishes and stores gate + A/B
// snapshots. Schedule it a few hours after the output cron so fresh reels have
// views to report.
app.all('/api/cron/metrics', async (req: Request, res: Response) => {
  try {
    const q = { ...(req.query as any), ...(req.body && typeof req.body === 'object' ? req.body : {}) };
    const result = await reelMetricsService.refreshRecent({
      days: q.days ? Number(q.days) : undefined,
      limit: q.limit ? Number(q.limit) : undefined,
      pageId: typeof q.pageId === 'string' && q.pageId !== 'all' ? q.pageId : undefined,
    });
    res.json({ success: true, ...result });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Metrics cron failed');
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- cron-job.org management proxy (API key stays server-side) ---
const CRON_JOB_API_BASE = 'https://api.cron-job.org';

async function resolveCronJobKey(): Promise<string | undefined> {
  // Mongo first: a stale CRONJOB_API_KEY in the server env (which 401s) must not override the stored, working key.
  try {
    if (isDbConnected()) {
      const db = getDatabase();
      const doc: any = await db.collection('settings').findOne({
        $or: [{ _id: 'CRONJOB_API_KEY' }, { key: 'CRONJOB_API_KEY' }],
      } as any);
      const value = String(doc?.value || doc?.apiKey || '').trim();
      if (value) return value;
    }
  } catch { /* fall through to env */ }
  return config.CRONJOB_API_KEY || undefined;
}

async function cronJobFetch(path: string, init: { method?: string; body?: any } = {}): Promise<{ status: number; data: any }> {
  const key = await resolveCronJobKey();
  if (!key) return { status: 0, data: null };
  const resp = await fetch(`${CRON_JOB_API_BASE}${path}`, {
    method: init.method || 'GET',
    headers: {
      Authorization: `Bearer ${key}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  let data: any = null;
  try { data = await resp.json(); } catch { /* empty body */ }
  return { status: resp.status, data };
}

function cronJobErrorMessage(data: any, status: number): string {
  return data?.error?.message || data?.message || data?.error || `cron-job.org request failed (HTTP ${status})`;
}

app.get('/api/cron-job/jobs', async (_req: Request, res: Response) => {
  try {
    const { status, data } = await cronJobFetch('/jobs');
    if (status === 0) return res.json({ configured: false, jobs: [] });
    if (status !== 200) return res.status(status).json({ error: cronJobErrorMessage(data, status) });
    res.json({ configured: true, jobs: data?.jobs || [], someFailed: !!data?.someFailed });
  } catch (err: any) {
    logger.error({ err: err.message }, 'List cron-job.org jobs failed');
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/cron-job/jobs/:id', async (req: Request, res: Response) => {
  const id = String(req.params.id || '').replace(/[^0-9]/g, '');
  if (!id) return res.status(400).json({ error: 'Invalid job id' });
  try {
    const { status, data } = await cronJobFetch(`/jobs/${id}`);
    if (status === 0) return res.status(503).json({ error: 'cron-job.org API key not configured (set CRONJOB_API_KEY)' });
    if (status !== 200) return res.status(status).json({ error: cronJobErrorMessage(data, status) });
    res.json(data);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Get cron-job.org job failed');
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/cron-job/jobs', async (req: Request, res: Response) => {
  try {
    const { status, data } = await cronJobFetch('/jobs', { method: 'PUT', body: req.body });
    if (status === 0) return res.status(503).json({ error: 'cron-job.org API key not configured (set CRONJOB_API_KEY)' });
    if (status !== 200) return res.status(status).json({ error: cronJobErrorMessage(data, status) });
    res.json(data);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Create cron-job.org job failed');
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/cron-job/jobs/:id', async (req: Request, res: Response) => {
  const id = String(req.params.id || '').replace(/[^0-9]/g, '');
  if (!id) return res.status(400).json({ error: 'Invalid job id' });
  try {
    const { status, data } = await cronJobFetch(`/jobs/${id}`, { method: 'PATCH', body: req.body });
    if (status === 0) return res.status(503).json({ error: 'cron-job.org API key not configured (set CRONJOB_API_KEY)' });
    if (status !== 200) return res.status(status).json({ error: cronJobErrorMessage(data, status) });
    res.json(data ?? {});
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update cron-job.org job failed');
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/cron-job/jobs/:id', async (req: Request, res: Response) => {
  const id = String(req.params.id || '').replace(/[^0-9]/g, '');
  if (!id) return res.status(400).json({ error: 'Invalid job id' });
  try {
    const { status, data } = await cronJobFetch(`/jobs/${id}`, { method: 'DELETE' });
    if (status === 0) return res.status(503).json({ error: 'cron-job.org API key not configured (set CRONJOB_API_KEY)' });
    if (status !== 200) return res.status(status).json({ error: cronJobErrorMessage(data, status) });
    res.json(data ?? {});
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete cron-job.org job failed');
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/cron-job/jobs/:id/history', async (req: Request, res: Response) => {
  const id = String(req.params.id || '').replace(/[^0-9]/g, '');
  if (!id) return res.status(400).json({ error: 'Invalid job id' });
  try {
    const { status, data } = await cronJobFetch(`/jobs/${id}/history`);
    if (status === 0) return res.status(503).json({ error: 'cron-job.org API key not configured (set CRONJOB_API_KEY)' });
    if (status !== 200) return res.status(status).json({ error: cronJobErrorMessage(data, status) });
    res.json(data);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Get cron-job.org history failed');
    res.status(500).json({ error: err.message });
  }
});

// Run a job now: read its URL + method from cron-job.org, fire it, return the upstream status.
// The job URL is fetched server-side so the client cannot point the proxy at arbitrary hosts.
app.post('/api/cron-job/jobs/:id/run', async (req: Request, res: Response) => {
  const id = String(req.params.id || '').replace(/[^0-9]/g, '');
  if (!id) return res.status(400).json({ error: 'Invalid job id' });
  try {
    const { status, data } = await cronJobFetch(`/jobs/${id}`);
    if (status === 0) return res.status(503).json({ error: 'cron-job.org API key not configured (set CRONJOB_API_KEY)' });
    if (status !== 200) return res.status(status).json({ error: cronJobErrorMessage(data, status) });
    const job = data?.job || data || {};
    const url = String(job.url || '').trim();
    if (!url) return res.status(400).json({ error: 'Job has no URL to run' });
    const method = job.requestMethod === 1 ? 'POST' : 'GET';
    const target = await fetch(url, { method, signal: AbortSignal.timeout(30000) });
    let body = '';
    try { body = (await target.text()).slice(0, 2000); } catch { /* no body */ }
    res.json({ ok: target.ok, httpStatus: target.status, ranUrl: url, method, body });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Run cron-job.org job now failed');
    res.status(500).json({ error: err.message });
  }
});

// Folder and article documents use sha1-derived 24-char hex _id *strings*, not
// ObjectIds. Accept both shapes so lookups never silently miss every real row,
// and never coerce (which throws on non-hex ids).
function folderIdCandidates(id: string): any[] {
  const raw = String(id || '').trim();
  const out: any[] = [raw];
  if (/^[0-9a-fA-F]{24}$/.test(raw)) out.push(new ObjectId(raw));
  return out;
}

// --- Folders ---
/**
 * Resolve the display names of the accounts a folder publishes to. The names
 * are stored on the folder document (so a folder row is self-contained), but
 * are derived from the authoritative channel collections when the linked ids
 * change. `enrichFoldersForView` then adds live status/activity from those
 * collections without exposing any credentials.
 */
async function resolveFolderChannelNames(folder: Record<string, any>): Promise<Record<string, string>> {
  try {
    const db = getDatabase();
    const [pages, groups, youtube, telegram] = await Promise.all([
      db.collection('facebook_pages').find({}).toArray(),
      db.collection('facebook_groups').find({}).toArray(),
      db.collection('youtube_channels').find({}).toArray(),
      db.collection('telegram_channels').find({}).toArray(),
    ]);
    const pageId = String(folder.pageId || '');
    const page = pages.find((p: any) => String(p._id) === pageId);
    const linkedGroups = groups.filter((g: any) => String(g.pageId || '') === pageId);
    const yt = folder.youtubeChannelId
      ? youtube.find((c: any) => String(c._id) === String(folder.youtubeChannelId))
      : youtube.find((c: any) => String(c.targetPageId || '') === pageId);
    const tg = folder.telegramChannelId
      ? telegram.find((c: any) => String(c._id) === String(folder.telegramChannelId))
      : undefined;

    return {
      fbPageName: String(page?.name || folder.pageName || ''),
      fbGroupsName: linkedGroups.map((g: any) => String(g.name || '')).filter(Boolean).join(', '),
      ytChannelTitle: String(yt?.title || ''),
      telegramChannelTitle: String(tg?.title || ''),
      tiktokChannelTitle: String(folder.tiktokChannelTitle || (folder.autoPostTikTok ? 'TikTok' : '')),
    };
  } catch (err: any) {
    logger.warn({ err: err.message }, 'Resolve folder channel names failed');
    return {
      fbPageName: String(folder.pageName || ''),
      fbGroupsName: '',
      ytChannelTitle: '',
      telegramChannelTitle: '',
      tiktokChannelTitle: '',
    };
  }
}

async function enrichFoldersForView(folders: any[]): Promise<any[]> {
  if (folders.length === 0) return [];
  try {
    const db = getDatabase();
    // Publication activity (last post/share/upload) is read from the
    // Publication Audit view, so this folder view only carries account status.
    const [pages, groups, youtube, telegram] = await Promise.all([
      db.collection('facebook_pages').find({}).toArray(),
      db.collection('facebook_groups').find({}).toArray(),
      db.collection('youtube_channels').find({}).toArray(),
      db.collection('telegram_channels').find({}).toArray(),
    ]);

    return folders.map((folder) => {
      const pageId = String(folder.pageId || '');
      const page = pages.find((p: any) => String(p._id) === pageId);
      const linkedGroups = groups.filter((g: any) => String(g.pageId || '') === pageId);
      const yt = folder.youtubeChannelId
        ? youtube.find((c: any) => String(c._id) === String(folder.youtubeChannelId))
        : youtube.find((c: any) => String(c.targetPageId || '') === pageId && !folder.youtubeChannelId);
      const tg = folder.telegramChannelId
        ? telegram.find((c: any) => String(c._id) === String(folder.telegramChannelId))
        : undefined;

      const names: Record<string, string> = {
        fbPageName: String(page?.name || folder.pageName || ''),
        fbGroupsName: linkedGroups.map((g: any) => String(g.name || '')).filter(Boolean).join(', '),
        ytChannelTitle: String(yt?.title || folder.ytChannelTitle || ''),
        telegramChannelTitle: String(tg?.title || folder.telegramChannelTitle || ''),
        tiktokChannelTitle: String(folder.tiktokChannelTitle || (folder.autoPostTikTok ? 'TikTok' : '')),
      };

      const view: Record<string, any> = redactChannelSecrets(folder as Record<string, any>);
      // Publication timing belongs to the audit view; keep it out of the
      // folder listing entirely while leaving the stored pipeline state intact.
      delete view.lastPostedAt;
      delete view.lastPostedFile;
      return {
        ...view,
        ...names,
        accounts: {
          facebookPage: {
            linked: Boolean(page),
            active: page ? Boolean(page.isActive) : null,
            tokenExpiresAt: page?.tokenExpiresAt ? new Date(page.tokenExpiresAt).toISOString() : null,
          },
          facebookGroups: {
            total: linkedGroups.length,
            active: linkedGroups.filter((g: any) => g.isActive !== false).length,
          },
          youtubeChannel: {
            linked: Boolean(yt),
            active: yt ? Boolean(yt.isActive) : null,
            autoUpload: yt ? Boolean(yt.autoUpload) : Boolean(folder.autoPostYouTube),
            videoCount: yt?.videoCount || '',
          },
          telegramChannel: {
            linked: Boolean(tg),
            active: tg ? Boolean(tg.isActive) : null,
          },
          tiktok: {
            connected: Boolean((folder as any).tiktokAccessToken),
          },
        },
      };
    });
  } catch (err: any) {
    logger.warn({ err: err.message }, 'Enrich folders for view failed');
    return folders.map((f) => redactChannelSecrets(f as Record<string, any>));
  }
}

app.get('/api/folders', async (_req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const configs = await db.collection('gdrive_reel_configs').find({}).toArray();
    res.json(await enrichFoldersForView(configs));
  } catch (err: any) {
    logger.error({ err: err.message }, 'List folders failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/folders', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const {
      folderUrlOrId,
      name,
      pageId,
      pageName,
      sourceId,
      scheduleIntervalHours = 1,
      captionStrategy = 'viral_hashtags',
      requireOriginalContent = true,
    } = req.body;
    if (!folderUrlOrId || !pageId) {
      return res.status(400).json({ error: 'folderUrlOrId and pageId are required' });
    }
    const folderId = folderUrlOrId.includes('folders/')
      ? folderUrlOrId.split('folders/')[1]?.split(/[?&]/)[0]
      : folderUrlOrId;
    const doc = {
      _id: new ObjectId(createHash('sha1').update(folderId).digest('hex').slice(0, 24)),
      name: name || `Folder ${folderId.slice(0, 8)}`,
      folderUrlOrId,
      folderId,
      pageId,
      pageName: pageName || '',
      sourceId: sourceId || '',
      isActive: true,
      scheduleIntervalHours,
      cronExpression: `0 */${scheduleIntervalHours} * * *`,
      category: '',
      customHashtags: '',
      captionStrategy: (captionStrategy === 'editorial' || captionStrategy === 'custom'
        ? captionStrategy
        : 'viral_hashtags') as 'viral_hashtags' | 'custom' | 'editorial',
      requireOriginalContent: requireOriginalContent !== false,
      customCaption: '',
      firstCommentText: '',
      orderStrategy: 'oldest_first' as const,
      postedVideoIds: [],
      postedVideoNames: [],
      deleteAfterPosting: false,
      deleteAction: 'trash' as const,
      fbPageName: '',         // Name of linked Facebook Page
      fbGroupsName: '',       // Name of linked Facebook Group
      ytChannelTitle: '',     // Name of linked YouTube Channel
      telegramChannelTitle: '', // Name of linked Telegram Channel
      tiktokChannelTitle: '', // Name of linked TikTok Channel
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    Object.assign(doc, await resolveFolderChannelNames(doc));
    await db.collection('gdrive_reel_configs').insertOne(doc);
    res.json(doc);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Create folder failed');
    res.status(500).json({ error: err.message });
  }
});

// Folder documents use a sha1-derived 24-char hex _id, so accept both that and
// a plain string id, and reject anything that would make the driver throw.
app.patch('/api/folders/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const updates: Record<string, any> = { ...(req.body || {}), updatedAt: new Date() };
    delete updates._id;
    delete updates.postedVideoIds;
    delete updates.postedVideoNames;

    // Keep cronExpression in sync when the schedule interval changes.
    if (updates.scheduleIntervalHours !== undefined) {
      const hours = Number(updates.scheduleIntervalHours);
      if (!Number.isFinite(hours) || hours < 1 || hours > 24) {
        return res.status(400).json({ error: 'scheduleIntervalHours must be between 1 and 24' });
      }
      updates.scheduleIntervalHours = hours;
      if (updates.cronExpression === undefined) {
        updates.cronExpression = `0 */${hours} * * *`;
      }
    }
    if (updates.deleteAction !== undefined && !['trash', 'delete', 'none'].includes(updates.deleteAction)) {
      return res.status(400).json({ error: 'deleteAction must be one of: trash, delete, none' });
    }

    const result = await db.collection('gdrive_reel_configs').findOneAndUpdate(
      { _id: { $in: folderIdCandidates(req.params.id) } },
      { $set: { ...updates, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!result) return res.status(404).json({ error: 'Folder not found' });
    const names = await resolveFolderChannelNames(result as Record<string, any>);
    const refreshed = await db.collection('gdrive_reel_configs').findOneAndUpdate(
      { _id: { $in: folderIdCandidates(req.params.id) } },
      { $set: { ...names, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
    res.json(refreshed || result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update folder failed');
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/folders/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const result = await db
      .collection('gdrive_reel_configs')
      .deleteOne({ _id: { $in: folderIdCandidates(req.params.id) } });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Folder not found' });
    res.json({ success: true, deletedId: req.params.id });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete folder failed');
    res.status(500).json({ error: err.message });
  }
});

// --- RSS Sources CRUD ---
app.get('/api/sources', async (_req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const sources = await db.collection('rss_sources').find({}).sort({ createdAt: -1 }).toArray();

    // Attach live article counts per source so the dashboard can show real
    // numbers instead of guessing at field names that are never persisted.
    const counts = await db
      .collection('news_articles')
      .aggregate([{ $group: { _id: '$sourceId', count: { $sum: 1 } } }])
      .toArray()
      .catch(() => [] as any[]);
    const countMap = new Map<string, number>(
      counts.map((c: any) => [String(c._id ?? ''), Number(c.count) || 0])
    );

    res.json(
      sources.map((s: any) => ({
        ...s,
        articleCount: countMap.get(String(s._id)) || 0,
        lastPolledAt: s.lastPolledAt || null,
        lastReelsCreated: s.lastReelsCreated ?? 0,
        lastUploadedToDrive: s.lastUploadedToDrive ?? 0,
      }))
    );
  } catch (err: any) {
    logger.error({ err: err.message }, 'List sources failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sources', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { name, url, pageId, templateId, gdriveFolderUrlOrId, reelTheme, reelDuration } = req.body;
    if (!name || !url) {
      return res.status(400).json({ error: 'name and url are required' });
    }
    const doc = {
      _id: new ObjectId(createHash('sha1').update(url).digest('hex').slice(0, 24)),
      name,
      url,
      pageId: pageId || '',
      templateId: templateId || '',
      gdriveFolderUrlOrId: gdriveFolderUrlOrId || '',
      gdriveFolderId: gdriveFolderUrlOrId
        ? gdriveFolderUrlOrId.includes('folders/')
          ? gdriveFolderUrlOrId.split('folders/')[1]?.split(/[?&]/)[0]
          : gdriveFolderUrlOrId
        : '',
      reelTheme: reelTheme || config.REEL_DEFAULT_THEME,
      reelDuration: reelDuration || config.REEL_DEFAULT_DURATION,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.collection('rss_sources').insertOne(doc);
    res.json(doc);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Create source failed');
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/sources/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const updates = { ...req.body, updatedAt: new Date() };
    delete updates._id;
    const result = await db.collection('rss_sources').findOneAndUpdate(
      { _id: { $in: folderIdCandidates(id) } },
      { $set: updates },
      { returnDocument: 'after' }
    );
    if (!result) return res.status(404).json({ error: 'Source not found' });
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update source failed');
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/sources/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const result = await db.collection('rss_sources').deleteOne({ _id: { $in: folderIdCandidates(id) } });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Source not found' });
    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete source failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sources/test', async (req: Request, res: Response) => {
  try {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'url is required' });
    const inputPipeline = (app as any).inputPipeline as InputPipelineService | undefined;
    if (!inputPipeline) return res.status(503).json({ error: 'Input pipeline not initialized' });
    const result = await inputPipeline.testRssSource(url);
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Test RSS source failed');
    res.status(500).json({ error: err.message });
  }
});

// --- News Articles ---
app.get('/api/news-articles', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const limit = queryInteger(req.query.limit, 'limit', 50, 200);
    const skip = queryInteger(req.query.skip, 'skip', 0, 1_000_000, 0);
    const filter = dashboardFilter(req.query, 'articles');
    const sortStr = queryText(req.query.sort, 'sort') || '-createdAt';
    if (!/^-?(createdAt|updatedAt|headline|status)$/.test(sortStr)) {
      throw new FilterValidationError('Unsupported article sort field');
    }
    const sortObj: Record<string, 1 | -1> = {};
    const sortField = sortStr.startsWith('-') ? sortStr.slice(1) : sortStr;
    const sortDir = sortStr.startsWith('-') ? -1 : 1;
    sortObj[sortField] = sortDir;
    const articles = await db
      .collection('news_articles')
      .find(filter)
      .sort(sortObj)
      .skip(skip)
      .limit(limit)
      .toArray();
    const total = await db.collection('news_articles').countDocuments(filter);
    res.json({ articles, total, page: Math.floor(skip / limit) + 1 });
  } catch (err: any) {
    logger.error({ err: err.message }, 'List articles failed');
    res.status(err instanceof FilterValidationError ? 400 : 500).json({ error: err.message });
  }
});

app.patch('/api/news-articles/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const updates = { ...req.body, updatedAt: new Date() };
    delete updates._id;
    // Article _ids are 24-char hex *strings*, not ObjectIds, so match both
    // shapes rather than coercing (which silently missed every real row).
    const result = await db.collection<{ _id: string }>('news_articles').findOneAndUpdate(
      { _id: { $in: folderIdCandidates(id) } },
      { $set: updates },
      { returnDocument: 'after' }
    );
    if (!result) return res.status(404).json({ error: 'Article not found' });
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update article failed');
    res.status(500).json({ error: err.message });
  }
});

// Manually enqueue an article (dashboard "Add Article"). Mirrors the fields the
// input pipeline expects so a hand-added row flows through render -> upload like
// an ingested RSS item.
app.post('/api/news-articles', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const body = req.body || {};
    // Accept both the API-native field names and the dashboard modal's names.
    const title = body.title ?? body.headline;
    const description = body.description ?? body.summary;
    const link = body.link ?? body.url ?? body.driveFile;
    const imageUrl = body.imageUrl ?? body.image;
    const category = body.category;
    const sourceId = body.sourceId ?? body.source;
    const pubDate = body.pubDate;
    const status = body.status || 'ingested';
    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: 'title (or headline) is required' });
    }
    const VALID_STATUSES = [
      'ingested', 'queued', 'rendering', 'rendered',
      'uploaded_to_drive', 'publishing', 'published', 'failed', 'skipped',
    ];
    if (!VALID_STATUSES.includes(String(status))) {
      return res.status(400).json({ error: `status must be one of: ${VALID_STATUSES.join(', ')}` });
    }
    const now = new Date();
    const resolvedLink = String(link || '').trim() || `manual://${createHash('sha1').update(String(title)).digest('hex').slice(0, 16)}`;
    const resolvedSourceId = String(sourceId || '').trim() || 'manual';
    const guid = `manual-${createHash('sha1').update(`${resolvedSourceId}|${resolvedLink}`).digest('hex').slice(0, 20)}`;
    const existing = await db.collection<NewsArticle>('news_articles').findOne({ guid });
    if (existing) {
      return res.status(409).json({ error: 'An article with this source/link already exists', article: existing });
    }
    const doc: NewsArticle = {
      _id: new ObjectId().toHexString(),
      sourceId: resolvedSourceId,
      guid,
      link: resolvedLink,
      title: String(title).trim(),
      description: description ? String(description) : '',
      category: category ? String(category) : undefined,
      pubDate: pubDate ? new Date(pubDate) : now,
      imageUrl: imageUrl ? String(imageUrl) : null,
      status,
      gdriveFileId: null,
      gdriveFolderId: null,
      renderedVideoPath: null,
      gdriveUploadStatus: 'pending',
      createdAt: now,
      updatedAt: now,
    };
    await db.collection<NewsArticle>('news_articles').insertOne(doc as any);
    logger.info({ articleId: doc._id }, 'Manual article created');
    res.status(201).json(doc);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Create article failed');
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/news-articles/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    if (!ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid article id' });
    const result = await db.collection<{ _id: string }>('news_articles').deleteOne({ _id: id });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Article not found' });
    res.json({ success: true, deletedId: id });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete article failed');
    res.status(500).json({ error: err.message });
  }
});

// --- Configuration Variables (database-backed credentials) ---
// Every API key lives in the `config_variables` table as { variable, value }.
// The database is authoritative; .env / host env vars are bootstrap-only.

/**
 * Recreates the pipeline services so constructor-captured config (TTS provider
 * keys, Drive clients, scanner credentials) picks up a rotated value without a
 * restart. The previous instances keep running to completion if a cron is in
 * flight — they are simply no longer reachable from the routes.
 */
function rebuildPipelines(): { rebuilt: boolean; error?: string } {
  try {
    const input = new InputPipelineService();
    const output = new OutputPipelineService();
    (app as any).inputPipeline = input;
    (app as any).outputPipeline = output;
    logger.info('Pipeline services rebuilt after configuration change');
    return { rebuilt: true };
  } catch (err: any) {
    logger.error({ err: err?.message || err }, 'Pipeline rebuild failed');
    return { rebuilt: false, error: err?.message || String(err) };
  }
}

app.get('/api/config-variables', async (req: Request, res: Response) => {
  try {
    const includeSecrets = req.query.includeSecrets === 'true';
    const vars = await listConfigVariables(!includeSecrets);
    res.json({
      collection: CONFIG_VARIABLES_COLLECTION,
      count: vars.length,
      secretsRedacted: !includeSecrets,
      variables: vars,
      bootstrapOnly: [...BOOTSTRAP_ONLY],
      // Known variables still supplied by the environment only — seed them to
      // make the database the single source of truth.
      envOnly: listEnvOnlyVariables(),
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'List config variables failed');
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/config-variables/:variable', async (req: Request, res: Response) => {
  try {
    const row = await getConfigVariable(req.params.variable);
    if (!row) return res.status(404).json({ error: 'Variable not found' });
    // Never return a secret value over the wire, even for a single lookup.
    if (row.isSecret) row.value = null;
    res.json(row);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Get config variable failed');
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/config-variables/:variable', async (req: Request, res: Response) => {
  try {
    const { value, description, category } = req.body || {};
    if (value === undefined) return res.status(400).json({ error: 'value is required' });
    if (BOOTSTRAP_ONLY.has(req.params.variable)) {
      return res.status(400).json({
        error: `${req.params.variable} is bootstrap-only: it is needed to open the database connection, so it must stay in the environment.`,
      });
    }
    const saved = await setConfigVariable(req.params.variable, String(value), {
      description,
      category,
    });
    // Rebuild so services that captured the old value in their constructor
    // (TTS providers, Drive clients) actually use the new one.
    const rebuild = req.body?.rebuildServices === false ? { rebuilt: false } : rebuildPipelines();
    logger.info({ variable: saved.variable }, 'Config variable updated');
    res.json({ success: true, applied: true, ...saved, value: null, services: rebuild });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Set config variable failed');
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/config-variables/:variable', async (req: Request, res: Response) => {
  try {
    if (BOOTSTRAP_ONLY.has(req.params.variable)) {
      return res.status(400).json({ error: `${req.params.variable} is bootstrap-only and cannot be deleted.` });
    }
    const removed = await deleteConfigVariable(req.params.variable);
    if (!removed) return res.status(404).json({ error: 'Variable not found' });
    const rebuild = rebuildPipelines();
    res.json({ success: true, variable: req.params.variable, services: rebuild });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete config variable failed');
    res.status(500).json({ error: err.message });
  }
});

// Re-read the table into the running process (no restart needed).
app.post('/api/config-variables/reload', async (req: Request, res: Response) => {
  try {
    const result = await loadConfigVariables();
    const rebuild = req.body?.rebuildServices === false ? { rebuilt: false } : rebuildPipelines();
    res.json({ success: true, ...result, services: rebuild });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Reload config variables failed');
    res.status(500).json({ error: err.message });
  }
});

// Copy environment-provided values into the table so they become DB-managed.
app.post('/api/config-variables/seed', async (req: Request, res: Response) => {
  try {
    const overwrite = req.body?.overwrite === true;
    const result = await seedConfigVariablesFromEnv(overwrite);
    res.json({ success: true, ...result });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Seed config variables failed');
    res.status(500).json({ error: err.message });
  }
});

// --- Settings ---
// Channel documents hold live OAuth secrets (page access tokens, refresh tokens,
// client secrets). Never ship those to the browser: replace each with a boolean
// so the UI can still show "configured / not configured".
const SECRET_FIELDS = [
  'accessToken',
  'refreshToken',
  'clientSecret',
  'botToken',
  'apiKey',
  'password',
  'sessionCookie',
  'tiktokAccessToken',
] as const;

function redactChannelSecrets<T extends Record<string, any>>(doc: T): Record<string, any> {
  const out: Record<string, any> = { ...doc };
  for (const field of SECRET_FIELDS) {
    if (field in out) {
      const present = Boolean(out[field]);
      delete out[field];
      out[`has${field.charAt(0).toUpperCase()}${field.slice(1)}`] = present;
    }
  }
  return out;
}

// Read-only view of the effective runtime configuration. Secrets are redacted to
// a shape hint so the dashboard can show "configured / not configured" without
// ever shipping a key to the browser.
function redact(value: string | undefined | null): string {
  const v = String(value ?? '');
  if (!v) return '';
  if (v.length <= 8) return '••••';
  return `${v.slice(0, 4)}••••${v.slice(-4)}`;
}

app.get('/api/settings', (_req: Request, res: Response) => {
  res.json({
    readOnly: true,
    note: 'These values come from the deployment environment. Change them in the host (Render/Vercel) environment settings, not here.',
    mongodb: {
      uri: redact(config.MONGODB_URI),
      dbName: process.env.MONGODB_DB_NAME || 'news_automation',
      connected: isDbConnected(),
      lastError: getLastDbError() || null,
    },
    env: {
      nodeEnv: process.env.NODE_ENV || 'development',
      platform: process.env.VERCEL ? 'vercel' : process.env.RENDER ? 'render' : 'local',
      port: config.PORT,
    },
    llm: {
      baseUrl: config.LLM_BASE_URL || '',
      model: (config as any).LLM_MODEL || '',
      apiKey: redact((config as any).LLM_API_KEY),
      configured: !!((config as any).LLM_API_KEY && config.LLM_BASE_URL),
    },
    tts: {
      baseUrl: config.LLM_TTS_BASE_URL || '',
      model: config.LLM_TTS_MODEL || '',
      modelBn: config.LLM_TTS_MODEL_BN || '',
      disabledProviders: (process.env.TTS_DISABLED_PROVIDERS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    },
    render: {
      defaultTheme: config.REEL_DEFAULT_THEME,
      resolution: config.REEL_RESOLUTION,
    },
  });
});

app.post('/api/settings', (req: Request, res: Response) => {
  const attempted = Object.keys(req.body || {});
  res.status(400).json({
    error:
      'Runtime settings are read-only. Configuration is supplied by the deployment environment; ' +
      'update the environment variables on your host and redeploy.',
    attemptedKeys: attempted,
    hint: 'See GET /api/settings for the effective values.',
  });
});

// --- Themes ---
app.get('/api/themes', (_req: Request, res: Response) => {
  res.json({
    themes: REEL_THEME_IDS,
    details: REEL_THEMES,
    default: config.REEL_DEFAULT_THEME,
  });
});

// --- Render Test ---
app.post('/api/render-test', async (req: Request, res: Response) => {
  try {
    const inputPipeline = (app as any).inputPipeline as InputPipelineService | undefined;
    if (!inputPipeline) return res.status(503).json({ error: 'Input pipeline not initialized' });
    const { articleId, theme } = req.body;
    if (!articleId) return res.status(400).json({ error: 'articleId is required' });
    if (theme !== undefined && theme !== null && theme !== '' && !isReelTheme(theme)) {
      return res.status(400).json({
        error: `Unknown theme "${theme}".`,
        validThemes: REEL_THEME_IDS,
      });
    }
    const result = await inputPipeline.renderTestReel(articleId, theme);
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Render test failed');
    res.status(500).json({ error: err.message });
  }
});

// --- Retry Failed Article ---
app.post('/api/news-articles/:id/retry', async (req: Request, res: Response) => {
  try {
    const inputPipeline = (app as any).inputPipeline as InputPipelineService | undefined;
    if (!inputPipeline) return res.status(503).json({ error: 'Input pipeline not initialized' });
    const result = await inputPipeline.retryFailedArticle(req.params.id);
    if (!result.success && result.error?.includes('not found')) {
      return res.status(404).json(result);
    }
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Article retry failed');
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- Google Drive Status ---
app.get('/api/gdrive/status', async (req: Request, res: Response) => {
  try {
    const outputPipeline = (app as any).outputPipeline as OutputPipelineService | undefined;
    const scanner = outputPipeline?.getScanner?.();
    const token = await scanner?.getOAuthToken?.().catch(() => null);
    const folders = await getDatabase().collection('gdrive_reel_configs').find({ isActive: true }).toArray();
    res.json({
      authenticated: Boolean(token),
      folders: folders.map((f) => ({
        id: f._id,
        name: f.name,
        folderId: f.folderId,
        pageId: f.pageId,
        pageName: f.pageName,
        isActive: f.isActive,
        lastPostedAt: f.lastPostedAt,
        postedCount: f.postedVideoIds?.length || 0,
      })),
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'GDrive status failed');
    res.status(500).json({ error: err.message });
  }
});

// --- Google Drive Settings ---
app.get('/api/gdrive/settings', async (req: Request, res: Response) => {
  try {
    const outputPipeline = (app as any).outputPipeline as OutputPipelineService | undefined;
    const scanner = outputPipeline?.getScanner?.();
    const token = await scanner?.getOAuthToken?.().catch(() => null);
    const { folderId } = req.query;
    let configDoc = null;
    if (folderId) {
      configDoc = await getDatabase().collection('gdrive_reel_configs').findOne({ folderId: folderId as string });
    } else {
      configDoc = await getDatabase().collection('gdrive_reel_configs').findOne({ isActive: true });
    }
    res.json({
      authenticated: Boolean(token),
      config: configDoc
        ? {
            _id: configDoc._id,
            name: configDoc.name,
            folderId: configDoc.folderId,
            pageId: configDoc.pageId,
            pageName: configDoc.pageName,
            youtubeChannelId: configDoc.youtubeChannelId,
            autoPostYouTube: configDoc.autoPostYouTube,
            autoPostTikTok: configDoc.autoPostTikTok,
            autoPostTelegram: configDoc.autoPostTelegram,
            telegramChannelId: configDoc.telegramChannelId,
            postStory: configDoc.postStory,
            shareToGroups: configDoc.shareToGroups,
            scheduleIntervalHours: configDoc.scheduleIntervalHours,
            category: configDoc.category,
            customHashtags: configDoc.customHashtags,
            captionStrategy: configDoc.captionStrategy,
            requireOriginalContent: configDoc.requireOriginalContent,
            aiDisclosure: configDoc.aiDisclosure,
            customCaption: configDoc.customCaption,
            firstCommentText: configDoc.firstCommentText,
            orderStrategy: configDoc.orderStrategy,
            deleteAfterPosting: configDoc.deleteAfterPosting,
            deleteAction: configDoc.deleteAction,
            isActive: configDoc.isActive,
          }
        : null,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'GDrive settings failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/gdrive/settings', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { folderId, ...updates } = req.body;
    if (!folderId) return res.status(400).json({ error: 'folderId is required' });
    const allowed = [
      'name',
      'pageId',
      'pageName',
      'youtubeChannelId',
      'autoPostYouTube',
      'autoPostTikTok',
      'autoPostTelegram',
      'telegramChannelId',
      'postStory',
      'shareToGroups',
      'scheduleIntervalHours',
      'category',
      'customHashtags',
      'captionStrategy',
      'requireOriginalContent',
      'aiDisclosure',
      'customCaption',
      'firstCommentText',
      'orderStrategy',
      'deleteAfterPosting',
      'deleteAction',
      'isActive',
    ];
    const filtered: Record<string, any> = { updatedAt: new Date() };
    for (const key of allowed) {
      if (updates[key] !== undefined) filtered[key] = updates[key];
    }
    if (filtered.scheduleIntervalHours) {
      filtered.cronExpression = `0 */${filtered.scheduleIntervalHours} * * *`;
    }
    const result = await db.collection('gdrive_reel_configs').findOneAndUpdate(
      { folderId },
      { $set: filtered },
      { returnDocument: 'after', upsert: false }
    );
    if (!result) return res.status(404).json({ error: 'Folder config not found' });
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update GDrive settings failed');
    res.status(500).json({ error: err.message });
  }
});

// --- Fix Staged ---
app.post('/api/gdrive/fix-staged', async (req: Request, res: Response) => {
  try {
    const inputPipeline = (app as any).inputPipeline as InputPipelineService | undefined;
    if (!inputPipeline) return res.status(503).json({ error: 'Input pipeline not initialized' });
    const { folderId } = req.body;
    const result = await inputPipeline.fixStagedUploads(folderId);
    res.json({ success: true, ...result });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Fix staged failed');
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// OUTPUT PIPELINE ROUTES
// ==========================================

// --- Google Drive Scan ---
app.all('/api/scan', async (req: Request, res: Response) => {
  try {
    const outputPipeline = (app as any).outputPipeline as OutputPipelineService | undefined;
    if (!outputPipeline) return res.status(503).json({ error: 'Output pipeline not initialized' });
    const scanner = outputPipeline.getScanner();
    const { folderId } = req.query;
    const result = await scanner.scanFolder(folderId as string, [], undefined);
    res.json({ success: true, ...result });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Scan failed');
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- Output Channels CRUD ---

// Facebook Pages
app.get('/api/channels/facebook-pages', async (_req: Request, res: Response) => {
  try {
    const pages = await getDatabase().collection('facebook_pages').find({}).toArray();
    res.json(pages.map(redactChannelSecrets));
  } catch (err: any) {
    logger.error({ err: err.message }, 'List FB pages failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/channels/facebook-pages', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { _id, name, accessToken, tokenExpiresAt, isActive = true } = req.body;
    if (!_id || !name || !accessToken) {
      return res.status(400).json({ error: '_id, name, accessToken required' });
    }
    const doc = {
      _id,
      name,
      accessToken,
      tokenExpiresAt: tokenExpiresAt ? new Date(tokenExpiresAt) : null,
      isActive,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.collection('facebook_pages').insertOne(doc);
    res.json(doc);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Create FB page failed');
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/channels/facebook-pages/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const updates = { ...req.body, updatedAt: new Date() };
    delete updates._id;
    const result = await db.collection('facebook_pages').findOneAndUpdate(
      { _id: id as any },
      { $set: updates },
      { returnDocument: 'after' }
    );
    if (!result) return res.status(404).json({ error: 'Page not found' });
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update FB page failed');
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/channels/facebook-pages/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const result = await db.collection('facebook_pages').deleteOne({ _id: id as any });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Page not found' });
    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete FB page failed');
    res.status(500).json({ error: err.message });
  }
});

// YouTube Channels
app.get('/api/channels/youtube-channels', async (_req: Request, res: Response) => {
  try {
    const channels = await getDatabase().collection('youtube_channels').find({}).toArray();
    res.json(channels.map(redactChannelSecrets));
  } catch (err: any) {
    logger.error({ err: err.message }, 'List YT channels failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/channels/youtube-channels', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { _id, title, customUrl, refreshToken, clientId, clientSecret, targetPageId, autoUpload = true, isActive = true } = req.body;
    if (!_id || !title || !refreshToken) {
      return res.status(400).json({ error: '_id, title, refreshToken required' });
    }
    const doc = {
      _id,
      title,
      customUrl: customUrl || '',
      refreshToken,
      clientId: clientId || '',
      clientSecret: clientSecret || '',
      targetPageId: targetPageId || '',
      autoUpload,
      isActive,
      videoCount: '0',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.collection('youtube_channels').insertOne(doc);
    res.json(doc);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Create YT channel failed');
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/channels/youtube-channels/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const updates = { ...req.body, updatedAt: new Date() };
    delete updates._id;
    const result = await db.collection('youtube_channels').findOneAndUpdate(
      { _id: id as any },
      { $set: updates },
      { returnDocument: 'after' }
    );
    if (!result) return res.status(404).json({ error: 'Channel not found' });
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update YT channel failed');
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/channels/youtube-channels/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const result = await db.collection('youtube_channels').deleteOne({ _id: id as any });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Channel not found' });
    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete YT channel failed');
    res.status(500).json({ error: err.message });
  }
});

// Telegram Channels
app.get('/api/channels/telegram-channels', async (_req: Request, res: Response) => {
  try {
    const channels = await getDatabase().collection('telegram_channels').find({}).toArray();
    res.json(channels.map(redactChannelSecrets));
  } catch (err: any) {
    logger.error({ err: err.message }, 'List TG channels failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/channels/telegram-channels', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { _id, title, username, botToken, isActive = true } = req.body;
    if (!_id || !title) {
      return res.status(400).json({ error: '_id, title required' });
    }
    const doc = {
      _id,
      title,
      username: username || '',
      botToken: botToken || '',
      isActive,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.collection('telegram_channels').insertOne(doc);
    res.json(doc);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Create TG channel failed');
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/channels/telegram-channels/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const updates = { ...req.body, updatedAt: new Date() };
    delete updates._id;
    const result = await db.collection('telegram_channels').findOneAndUpdate(
      { _id: id as any },
      { $set: updates },
      { returnDocument: 'after' }
    );
    if (!result) return res.status(404).json({ error: 'Channel not found' });
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update TG channel failed');
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/channels/telegram-channels/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const result = await db.collection('telegram_channels').deleteOne({ _id: id as any });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Channel not found' });
    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete TG channel failed');
    res.status(500).json({ error: err.message });
  }
});

// Facebook Groups
app.get('/api/channels/facebook-groups', async (_req: Request, res: Response) => {
  try {
    const groups = await getDatabase().collection('facebook_groups').find({}).toArray();
    res.json(groups.map(redactChannelSecrets));
  } catch (err: any) {
    logger.error({ err: err.message }, 'List FB groups failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/channels/facebook-groups', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { _id, name, categories = [], autoShare = false, isActive = true, pageId, accessToken, delaySeconds = 30 } = req.body;
    if (!_id || !name) {
      return res.status(400).json({ error: '_id, name required' });
    }
    const doc = {
      _id,
      name,
      categories,
      autoShare,
      isActive,
      pageId: pageId || '',
      accessToken: accessToken || null,
      delaySeconds,
      totalShares: 0,
      lastSharedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.collection('facebook_groups').insertOne(doc);
    res.json(doc);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Create FB group failed');
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/channels/facebook-groups/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const updates = { ...req.body, updatedAt: new Date() };
    delete updates._id;
    const result = await db.collection('facebook_groups').findOneAndUpdate(
      { _id: id as any },
      { $set: updates },
      { returnDocument: 'after' }
    );
    if (!result) return res.status(404).json({ error: 'Group not found' });
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update FB group failed');
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/channels/facebook-groups/:id', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { id } = req.params;
    const result = await db.collection('facebook_groups').deleteOne({ _id: id as any });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Group not found' });
    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete FB group failed');
    res.status(500).json({ error: err.message });
  }
});

// --- Logs ---
app.get('/api/logs', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const type = queryText(req.query.type, 'type') || 'reels';
    const limit = queryInteger(req.query.limit, 'limit', 50, 200);
    const skip = queryInteger(req.query.skip, 'skip', 0, 1_000_000, 0);
    if (!['reels', 'youtube', 'tiktok', 'telegram', 'group_shares'].includes(type)) {
      throw new FilterValidationError('Unsupported log type');
    }
    const filter = dashboardFilter(req.query, 'logs');

    let collectionName = 'reel_logs';
    if (type === 'youtube') collectionName = 'youtube_upload_logs';
    else if (type === 'tiktok') collectionName = 'tiktok_upload_logs';
    else if (type === 'telegram') collectionName = 'telegram_upload_logs';
    else if (type === 'group_shares') collectionName = 'group_share_logs';

    const logs = await db
      .collection(collectionName)
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();
    const total = await db.collection(collectionName).countDocuments(filter);
    res.json({ logs, total });
  } catch (err: any) {
    logger.error({ err: err.message }, 'List logs failed');
    res.status(err instanceof FilterValidationError ? 400 : 500).json({ error: err.message });
  }
});

// --- Brand Heuristics (verbatim from output app.ts) ---
function guessBrand(channelName?: string, videoTitle?: string): string {
  if (!channelName && !videoTitle) return '';
  const hay = `${channelName || ''} ${videoTitle || ''}`.toLowerCase();

  // Bangladeshi news brands (prioritized)
  if (/bangla\s*tribune|banglatribune/.test(hay)) return 'Bangla Tribune';
  if (/prothom\s*alo|prothomalo/.test(hay)) return 'Prothom Alo';
  if (/bdnews24/.test(hay)) return 'bdnews24.com';
  if (/jugantor/.test(hay)) return 'Jugantor';
  if (/kalerkontho|kaler\s*kantho/.test(hay)) return 'Kaler Kantho';
  if (/ittefaq/.test(hay)) return 'The Daily Ittefaq';
  if (/janakantha/.test(hay)) return 'Janakantha';
  if (/samakal/.test(hay)) return 'Samakal';
  if (/manabzamin/.test(hay)) return 'Manab Zamin';
  if (/daily\s*star|thedailystar/.test(hay)) return 'The Daily Star';
  if (/new\s*age|newagebd/.test(hay)) return 'New Age';
  if (/financial\s*express|thefinancialexpress/.test(hay)) return 'The Financial Express';
  if (/bangla\s*outlook/.test(hay)) return 'Bangla Outlook';
  if (/desh\s*rupantor/.test(hay)) return 'Desh Rupantor';
  if (/bangla\s*mail/.test(hay)) return 'Bangla Mail';
  if (/dainik\s*amader\s*shomoy/.test(hay)) return 'Dainik Amader Shomoy';
  if (/dainik\s*bangla/.test(hay)) return 'Dainik Bangla';
  if (/dainik\s*azadi/.test(hay)) return 'Dainik Azadi';
  if (/dainik\s*purba\s*konya/.test(hay)) return 'Dainik Purba Konya';
  if (/dainik\s*shokaler\s*khobor/.test(hay)) return 'Dainik Shokaler Khobor';
  if (/dainik\s*somoyer\s*alo/.test(hay)) return 'Dainik Somoyer Alo';
  if (/dainik\s*deshbarta/.test(hay)) return 'Dainik Deshbarta';
  if (/dainik\s*bartaman/.test(hay)) return 'Dainik Bartaman';
  if (/dainik\s*dinlipi/.test(hay)) return 'Dainik Dinlipi';
  if (/dainik\s*probaha/.test(hay)) return 'Dainik Probaha';
  if (/dainik\s*shampratik/.test(hay)) return 'Dainik Shampratik';
  if (/dainik\s*ujjwal/.test(hay)) return 'Dainik Ujjwal';
  if (/dainik\s*unnyan/.test(hay)) return 'Dainik Unnyan';
  if (/dainik\s*shangbad/.test(hay)) return 'Dainik Shangbad';
  if (/dainik\s*shomoyer\s*alo/.test(hay)) return 'Dainik Shomoyer Alo';
  if (/bhorer\s*kagoj/.test(hay)) return 'Bhorer Kagoj';
  if (/ajker\s*patrika/.test(hay)) return 'Ajker Patrika';
  if (/dainik\s*azad/.test(hay)) return 'Dainik Azad';
  if (/bangla\s*news\s*24/.test(hay)) return 'BanglaNews24';
  if (/bangla\s*mail\s*24/.test(hay)) return 'BanglaMail24';
  if (/news\s*bangla/.test(hay)) return 'NewsBangla';
  if (/bd\s*news\s*24/.test(hay)) return 'BDNews24';
  if (/bangla\s*tribune\s*online/.test(hay)) return 'Bangla Tribune Online';
  if (/prothom\s*alo\s*online/.test(hay)) return 'Prothom Alo Online';

  // Indian / international brands
  if (/india\s*today/.test(hay)) return 'India Today';
  if (/times\s*of\s*india/.test(hay)) return 'Times of India';
  if (/the\s*hindu/.test(hay)) return 'The Hindu';
  if (/hindustan\s*times/.test(hay)) return 'Hindustan Times';
  if (/ndtv/.test(hay)) return 'NDTV';
  if (/reuters/.test(hay)) return 'Reuters';
  if (/associated\s*press|ap\s*news/.test(hay)) return 'Associated Press';
  if (/bbc/.test(hay)) return 'BBC';
  if (/cnn/.test(hay)) return 'CNN';
  if (/al\s*jazeera/.test(hay)) return 'Al Jazeera';
  if (/dw\s*news/.test(hay)) return 'DW News';

  // Bengali TV / Digital
  if (/channel\s*i|channeli/.test(hay)) return 'Channel i';
  if (/somoy\s*tv|somoytv/.test(hay)) return 'Somoy TV';
  if (/jamuna\s*tv|jamunatv/.test(hay)) return 'Jamuna TV';
  if (/ekattor\s*tv|ekattortv/.test(hay)) return 'Ekattor TV';
  if (/independent\s*tv|independenttv/.test(hay)) return 'Independent TV';
  if (/news\s*24|news24bd/.test(hay)) return 'News24';
  if (/dhruba\s*tv|dhrubatv/.test(hay)) return 'Dhruba TV';
  if (/banglavision/.test(hay)) return 'Banglavision';
  if (/ntv\s*bd|ntvbd/.test(hay)) return 'NTV';
  if (/boishakhi\s*tv|boishakhitv/.test(hay)) return 'Boishakhi TV';
  if (/gazi\s*tv|gazitv/.test(hay)) return 'Gazi TV';
  if (/ruposhi\s*bangla|ruposhibangla/.test(hay)) return 'Ruposhi Bangla';
  if (/atn\s*bangla|atnbangla/.test(hay)) return 'ATN Bangla';
  if (/bangla\s*tv|banglatv/.test(hay)) return 'Bangla TV';
  if (/ekushey\s*tv|ekusheytv/.test(hay)) return 'Ekushey TV';
  if (/masranga\s*tv|masrangatv/.test(hay)) return 'Masranga TV';
  if (/deepto\s*tv|deeptotv/.test(hay)) return 'Deepto TV';
  if (/my\s*tv|mytvbd/.test(hay)) return 'My TV';
  if (/sangbad\s*tv|sangbadtv/.test(hay)) return 'Sangbad TV';

  return '';
}

// --- Status (Output) ---
app.get('/api/status', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { folderId, pageId } = req.query;
    const filter: Record<string, any> = {};
    if (folderId) filter.folderId = folderId;
    if (pageId) filter.pageId = pageId;

    const configs = await db.collection('gdrive_reel_configs').find(filter).toArray();
    const logs = await db
      .collection('reel_logs')
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();

    const postedMap = new Map<string, { videoId: string; fileName: string; postedAt: Date }[]>();
    for (const config of configs) {
      const ids = config.postedVideoIds || [];
      const names = config.postedVideoNames || [];
      const entries = ids.map((id: string, i: number) => ({
        videoId: id,
        fileName: names[i] || '',
        postedAt: config.lastPostedAt || new Date(),
      }));
      postedMap.set(config.folderId, entries);
    }

    const fbPages = await db.collection('facebook_pages').find({ isActive: true }).toArray();
    const ytChannels = await db.collection('youtube_channels').find({ isActive: true }).toArray();
    const tgChannels = await db.collection('telegram_channels').find({ isActive: true }).toArray();

    res.json({
      configs: configs.map((c) => ({
        _id: c._id,
        name: c.name,
        folderId: c.folderId,
        pageId: c.pageId,
        pageName: c.pageName,
        youtubeChannelId: c.youtubeChannelId,
        autoPostYouTube: c.autoPostYouTube,
        autoPostTikTok: c.autoPostTikTok,
        autoPostTelegram: c.autoPostTelegram,
        telegramChannelId: c.telegramChannelId,
        postStory: c.postStory,
        shareToGroups: c.shareToGroups,
        isActive: c.isActive,
        lastPostedAt: c.lastPostedAt,
        postedCount: c.postedVideoIds?.length || 0,
        category: c.category,
      })),
      recentLogs: logs.map((l) => ({
        _id: l._id,
        articleTitle: l.articleTitle,
        pageId: l.pageId,
        pageName: l.pageName,
        fbVideoId: l.fbVideoId,
        fbPostId: l.fbPostId,
        status: l.status,
        errorMessage: l.errorMessage,
        createdAt: l.createdAt,
      })),
      channels: {
        facebook: fbPages.map((p) => ({ _id: p._id, name: p.name, isActive: p.isActive })),
        youtube: ytChannels.map((c) => ({ _id: c._id, title: c.title, isActive: c.isActive })),
        telegram: tgChannels.map((c) => ({ _id: c._id, title: c.title, isActive: c.isActive })),
      },
      postedMap: Object.fromEntries(postedMap),
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Status failed');
    res.status(500).json({ error: err.message });
  }
});

// --- KPI ---
app.get('/api/kpi', async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const scope = parseTimeScope(req.query, 30);
    const dates = timePredicate(scope);
    const filter: Record<string, any> = dates ? { createdAt: dates } : {};
    const folderId = queryText(req.query.folderId, 'folderId');
    const pageId = queryText(req.query.pageId, 'pageId');
    if (folderId && folderId !== 'all') filter.folderId = folderId;
    if (pageId && pageId !== 'all') filter.pageId = pageId;

    // Aggregate counts in MongoDB rather than loading every historical row for all-time scopes.
    const countStatuses = async (collection: string): Promise<Record<string, number>> => {
      const rows = await db.collection(collection).aggregate<{ _id: string; count: number }>([
        { $match: filter }, { $group: { _id: '$status', count: { $sum: 1 } } },
      ]).toArray();
      return Object.fromEntries(rows.map(row => [row._id || 'unknown', row.count]));
    };
    const [facebook, youtube, tiktok, telegram, groupShares] = await Promise.all([
      'reel_logs', 'youtube_upload_logs', 'tiktok_upload_logs', 'telegram_upload_logs', 'group_share_logs',
    ].map(countStatuses));
    const totalCount = (counts: Record<string, number>) => Object.values(counts).reduce((sum, n) => sum + n, 0);

    res.json({
      periodDays: scope.allTime || scope.since ? null : scope.days,
      since: dates?.$gte?.toISOString() || null,
      until: dates?.$lt?.toISOString() || null,
      facebook, youtube, tiktok, telegram, groupShares,
      totals: {
        facebook: totalCount(facebook), youtube: totalCount(youtube), tiktok: totalCount(tiktok),
        telegram: totalCount(telegram), groupShares: totalCount(groupShares),
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'KPI failed');
    res.status(err instanceof FilterValidationError ? 400 : 500).json({ error: err.message });
  }
});

// --- Reel Performance Metrics (Facebook insights + funnel gates) ---
function metricsScope(query: Record<string, unknown>, defaultDays = 30) {
  const scope = parseTimeScope(query, defaultDays);
  const pageId = queryText(query.pageId, 'pageId');
  const folderId = queryText(query.folderId, 'folderId');
  return { ...scope, pageId: pageId && pageId !== 'all' ? pageId : undefined,
    folderId: folderId && folderId !== 'all' ? folderId : undefined };
}
app.get('/api/metrics/summary', async (req: Request, res: Response) => {
  try {
    const summary = await reelMetricsService.getSummary(metricsScope(req.query));
    res.json(summary);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Metrics summary failed');
    res.status(err instanceof FilterValidationError ? 400 : 500).json({ error: err.message });
  }
});

app.get('/api/metrics/reels', async (req: Request, res: Response) => {
  try {
    const limit = queryInteger(req.query.limit, 'limit', 50, 200);
    const reels = await reelMetricsService.listReels({ ...metricsScope(req.query), limit });
    res.json({ reels, seedThreshold: reelMetricsService.seedThreshold() });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Metrics reels failed');
    res.status(err instanceof FilterValidationError ? 400 : 500).json({ error: err.message });
  }
});

app.post('/api/metrics/refresh', async (req: Request, res: Response) => {
  try {
    const q = { ...(req.query as any), ...(req.body && typeof req.body === 'object' ? req.body : {}) };
    const result = await reelMetricsService.refreshRecent({
      ...metricsScope(q, 14),
      limit: queryInteger(q.limit, 'limit', 25, 100),
    });
    res.json({ success: true, ...result });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Metrics refresh failed');
    res.status(err instanceof FilterValidationError ? 400 : 500).json({ success: false, error: err.message });
  }
});

// --- Asset CRUD (Output) ---
app.get('/api/assets', async (req: Request, res: Response) => {
  try {
    const { type, pageId, channelId, isActive } = req.query;
    const db = getDatabase();
    let collectionName = '';
    switch (type) {
      case 'facebook-pages':
        collectionName = 'facebook_pages';
        break;
      case 'youtube-channels':
        collectionName = 'youtube_channels';
        break;
      case 'telegram-channels':
        collectionName = 'telegram_channels';
        break;
      case 'facebook-groups':
        collectionName = 'facebook_groups';
        break;
      default:
        return res.status(400).json({ error: 'Invalid type' });
    }
    const filter: Record<string, any> = {};
    if (pageId) filter.pageId = pageId;
    if (channelId) filter.channelId = channelId;
    if (isActive !== undefined) filter.isActive = isActive === 'true';
    const assets = await db.collection(collectionName).find(filter).toArray();
    res.json(assets);
  } catch (err: any) {
    logger.error({ err: err.message }, 'List assets failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/assets', async (req: Request, res: Response) => {
  try {
    const { type, ...data } = req.body;
    const db = getDatabase();
    let collectionName = '';
    switch (type) {
      case 'facebook-pages':
        collectionName = 'facebook_pages';
        break;
      case 'youtube-channels':
        collectionName = 'youtube_channels';
        break;
      case 'telegram-channels':
        collectionName = 'telegram_channels';
        break;
      case 'facebook-groups':
        collectionName = 'facebook_groups';
        break;
      default:
        return res.status(400).json({ error: 'Invalid type' });
    }
    const doc = { ...data, createdAt: new Date(), updatedAt: new Date() };
    await db.collection(collectionName).insertOne(doc);
    res.json(doc);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Create asset failed');
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/assets/:id', async (req: Request, res: Response) => {
  try {
    const { type } = req.query;
    const { id } = req.params;
    const db = getDatabase();
    let collectionName = '';
    switch (type) {
      case 'facebook-pages':
        collectionName = 'facebook_pages';
        break;
      case 'youtube-channels':
        collectionName = 'youtube_channels';
        break;
      case 'telegram-channels':
        collectionName = 'telegram_channels';
        break;
      case 'facebook-groups':
        collectionName = 'facebook_groups';
        break;
      default:
        return res.status(400).json({ error: 'Invalid type' });
    }
    const updates = { ...req.body, updatedAt: new Date() };
    delete updates._id;
    const result = await db.collection(collectionName).findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set: updates },
      { returnDocument: 'after' }
    );
    if (!result) return res.status(404).json({ error: 'Asset not found' });
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Update asset failed');
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/assets/:id', async (req: Request, res: Response) => {
  try {
    const { type } = req.query;
    const { id } = req.params;
    const db = getDatabase();
    let collectionName = '';
    switch (type) {
      case 'facebook-pages':
        collectionName = 'facebook_pages';
        break;
      case 'youtube-channels':
        collectionName = 'youtube_channels';
        break;
      case 'telegram-channels':
        collectionName = 'telegram_channels';
        break;
      case 'facebook-groups':
        collectionName = 'facebook_groups';
        break;
      default:
        return res.status(400).json({ error: 'Invalid type' });
    }
    const result = await db.collection(collectionName).deleteOne({ _id: new ObjectId(id) });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Asset not found' });
    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Delete asset failed');
    res.status(500).json({ error: err.message });
  }
});

// --- Static HTML Pages ---
// Routes are kept in sync with what actually exists in public/: serving a file
// that isn't there throws ENOENT and returns a 500, so only real pages are
// registered here.
const STATIC_PAGES: Array<[string, string]> = [
  ['/dashboard', 'dashboard.html'],
  ['/privacy', 'privacy.html'],
  ['/terms', 'terms.html'],
];

for (const [route, file] of STATIC_PAGES) {
  app.get(route, (_req: Request, res: Response) => {
    res.sendFile(file, { root: 'public' });
  });
  app.get(`${route}/*`, (_req: Request, res: Response) => {
    res.sendFile(file, { root: 'public' });
  });
}

// --- Fallback: JSON 404 for API, HTML for others ---
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});

app.use((_req: Request, res: Response) => {
  res.sendFile('dashboard.html', { root: 'public' });
});

export function createServer(inputPipeline: InputPipelineService, outputPipeline: OutputPipelineService): Express {
  (app as any).inputPipeline = inputPipeline;
  (app as any).outputPipeline = outputPipeline;
  return app;
}