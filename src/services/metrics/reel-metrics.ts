import { getDatabase } from '../../db/index.js';
import type { FacebookPage, NewsArticle, ReelLog, ReelMetric } from '../../db/schema.js';
import { config } from '../../config/env.js';
import {
  deriveReelMetrics,
  flattenInsights,
  resolveSeedThreshold,
  summarizeReelMetrics,
  toNumber,
  type ReelMetricsSummary,
} from './reel-metrics-core.js';

/**
 * Pulls Facebook Reels insights for recently published reels and stores one
 * `reel_metrics` row per fbVideoId, tagged with the hook variant that was
 * rendered and the funnel gate the reel fails at. The dashboard reads these to
 * answer "which gate is killing my reels" and "which spoken hook wins".
 */

const GRAPH_API_BASE = 'https://graph.facebook.com/v21.0';

/**
 * Metrics requested from `/{video-id}/video_insights`. Not every metric is
 * valid for every object/API version, so a failed batch falls back to
 * querying each metric individually and keeping whatever succeeds.
 */
export const REEL_INSIGHT_METRICS = [
  'blue_reels_play_count',
  'post_video_views',
  'post_video_views_organic',
  'post_video_avg_time_watched',
  'post_video_view_time',
  'post_video_view_time_organic',
  'post_video_complete_views_30s_autoplayed',
  'post_video_complete_views_30s_click_to_play',
  'post_video_complete_views_30s_organic',
  'post_impressions_unique',
];

interface GraphResult {
  ok: boolean;
  status: number;
  data: any;
  error?: string;
}

