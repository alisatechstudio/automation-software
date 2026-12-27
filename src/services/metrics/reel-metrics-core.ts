import type { ReelGate, ReelMetric } from '../../db/schema.js';

/**
 * Pure helpers for the reel performance funnel.
 *
 * Why these gates exist: a reel under ~300 views never left Facebook's seed
 * pool. The algorithm tests every new reel on a small sample first, and only
 * expands distribution if the reel clears three gates in order:
 *   1. hook      — viewers stay past the first ~3 seconds
 *   2. retention — viewers watch most of the reel (or complete it)
 *   3. share     — viewers react, comment or share, which is what triggers
 *                  the next distribution push
 * Whichever gate a reel fails is the only thing worth fixing on the next one.
 */

export const DEFAULT_SEED_VIEW_THRESHOLD = 300;

export function resolveSeedThreshold(raw?: string | number | null): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SEED_VIEW_THRESHOLD;
}

export const REEL_GATE_INFO: Record<ReelGate, { label: string; advice: string }> = {
  hook: {
    label: 'Hook (first 3s)',
    advice: 'Viewers swipe before 3s — the spoken hook must land first and the visual must change inside the first second.',
  },
  retention: {
    label: 'Retention (finish)',
    advice: 'Hooked, but they leave before the end — cut to one idea, 8-12s, with a loopable last line.',
  },
  share: {
    label: 'Share / comment',
    advice: 'Watched but nobody reacts — give the reel a take, a question or a binary choice worth commenting on.',
  },
  winner: {
    label: 'Passing all gates',
    advice: 'Holds attention and earns engagement — make more reels with this hook style and format.',
  },
  no_data: {
    label: 'No insights yet',
    advice: 'Meta returned no views for this reel yet — refresh again after it has been live for 24h.',
  },
  unknown: {
    label: 'Watch time unavailable',
    advice: 'Engagement is healthy but Meta returned no watch-time metric for this reel.',
  },
};

export function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/**
 * Converts Meta's `video_insights` payload into a flat `{ metric: value }` map.
 * Shape: `{ data: [{ name, period, values: [{ value }] }] }`.
 */
export function flattenInsights(payload: any): Record<string, any> {
  const out: Record<string, any> = {};
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  for (const row of rows) {
    const name = String(row?.name || '');
    if (!name) continue;
    const values = Array.isArray(row?.values) ? row.values : [];
    if (values.length === 0) continue;
    const last = values[values.length - 1];
    if (last && typeof last === 'object' && 'value' in last) {
      out[name] = last.value;
    }
  }
  return out;
}

/**
 * Meta reports watch-time metrics in milliseconds, but a few endpoints/versions
 * have returned seconds. Disambiguate using the reel length when known:
 * average watch time can never exceed the reel's duration, so anything larger
 * must be milliseconds.
 */
export function metricSeconds(raw: number, durationSec?: number | null): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  if (durationSec && durationSec > 0) {
    return raw > durationSec ? raw / 1000 : raw;
  }
  // No duration: anything above a minute cannot be seconds for a short reel.
  return raw > 60 ? raw / 1000 : raw;
}

export interface GateSignals {
  views: number;
  avgWatchSec: number | null;
  watchRatio: number | null;
  completionRate: number | null;
  shares: number;
  comments: number;
  engagementRate: number | null;
}

export function classifyReelGate(s: GateSignals): ReelGate {
  if (!s.views || s.views <= 0) return 'no_data';

  const hasWatch = s.avgWatchSec !== null || s.watchRatio !== null || s.completionRate !== null;

  // Gate 1 — hook: gone before ~3s or before a quarter of the reel.
  if (s.avgWatchSec !== null && s.avgWatchSec < 3) return 'hook';
  if (s.watchRatio !== null && s.watchRatio < 0.25) return 'hook';

  // Gate 2 — retention: stayed for the hook, left before the payoff.
  if (s.watchRatio !== null && s.watchRatio < 0.55) return 'retention';
  if (s.completionRate !== null && s.completionRate < 0.4) return 'retention';

  // Gate 3 — amplification: watched, but no reaction worth another push.
  if (!hasWatch) {
    return s.engagementRate !== null && s.engagementRate < 0.02 ? 'share' : 'unknown';
  }
  if (s.engagementRate !== null && s.engagementRate < 0.02) return 'share';
  if (s.shares + s.comments === 0) return 'share';

  return 'winner';
}

export interface DeriveReelMetricsInput {
  insights: Record<string, any>;
  durationSec?: number | null;
  likes?: number | null;
  comments?: number | null;
  shares?: number | null;
  seedThreshold?: number;
}

