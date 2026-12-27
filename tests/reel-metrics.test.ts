import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyReelGate,
  deriveReelMetrics,
  flattenInsights,
  metricSeconds,
  summarizeReelMetrics,
} from '../src/services/metrics/reel-metrics-core.js';

describe('reel metrics core', () => {
  it('flattens video_insights payloads to metric -> value', () => {
    const flat = flattenInsights({
      data: [
        { name: 'blue_reels_play_count', period: 'lifetime', values: [{ value: 420 }] },
        { name: 'post_video_avg_time_watched', period: 'lifetime', values: [{ value: 8500 }] },
        { name: 'empty_metric', period: 'lifetime', values: [] },
      ],
    });
    assert.equal(flat.blue_reels_play_count, 420);
    assert.equal(flat.post_video_avg_time_watched, 8500);
    assert.equal('empty_metric' in flat, false);
  });

  it('normalizes millisecond vs second watch-time values', () => {
    assert.equal(metricSeconds(8500, 20), 8.5); // ms -> s (avg cannot exceed reel length)
    assert.equal(metricSeconds(8, 20), 8); // already seconds
    assert.equal(metricSeconds(450, null), 0.45); // no duration, above a minute -> ms
    assert.equal(metricSeconds(12, null), 12); // seconds stay seconds
  });

  it('derives views, watch ratio and engagement from insights + engagement counts', () => {
    const m = deriveReelMetrics({
      insights: {
        blue_reels_play_count: 800,
        post_video_avg_time_watched: 5000, // 5s
      },
      durationSec: 20,
      likes: 12,
      comments: 3,
      shares: 1,
    });
    assert.equal(m.views, 800);
    assert.equal(m.avgWatchSec, 5);
    assert.equal(m.watchRatio, 0.25);
    assert.equal(m.engagement, 16);
    assert.equal(m.engagementRate, 0.02);
    assert.equal(m.leftSeedPool, true);
    assert.equal(m.gate, 'retention');
  });

  it('classifies each funnel gate', () => {
    // Views under 300 + swiped before 3s -> hook gate
    const hook = deriveReelMetrics({
      insights: { blue_reels_play_count: 240, post_video_avg_time_watched: 1800 },
      durationSec: 15,
    });
    assert.equal(hook.gate, 'hook');
    assert.equal(hook.leftSeedPool, false);

    // Hook held, dropped before the end -> retention gate
    const retention = deriveReelMetrics({
      insights: { blue_reels_play_count: 900, post_video_avg_time_watched: 6000 },
      durationSec: 20,
    });
    assert.equal(retention.gate, 'retention');

    // Watched almost all of it, but nobody engaged -> share gate
    const share = deriveReelMetrics({
      insights: { blue_reels_play_count: 1500, post_video_avg_time_watched: 13000 },
      durationSec: 15,
      likes: 4,
    });
    assert.equal(share.gate, 'share');

    // Holds attention + engagement -> winner
    const winner = deriveReelMetrics({
      insights: { blue_reels_play_count: 6000, post_video_avg_time_watched: 12000 },
      durationSec: 15,
      likes: 180,
      comments: 25,
      shares: 40,
    });
    assert.equal(winner.gate, 'winner');

    // No views -> no_data
    const empty = deriveReelMetrics({ insights: {}, durationSec: 15 });
    assert.equal(empty.gate, 'no_data');
  });

  it('falls back to view-time / views when avg time watched is missing', () => {
    const m = deriveReelMetrics({
      insights: { post_video_views: 1000, post_video_view_time: 9000000 }, // 9,000s total / 1000 views
      durationSec: 15,
    });
    assert.equal(m.views, 1000);
    assert.equal(m.avgWatchSec, 9);
    assert.equal(m.watchRatio, 0.6);
  });

  it('uses complete-view metrics when watch time looks fine', () => {
    const gate = classifyReelGate({
      views: 2000,
      avgWatchSec: 12,
      watchRatio: 0.8,
      completionRate: 0.25,
      shares: 10,
      comments: 10,
      engagementRate: 0.05,
    });
    assert.equal(gate, 'retention');
  });

  it('summarizes the funnel and compares hook variants', () => {
    const metrics = [
      { views: 180, avgWatchSec: 1.5, watchRatio: 0.1, completionRate: null, engagementRate: 0.01, gate: 'hook' as const, hookVariant: 'question', fetchedAt: new Date('2026-12-01') },
      { views: 250, avgWatchSec: 2.2, watchRatio: 0.15, completionRate: null, engagementRate: 0.02, gate: 'hook' as const, hookVariant: 'question', fetchedAt: new Date('2026-12-02') },
      { views: 1200, avgWatchSec: 9, watchRatio: 0.6, completionRate: null, engagementRate: 0.05, gate: 'winner' as const, hookVariant: 'shock', fetchedAt: new Date('2026-12-03') },
      { views: 900, avgWatchSec: 7, watchRatio: 0.47, completionRate: null, engagementRate: 0.03, gate: 'retention' as const, hookVariant: 'shock', fetchedAt: new Date('2026-12-04') },
    ];
    const s = summarizeReelMetrics(metrics, 300);
    assert.equal(s.total, 4);
    assert.equal(s.medianViews, 575);
    assert.equal(s.underSeedCount, 2);
    assert.equal(s.underSeedPct, 50);
    assert.equal(s.gates.hook, 2);
    assert.equal(s.gates.winner, 1);
    assert.equal(s.variants[0].variant, 'shock');
    assert.equal(s.variants[0].reels, 2);
    assert.equal(s.variants[0].medianViews, 1050);
    assert.equal(s.variants[0].winners, 1);
    assert.equal(s.variants[1].variant, 'question');
    assert.equal(s.variants[1].underSeedPct, 100);
    assert.equal(s.latestFetchedAt, new Date('2026-12-04').toISOString());
  });
});