async function graphGet(
  path: string,
  params: Record<string, string>,
  accessToken: string,
  timeoutMs = 10000
): Promise<GraphResult> {
  const url = new URL(`${GRAPH_API_BASE}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.searchParams.set('access_token', accessToken);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || data?.error) {
      return {
        ok: false,
        status: res.status,
        data,
        error: data?.error?.message || `HTTP ${res.status}`,
      };
    }
    return { ok: true, status: res.status, data };
  } catch (err: any) {
    return { ok: false, status: 0, data: null, error: err?.message || String(err) };
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface VideoInsightsResult {
  ok: boolean;
  error?: string;
  insights: Record<string, any>;
  metricErrors: string[];
  lengthSec: number | null;
  createdTime: string | null;
  likes: number;
  comments: number;
  shares: number;
}

/**
 * Reads a Reel's video object (length + engagement) and its video_insights
 * edge. Never throws: failures are reported through `ok`/`error` so one dead
 * reel cannot abort a refresh batch.
 */
export async function fetchVideoInsights(
  videoId: string,
  accessToken: string
): Promise<VideoInsightsResult> {
  const result: VideoInsightsResult = {
    ok: false,
    insights: {},
    metricErrors: [],
    lengthSec: null,
    createdTime: null,
    likes: 0,
    comments: 0,
    shares: 0,
  };

  // 1. Video object. Try richest field set first, degrade gracefully — an
  // unsupported field (e.g. `shares` on some Reel objects) fails the request.
  const fieldSets = [
    'id,created_time,description,length,likes.summary(true),comments.summary(true),shares',
    'id,created_time,description,length,likes.summary(true),comments.summary(true)',
    'id,created_time,length',
  ];
  let base: GraphResult | null = null;
  for (const fields of fieldSets) {
    base = await graphGet(`/${videoId}`, { fields }, accessToken);
    if (base.ok) break;
  }

  let hasEngagementFields = false;
  if (base?.ok && base.data) {
    result.createdTime = base.data.created_time || null;
    result.lengthSec = toNumber(base.data.length);
    result.likes = toNumber(base.data?.likes?.summary?.total_count) ?? 0;
    result.comments = toNumber(base.data?.comments?.summary?.total_count) ?? 0;
    result.shares = toNumber(base.data?.shares?.count) ?? toNumber(base.data?.shares) ?? 0;
    hasEngagementFields = Boolean(base.data.likes || base.data.comments || base.data.shares);
  } else if (base?.error) {
    result.error = base.error;
  }

  // Engagement edge fallback when the combined field request was rejected.
  if (!hasEngagementFields) {
    const [likesRes, commentsRes, sharesRes] = await Promise.all([
      graphGet(`/${videoId}/likes`, { summary: 'true', limit: '0' }, accessToken),
      graphGet(`/${videoId}/comments`, { summary: 'true', limit: '0' }, accessToken),
      graphGet(`/${videoId}`, { fields: 'shares' }, accessToken),
    ]);
    if (likesRes.ok) result.likes = toNumber(likesRes.data?.summary?.total_count) ?? 0;
    if (commentsRes.ok) result.comments = toNumber(commentsRes.data?.summary?.total_count) ?? 0;
    if (sharesRes.ok) {
      result.shares = toNumber(sharesRes.data?.shares?.count) ?? toNumber(sharesRes.data?.shares) ?? 0;
    }
  }

  // 2. Insights: batch first, per-metric fallback when the batch is rejected.
  const batch = await graphGet(
    `/${videoId}/video_insights`,
    { metric: REEL_INSIGHT_METRICS.join(','), period: 'lifetime' },
    accessToken
  );
  if (batch.ok) {
    result.insights = flattenInsights(batch.data);
  } else {
    const perMetric = await mapWithConcurrency(REEL_INSIGHT_METRICS, 4, async (metric) => {
      const r = await graphGet(
        `/${videoId}/video_insights`,
        { metric, period: 'lifetime' },
        accessToken
      );
      return { metric, r };
    });
    for (const { metric, r } of perMetric) {
      if (r.ok) {
        Object.assign(result.insights, flattenInsights(r.data));
      } else if (r.error) {
        result.metricErrors.push(`${metric}: ${r.error}`);
      }
    }
  }

  result.ok = Object.keys(result.insights).length > 0;
  if (!result.ok) {
    result.error = batch.error || result.metricErrors[0] || result.error || 'No insight metrics returned';
  } else {
    result.error = undefined;
  }
  return result;
}

export interface RefreshReelMetricsOptions {
  days?: number;
  limit?: number;
  pageId?: string;
}

export interface RefreshReelMetricsResult {
  checked: number;
  updated: number;
  failed: number;
  errors: Array<{ fbVideoId: string; error: string }>;
  seedThreshold: number;
  durationMs: number;
}

export interface ListReelMetricsOptions {
  days?: number;
  limit?: number;
  pageId?: string;
}

export class ReelMetricsService {
  public seedThreshold(): number {
    return resolveSeedThreshold(process.env.REEL_SEED_VIEW_THRESHOLD);
  }

  private sinceDate(days: number): Date {
    const safeDays = Math.max(1, Math.min(365, Math.floor(days)));
    return new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);
  }

  /**
   * Fetches insights for the most recent published reels and upserts them into
   * `reel_metrics` (keyed by fbVideoId, so re-running refreshes the snapshot).
   */
  public async refreshRecent(
    options: RefreshReelMetricsOptions = {}
  ): Promise<RefreshReelMetricsResult> {
    const started = Date.now();
    const threshold = this.seedThreshold();
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 25)));
    const since = this.sinceDate(options.days ?? 14);
    const db = getDatabase();

    const logFilter: Record<string, any> = {
      status: 'success',
      fbVideoId: { $nin: ['', null] },
      createdAt: { $gte: since },
    };
    if (options.pageId) logFilter.pageId = options.pageId;

    const logs = await db
      .collection<ReelLog>('reel_logs')
      .find(logFilter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();

    const result: RefreshReelMetricsResult = {
      checked: logs.length,
      updated: 0,
      failed: 0,
      errors: [],
      seedThreshold: threshold,
      durationMs: 0,
    };
    if (logs.length === 0) {
      result.durationMs = Date.now() - started;
      return result;
    }

    const articleIds = logs.map((l) => l.articleId).filter((id): id is string => Boolean(id));
    const videoIds = logs.map((l) => l.fbVideoId).filter(Boolean);

    const [pages, articles] = await Promise.all([
      db
        .collection<FacebookPage>('facebook_pages')
        .find({})
        .toArray()
        .catch(() => [] as FacebookPage[]),
      db
        .collection<NewsArticle>('news_articles')
        .find({
          $or: [{ _id: { $in: articleIds } }, { fbVideoId: { $in: videoIds } }],
        })
        .toArray()
        .catch(() => [] as NewsArticle[]),
    ]);

    const tokenByPage = new Map<string, string>();
    for (const page of pages) {
      if (page?._id && page?.accessToken) tokenByPage.set(page._id, page.accessToken);
    }
    const articleById = new Map<string, NewsArticle>();
    const articleByVideoId = new Map<string, NewsArticle>();
    for (const article of articles) {
      if (article._id) articleById.set(article._id, article);
      if (article.fbVideoId) articleByVideoId.set(article.fbVideoId, article);
    }

    const metricsCol = db.collection<ReelMetric>('reel_metrics');

    await mapWithConcurrency(logs, 3, async (log) => {
      const accessToken =
        tokenByPage.get(log.pageId) || config.FACEBOOK_PAGE_ACCESS_TOKEN || '';
      if (!accessToken) {
        result.failed++;
        result.errors.push({
          fbVideoId: log.fbVideoId,
          error: 'No Facebook Page access token for this reel',
        });
        return;
      }

      const article =
        (log.articleId && articleById.get(log.articleId)) ||
        articleByVideoId.get(log.fbVideoId) ||
        null;

      const ins = await fetchVideoInsights(log.fbVideoId, accessToken);
      const durationSec = article?.reelDurationSec ?? log.reelDurationSec ?? ins.lengthSec ?? null;
      const derived = deriveReelMetrics({
        insights: ins.insights,
        durationSec,
        likes: ins.likes,
        comments: ins.comments,
        shares: ins.shares,
        seedThreshold: threshold,
      });

      const doc: ReelMetric = {
        _id: log.fbVideoId,
        fbVideoId: log.fbVideoId,
        fbPostId: log.fbPostId || null,
        pageId: log.pageId,
        pageName: log.pageName,
        articleId: log.articleId || article?._id || null,
        articleTitle: log.articleTitle || article?.title || '',
        hook: article?.reelHook ?? log.reelHook ?? null,
        hookVariant: article?.hookVariant ?? log.hookVariant ?? null,
        durationSec,
        views: derived.views,
        reach: derived.reach,
        avgWatchSec: derived.avgWatchSec,
        watchRatio: derived.watchRatio,
        completionRate: derived.completionRate,
        likes: derived.likes,
        comments: derived.comments,
        shares: derived.shares,
        engagement: derived.engagement,
        engagementRate: derived.engagementRate,
        leftSeedPool: derived.leftSeedPool,
        gate: derived.gate,
        gateLabel: derived.gateLabel,
        gateAdvice: derived.gateAdvice,
        rawMetrics: ins.insights,
        publishedAt: log.createdAt || null,
        fetchedAt: new Date(),
        error: ins.ok ? null : ins.error || 'No insight metrics returned',
      };

      try {
        await metricsCol.replaceOne({ _id: doc._id }, doc, { upsert: true });
        result.updated++;
        if (!ins.ok) {
          result.failed++;
          result.errors.push({ fbVideoId: log.fbVideoId, error: doc.error || 'No insight metrics returned' });
        }
      } catch (err: any) {
        result.failed++;
        result.errors.push({ fbVideoId: log.fbVideoId, error: err?.message || String(err) });
      }
    });

    result.durationMs = Date.now() - started;
    return result;
  }

  /** Aggregated funnel + A/B summary over the stored metric snapshots. */
  public async getSummary(options: { days?: number } = {}): Promise<ReelMetricsSummary> {
    const since = this.sinceDate(options.days ?? 30);
    const db = getDatabase();
    const metrics = await db
      .collection<ReelMetric>('reel_metrics')
      .find({
        $or: [{ publishedAt: { $gte: since } }, { publishedAt: null, fetchedAt: { $gte: since } }],
      })
      .toArray();
    return summarizeReelMetrics(metrics, this.seedThreshold());
  }

  /** Per-reel metric rows for the dashboard table, newest first. */
  public async listReels(options: ListReelMetricsOptions = {}): Promise<ReelMetric[]> {
    const since = this.sinceDate(options.days ?? 30);
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const filter: Record<string, any> = {
      $or: [{ publishedAt: { $gte: since } }, { publishedAt: null, fetchedAt: { $gte: since } }],
    };
    if (options.pageId) filter.pageId = options.pageId;
    const db = getDatabase();
    return db
      .collection<ReelMetric>('reel_metrics')
      .find(filter, { projection: { rawMetrics: 0 } })
      .sort({ publishedAt: -1, fetchedAt: -1 })
      .limit(limit)
      .toArray();
  }
}