export interface DerivedReelMetrics {
  views: number;
  reach: number | null;
  avgWatchSec: number | null;
  watchRatio: number | null;
  completionRate: number | null;
  likes: number;
  comments: number;
  shares: number;
  engagement: number;
  engagementRate: number | null;
  leftSeedPool: boolean;
  gate: ReelGate;
  gateLabel: string;
  gateAdvice: string;
}

export function deriveReelMetrics(input: DeriveReelMetricsInput): DerivedReelMetrics {
  const ins = input.insights || {};
  const durationSec = input.durationSec && input.durationSec > 0 ? input.durationSec : null;
  const threshold = input.seedThreshold ?? DEFAULT_SEED_VIEW_THRESHOLD;

  const pick = (...keys: string[]): number | null => {
    for (const key of keys) {
      const n = toNumber(ins[key]);
      if (n !== null) return n;
    }
    return null;
  };

  // Reels plays first, then the generic video view counters as fallbacks.
  const views = Math.max(
    0,
    pick(
      'blue_reels_play_count',
      'post_video_views',
      'post_video_views_organic',
      'post_impressions',
      'post_impressions_organic_unique'
    ) ?? 0
  );
  const reach = pick('post_impressions_unique', 'post_video_views_unique', 'post_reach');

  let avgWatchSec: number | null = null;
  const rawAvg = pick('post_video_avg_time_watched');
  if (rawAvg !== null && rawAvg > 0) {
    avgWatchSec = metricSeconds(rawAvg, durationSec);
  }
  if (avgWatchSec === null) {
    const viewTime = pick('post_video_view_time', 'post_video_view_time_organic');
    if (viewTime !== null && viewTime > 0 && views > 0) {
      avgWatchSec = metricSeconds(viewTime / views, durationSec);
    }
  }
  if (avgWatchSec !== null && durationSec) {
    avgWatchSec = Math.min(avgWatchSec, durationSec);
  }
  if (avgWatchSec !== null) avgWatchSec = round(avgWatchSec, 2);

  // Sum every "complete views" metric the API returns (autoplayed, organic, …).
  let completeViews = 0;
  for (const [key, value] of Object.entries(ins)) {
    if (!/complete/i.test(key)) continue;
    const n = toNumber(value);
    if (n !== null && n > 0) completeViews += n;
  }
  const completionRate = completeViews > 0 && views > 0 ? clamp01(completeViews / views) : null;

  const watchRatio =
    avgWatchSec !== null && durationSec ? clamp01(avgWatchSec / durationSec) : null;

  const likes = Math.max(0, input.likes ?? 0);
  const comments = Math.max(0, input.comments ?? 0);
  const shares = Math.max(0, input.shares ?? 0);
  const engagement = likes + comments + shares;
  const engagementRate = views > 0 ? engagement / views : null;

  const gate = classifyReelGate({
    views,
    avgWatchSec,
    watchRatio,
    completionRate,
    shares,
    comments,
    engagementRate,
  });

  return {
    views,
    reach,
    avgWatchSec,
    watchRatio: watchRatio !== null ? round(watchRatio, 3) : null,
    completionRate: completionRate !== null ? round(completionRate, 3) : null,
    likes,
    comments,
    shares,
    engagement,
    engagementRate: engagementRate !== null ? round(engagementRate, 4) : null,
    leftSeedPool: views >= threshold,
    gate,
    gateLabel: REEL_GATE_INFO[gate].label,
    gateAdvice: REEL_GATE_INFO[gate].advice,
  };
}

function mean(values: number[]): number | null {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) return null;
  return clean.reduce((a, b) => a + b, 0) / clean.length;
}

export function median(values: number[]): number {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 0 ? (clean[mid - 1] + clean[mid]) / 2 : clean[mid];
}

export interface VariantStat {
  variant: string;
  reels: number;
  avgViews: number;
  medianViews: number;
  avgWatchSec: number | null;
  avgWatchRatio: number | null;
  avgCompletionRate: number | null;
  avgEngagementRate: number | null;
  underSeedPct: number;
  winners: number;
}

export interface ReelMetricsSummary {
  total: number;
  withViews: number;
  totalViews: number;
  avgViews: number;
  medianViews: number;
  underSeedCount: number;
  underSeedPct: number;
  avgWatchSec: number | null;
  avgWatchRatio: number | null;
  avgCompletionRate: number | null;
  avgEngagementRate: number | null;
  gates: Record<ReelGate, number>;
  variants: VariantStat[];
  seedThreshold: number;
  latestFetchedAt: string | null;
}

