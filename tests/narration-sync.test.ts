import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  alignCuesToWordTimings,
  alignSilenceBoundaries,
  buildCueTexts,
  buildNarrationCues,
  buildSlideTexts,
  computeWordRevealProgress,
  parseSilenceDetectLog,
} from '../src/services/renderer/narration-sync.js';
import { extractElevenLabsWordTimings } from '../src/services/tts/elevenlabs.js';

describe('buildSlideTexts', () => {
  it('uses boundary-aware splitting so decimals do not create tiny slides', () => {
    const slides = buildSlideTexts(
      null,
      'প্রবৃদ্ধি ৩.৫ শতাংশ হারে বাড়ছে বলে জানিয়েছে কেন্দ্রীয় ব্যাংক। রপ্তানি খাতেও ইতিবাচক ধারা ফিরেছে।',
      'অর্থনীতি'
    );
    assert.equal(slides.length, 2);
    assert.ok(slides[0].includes('৩.৫ শতাংশ'));
  });
});

describe('buildCueTexts', () => {
  it('folds sentences beyond 8 cues into the 8th cue', () => {
    const script = Array.from({ length: 10 }, (_, i) => `Sentence number ${i + 1} is here.`).join(' ');
    const cues = buildCueTexts(script, []);
    assert.equal(cues.length, 8);
    assert.ok(cues[7].includes('Sentence number 8'));
  });
});

describe('silence boundary alignment', () => {
  it('parses ffmpeg silencedetect output', () => {
    const log = [
      '[silencedetect @ 0x1] silence_start: 2.10',
      '[silencedetect @ 0x1] silence_end: 2.34 | silence_duration: 0.24',
      '[silencedetect @ 0x1] silence_start: 5.80',
      '[silencedetect @ 0x1] silence_end: 6.10 | silence_duration: 0.30',
    ].join('\n');
    const parsed = parseSilenceDetectLog(log);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].start, 2.1);
    assert.equal(parsed[1].dur, 0.3);
  });

  it('prefers the silence near the expected sentence break over a longer mid-sentence pause', () => {
    // 2 equal-length sentences over 10s -> expected break ~5.0s.
    // A 0.40s dramatic pause at 1.5s should lose to a 0.18s sentence pause at 5.1s.
    const cues = [
      'First sentence has roughly the same spoken length as the second.',
      'Second sentence also has roughly the same spoken length as the first.',
    ];
    const silences = [
      { start: 1.3, end: 1.7, dur: 0.4 },
      { start: 5.01, end: 5.19, dur: 0.18 },
    ];
    const boundaries = alignSilenceBoundaries(silences, cues, 10, true);
    assert.ok(boundaries);
    assert.equal(boundaries.length, 1);
    assert.ok(Math.abs(boundaries[0] - 5.1) < 0.05);
  });
});

describe('word-timestamp sync', () => {
  it('aligns cues and per-word timings accurately when provider wordTimings exist', () => {
    const cues = ['Breaking news from Dhaka.', 'Markets rallied strongly today.'];
    const wordTimings = [
      { word: 'Breaking', startSec: 0.05, endSec: 0.45 },
      { word: 'news', startSec: 0.46, endSec: 0.78 },
      { word: 'from', startSec: 0.79, endSec: 0.98 },
      { word: 'Dhaka.', startSec: 0.99, endSec: 1.55 },
      { word: 'Markets', startSec: 1.85, endSec: 2.35 },
      { word: 'rallied', startSec: 2.36, endSec: 2.85 },
      { word: 'strongly', startSec: 2.86, endSec: 3.35 },
      { word: 'today.', startSec: 3.36, endSec: 3.9 },
    ];

    const { cues: synced, timingSource } = buildNarrationCues(cues, 4.0, 4.65, {
      wordTimings,
      isEnglish: true,
    });
    assert.equal(timingSource, 'word timestamps');
    assert.equal(synced.length, 2);
    assert.equal(synced[0].startSec, 0);
    // Midpoint between Dhaka. (1.55) and Markets (1.85) is 1.70
    assert.ok(Math.abs(synced[0].endSec - 1.7) < 0.01);
    assert.ok(Math.abs(synced[1].startSec - 1.7) < 0.01);
    assert.equal(synced[1].endSec, 4.0);
    assert.equal(synced[0].wordTimings?.length, 4);
    assert.equal(synced[1].wordTimings?.length, 4);

    // At t = 2.0s, 'Markets' (1.85..2.35) is partially spoken; 'rallied' has not started yet.
    const reveals = computeWordRevealProgress(4, 0, synced[1].wordTimings, 2.0);
    assert.ok(reveals[0] > 0.2 && reveals[0] < 0.4);
    assert.equal(reveals[1], 0);
  });

  it('handles expanded Bangla digits in wordTimings without losing cue alignment', () => {
    const cues = ['বাজেট ৪৫২ কোটি টাকা।', 'আগামী মাসে কাজ শুরু হবে।'];
    const wordTimings = [
      { word: 'বাজেট', startSec: 0.1, endSec: 0.6 },
      { word: 'চারশো', startSec: 0.62, endSec: 1.1 },
      { word: 'বায়ান্ন', startSec: 1.12, endSec: 1.65 },
      { word: 'কোটি', startSec: 1.66, endSec: 2.0 },
      { word: 'টাকা।', startSec: 2.02, endSec: 2.5 },
      { word: 'আগামী', startSec: 2.8, endSec: 3.2 },
      { word: 'মাসে', startSec: 3.22, endSec: 3.55 },
      { word: 'কাজ', startSec: 3.56, endSec: 3.85 },
      { word: 'শুরু', startSec: 3.86, endSec: 4.15 },
      { word: 'হবে।', startSec: 4.16, endSec: 4.55 },
    ];
    const aligned = alignCuesToWordTimings(cues, wordTimings, 4.7, false);
    assert.ok(aligned);
    assert.equal(aligned.length, 2);
    assert.ok(Math.abs(aligned[0].endSec - 2.65) < 0.01);
    assert.equal(aligned[0].wordTimings?.length, 4);
    // Display token '৪৫২' should span from 'চারশো' start (0.62) to 'বায়ান্ন' end (1.65)
    assert.ok(Math.abs(aligned[0].wordTimings![1].startSec - 0.62) < 0.01);
    assert.ok(Math.abs(aligned[0].wordTimings![1].endSec - 1.65) < 0.01);
  });
});

describe('extractElevenLabsWordTimings', () => {
  it('groups character-level alignments into word timings', () => {
    const chars = ['H', 'i', ' ', 't', 'h', 'e', 'r', 'e'];
    const starts = [0.0, 0.1, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45];
    const ends = [0.1, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.55];
    const words = extractElevenLabsWordTimings({
      characters: chars,
      character_start_times_seconds: starts,
      character_end_times_seconds: ends,
    });
    assert.deepEqual(words, [
      { word: 'Hi', startSec: 0.0, endSec: 0.2 },
      { word: 'there', startSec: 0.25, endSec: 0.55 },
    ]);
  });
});