type MetricLike = Pick<
  ReelMetric,
  | 'views'
  | 'avgWatchSec'
  | 'watchRatio'
  | 'completionRate'
  | 'engagementRate'
  | 'gate'
  | 'hookVariant'
  | 'fetchedAt'
>;

function summarizeVariant(variant: string, metrics: MetricLike[], threshold: number): VariantStat {
  const views = metrics.map((m) => m.views || 0);
  const avgWatchSec = mean(metrics.map((m) => m.avgWatchSec).filter((v): v is number => typeof v === 'number'));
  const avgWatchRatio = mean(metrics.map((m) => m.watchRatio).filter((v): v is number => typeof v === 'number'));
  const avgCompletionRate = mean(
    metrics.map((m) => m.completionRate).filter((v): v is number => typeof v === 'number')
  );
  const avgEngagementRate = mean(
    metrics.map((m) => m.engagementRate).filter((v): v is number => typeof v === 'number')
  );
  const underSeed = views.filter((v) => v < threshold).length;
  return {
    variant,
    reels: metrics.length,
    avgViews: round(mean(views) ?? 0, 1),
    medianViews: median(views),
    avgWatchSec: avgWatchSec !== null ? round(avgWatchSec, 2) : null,
    avgWatchRatio: avgWatchRatio !== null ? round(avgWatchRatio, 3) : null,
    avgCompletionRate: avgCompletionRate !== null ? round(avgCompletionRate, 3) : null,
    avgEngagementRate: avgEngagementRate !== null ? round(avgEngagementRate, 4) : null,
    underSeedPct: metrics.length ? round((underSeed / metrics.length) * 100, 1) : 0,
    winners: metrics.filter((m) => m.gate === 'winner').length,
  };
}

export function summarizeReelMetrics(
  metrics: MetricLike[],
  seedThreshold: number = DEFAULT_SEED_VIEW_THRESHOLD
): ReelMetricsSummary {
  const threshold = seedThreshold > 0 ? seedThreshold : DEFAULT_SEED_VIEW_THRESHOLD;
  const views = metrics.map((m) => m.views || 0);
  const underSeedCount = views.filter((v) => v < threshold).length;

  const gates: Record<ReelGate, number> = {
    hook: 0,
    retention: 0,
    share: 0,
    winner: 0,
    no_data: 0,
    unknown: 0,
  };
  for (const m of metrics) {
    const gate = (m.gate || 'unknown') as ReelGate;
    gates[gate] = (gates[gate] || 0) + 1;
  }

  const byVariant = new Map<string, MetricLike[]>();
  for (const m of metrics) {
    const variant = (m.hookVariant || 'unknown').trim() || 'unknown';
    const list = byVariant.get(variant) || [];
    list.push(m);
    byVariant.set(variant, list);
  }
  const variants = Array.from(byVariant.entries())
    .map(([variant, list]) => summarizeVariant(variant, list, threshold))
    .sort((a, b) => b.medianViews - a.medianViews || b.reels - a.reels);

  const avgWatchSec = mean(metrics.map((m) => m.avgWatchSec).filter((v): v is number => typeof v === 'number'));
  const avgWatchRatio = mean(metrics.map((m) => m.watchRatio).filter((v): v is number => typeof v === 'number'));
  const avgCompletionRate = mean(
    metrics.map((m) => m.completionRate).filter((v): v is number => typeof v === 'number')
  );
  const avgEngagementRate = mean(
    metrics.map((m) => m.engagementRate).filter((v): v is number => typeof v === 'number')
  );

  const fetchedTimes = metrics
    .map((m) => (m.fetchedAt ? new Date(m.fetchedAt).getTime() : NaN))
    .filter((t) => Number.isFinite(t));
  const latestFetchedAt = fetchedTimes.length ? new Date(Math.max(...fetchedTimes)).toISOString() : null;

  return {
    total: metrics.length,
    withViews: views.filter((v) => v > 0).length,
    totalViews: views.reduce((a, b) => a + b, 0),
    avgViews: round(mean(views) ?? 0, 1),
    medianViews: median(views),
    underSeedCount,
    underSeedPct: metrics.length ? round((underSeedCount / metrics.length) * 100, 1) : 0,
    avgWatchSec: avgWatchSec !== null ? round(avgWatchSec, 2) : null,
    avgWatchRatio: avgWatchRatio !== null ? round(avgWatchRatio, 3) : null,
    avgCompletionRate: avgCompletionRate !== null ? round(avgCompletionRate, 3) : null,
    avgEngagementRate: avgEngagementRate !== null ? round(avgEngagementRate, 4) : null,
    gates,
    variants,
    seedThreshold: threshold,
    latestFetchedAt,
  };
}
