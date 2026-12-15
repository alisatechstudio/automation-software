import { formatScriptForTts } from '../tts/cleaner.js';
import { WordTiming } from '../tts/types.js';
import { splitSentences, truncateGraphemes } from '../text/segment.js';

export interface NarrationCue {
  text: string;
  startSec: number;
  endSec: number;
  /** Real per-display-word timings within the reel clock, when available. */
  wordTimings?: WordTiming[];
}

export interface DetectedSilence {
  start: number;
  end: number;
  dur: number;
}

export interface BuildNarrationCuesOptions {
  boundaries?: number[] | null;
  wordTimings?: WordTiming[] | null;
  isEnglish?: boolean;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function normalizeToken(token: string): string {
  return String(token || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

/**
 * Build the slide caption sentences for a presentation-style reel.
 * Prefers LLM-generated slides; falls back to boundary-aware sentence
 * splitting of the spoken description; finally degrades to the headline.
 */
export function buildSlideTexts(rewriteResult: any, textToSpeak: string, headline: string): string[] {
  const llmSlides: string[] = Array.isArray(rewriteResult?.slides)
    ? rewriteResult.slides.filter((s: any) => typeof s === 'string' && s.trim().length >= 8)
    : [];
  if (llmSlides.length >= 2) {
    return llmSlides.slice(0, 8);
  }

  const source = String(textToSpeak || rewriteResult?.spokenScript || headline || '').trim();
  const sentences = splitSentences(source).filter((s) => s.length >= 16 && s.length <= 140);

  if (sentences.length >= 2) {
    return sentences.slice(0, 8);
  }

  const fallback = String(headline || '').trim();
  return fallback ? [fallback] : [];
}

/**
 * Split the exact script sent to TTS into the display cues that will appear
 * on screen: one cue per full spoken sentence, truncated on a grapheme
 * boundary when a sentence exceeds the caption budget.
 */
export function buildCueTexts(spokenScript: string, slideTexts: string[]): string[] {
  const script = String(spokenScript || '').trim();
  const spokenSentences = splitSentences(script).filter((s) => s.length >= 8);
  const sentences = spokenSentences.length > 0 ? spokenSentences : slideTexts.filter(Boolean);
  if (sentences.length === 0) return [];

  const MAX_SENTENCE_CHARS = 220;
  const cues = sentences.map((sentence) => truncateGraphemes(sentence, MAX_SENTENCE_CHARS));

  // Hard ceiling on cut count so the visual rhythm never turns into a strobe;
  // any surplus sentences are folded into the final cue.
  const maxCues = 8;
  if (cues.length > maxCues) {
    cues.splice(maxCues - 1, cues.length, truncateGraphemes(cues.slice(maxCues - 1).join(' '), MAX_SENTENCE_CHARS));
  }
  return cues;
}

/**
 * Compute spoken-length weights for cues, expanding digits into spoken Bengali
 * words when appropriate so fallback duration estimates reflect actual speech.
 */
export function computeCueWeights(cues: string[], isEnglish: boolean = false): number[] {
  return cues.map((text) => {
    const spoken = formatScriptForTts(text, isEnglish);
    return Math.max(12, spoken.length || text.length);
  });
}

/**
 * Parse ffmpeg `silencedetect` stderr lines into structured silence intervals.
 */
export function parseSilenceDetectLog(log: string): DetectedSilence[] {
  const silences: DetectedSilence[] = [];
  let open: DetectedSilence | null = null;
  for (const line of String(log || '').split(/\r?\n/)) {
    const sMatch = line.match(/silence_start:\s*(-?[\d.]+)/);
    if (sMatch) {
      open = { start: parseFloat(sMatch[1]), end: NaN, dur: 0 };
      continue;
    }
    const eMatch = line.match(/silence_end:\s*(-?[\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/);
    if (eMatch && open) {
      open.end = parseFloat(eMatch[1]);
      open.dur = parseFloat(eMatch[2]);
      silences.push(open);
      open = null;
    }
  }
  return silences;
}

/**
 * Select the `cues.length - 1` internal silences that best match the expected
 * sentence boundary positions using dynamic programming. This avoids grabbing a
 * dramatic mid-sentence pause instead of a real sentence break.
 */
export function alignSilenceBoundaries(
  silences: DetectedSilence[],
  cues: string[],
  voiceDurationSecs: number,
  isEnglish: boolean = false
): number[] | null {
  const needed = cues.length - 1;
  if (needed <= 0 || voiceDurationSecs <= 0) return null;

  const internal = silences
    .filter(
      (x) =>
        Number.isFinite(x.start) &&
        Number.isFinite(x.end) &&
        x.start > 0.15 &&
        x.end < voiceDurationSecs - 0.15 &&
        x.dur >= 0.08
    )
    .map((x) => ({ mid: (x.start + x.end) / 2, dur: x.dur }))
    .sort((a, b) => a.mid - b.mid);

  if (internal.length < needed) return null;

  const weights = computeCueWeights(cues, isEnglish);
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const expected: number[] = [];
  let acc = 0;
  for (let k = 0; k < needed; k++) {
    acc += weights[k];
    expected.push((acc / totalWeight) * voiceDurationSecs);
  }

  const m = internal.length;
  // dp[k][j] = min cost to match boundaries 0..k using candidate j for boundary k
  const dp: number[][] = Array.from({ length: needed }, () => new Array(m).fill(Infinity));
  const parent: number[][] = Array.from({ length: needed }, () => new Array(m).fill(-1));

  const stepCost = (k: number, j: number): number => {
    const posError = Math.abs(internal[j].mid - expected[k]);
    // Prefer genuine sentence pauses (>=0.12s) over brief 80ms dips when nearby.
    const durBonus = Math.min(internal[j].dur, 0.45) * 1.2;
    return posError - durBonus;
  };

  for (let j = 0; j < m; j++) {
    dp[0][j] = stepCost(0, j);
  }

  for (let k = 1; k < needed; k++) {
    for (let j = k; j < m; j++) {
      const costHere = stepCost(k, j);
      for (let prev = k - 1; prev < j; prev++) {
        if (internal[j].mid <= internal[prev].mid + 0.05) continue;
        const candidateCost = dp[k - 1][prev] + costHere;
        if (candidateCost < dp[k][j]) {
          dp[k][j] = candidateCost;
          parent[k][j] = prev;
        }
      }
    }
  }

  let bestLast = -1;
  let bestCost = Infinity;
  for (let j = needed - 1; j < m; j++) {
    if (dp[needed - 1][j] < bestCost) {
      bestCost = dp[needed - 1][j];
      bestLast = j;
    }
  }
  if (bestLast < 0 || !Number.isFinite(bestCost)) return null;

  const chosenIdx = new Array<number>(needed);
  let cur = bestLast;
  for (let k = needed - 1; k >= 0; k--) {
    chosenIdx[k] = cur;
    cur = parent[k][cur];
  }

  const boundaries = chosenIdx.map((j) => internal[j].mid);
  const avgDrift =
    boundaries.reduce((sum, b, k) => sum + Math.abs(b - expected[k]), 0) / needed;
  if (avgDrift > Math.max(3.5, voiceDurationSecs * 0.45)) {
    return null;
  }

  return boundaries;
}

/**
 * Map provider-supplied word timestamps onto display cues and their words.
 * Returns null if word timestamps are insufficient or cannot be monotonically mapped.
 */
export function alignCuesToWordTimings(
  cues: string[],
  wordTimings: WordTiming[],
  windowSecs: number,
  isEnglish: boolean = false
): NarrationCue[] | null {
  if (cues.length === 0 || wordTimings.length < cues.length || windowSecs <= 0) {
    return null;
  }

  const wt = [...wordTimings]
    .filter((w) => Number.isFinite(w.startSec) && Number.isFinite(w.endSec))
    .sort((a, b) => a.startSec - b.startSec);
  if (wt.length < cues.length) return null;

  const displayWordLists = cues.map((c) => c.split(/\s+/).filter(Boolean));
  const spokenTokenLists = cues.map((c) => {
    const tokens = formatScriptForTts(c, isEnglish)
      .split(/\s+/)
      .map(normalizeToken)
      .filter(Boolean);
    return tokens.length > 0 ? tokens : ['_'];
  });
  const totalExpectedTokens = spokenTokenLists.reduce((sum, t) => sum + t.length, 0);
  if (totalExpectedTokens <= 0) return null;

  const wtNorm = wt.map((w) => normalizeToken(w.word));

  // Find the boundary index in `wt` between cue k and cue k+1.
  const splitIndices: number[] = [0];
  let cumTokens = 0;

  for (let k = 0; k < cues.length - 1; k++) {
    cumTokens += spokenTokenLists[k].length;
    const prevSplit = splitIndices[k];
    const remainingCues = cues.length - 1 - k;
    const minIdx = prevSplit + 1;
    const maxIdx = wt.length - remainingCues;
    if (minIdx > maxIdx) return null;

    const estIdx = Math.min(
      maxIdx,
      Math.max(minIdx, Math.round((cumTokens / totalExpectedTokens) * wt.length))
    );

    const endTok = spokenTokenLists[k][spokenTokenLists[k].length - 1];
    const nextStartTok = spokenTokenLists[k + 1][0];
    let bestIdx = estIdx;
    let bestScore = -Infinity;

    const searchFrom = Math.max(minIdx, estIdx - 5);
    const searchTo = Math.min(maxIdx, estIdx + 5);
    for (let idx = searchFrom; idx <= searchTo; idx++) {
      let score = -Math.abs(idx - estIdx) * 0.35;
      if (endTok !== '_' && wtNorm[idx - 1] && wtNorm[idx - 1] === endTok) score += 2.0;
      if (nextStartTok !== '_' && wtNorm[idx] && wtNorm[idx] === nextStartTok) score += 2.0;
      // Prefer breaks where there is an actual inter-word pause.
      const gap = Math.max(0, wt[idx].startSec - wt[idx - 1].endSec);
      score += Math.min(gap, 0.4) * 3.0;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }

    splitIndices.push(bestIdx);
  }
  splitIndices.push(wt.length);

  const result: NarrationCue[] = [];
  for (let i = 0; i < cues.length; i++) {
    const startIdx = splitIndices[i];
    const endIdx = splitIndices[i + 1];
    const slice = wt.slice(startIdx, endIdx);
    if (slice.length === 0) return null;

    const startSec =
      i === 0
        ? 0
        : Math.min(
            windowSecs,
            Math.max(0, (wt[startIdx - 1].endSec + wt[startIdx].startSec) / 2)
          );
    const endSec =
      i === cues.length - 1
        ? windowSecs
        : Math.min(
            windowSecs,
            Math.max(0, (wt[endIdx - 1].endSec + wt[endIdx].startSec) / 2)
          );

    if (endSec <= startSec + 0.05) return null;

    // Map spoken slice onto the cue's displayed words so drawWordRevealLines
    // can look up each displayed word's real start/end time.
    const dispWords = displayWordLists[i];
    let mappedWords: WordTiming[] | undefined;
    if (dispWords.length > 0) {
      if (dispWords.length === slice.length) {
        mappedWords = dispWords.map((word, wIdx) => ({
          word,
          startSec: Math.max(startSec, Math.min(endSec, slice[wIdx].startSec)),
          endSec: Math.max(
            Math.max(startSec, slice[wIdx].startSec) + 0.03,
            Math.min(endSec, slice[wIdx].endSec)
          ),
        }));
      } else {
        const dispWeights = dispWords.map((w) => {
          const toks = formatScriptForTts(w, isEnglish).split(/\s+/).filter(Boolean);
          return Math.max(1, toks.length);
        });
        const totalDispWeight = dispWeights.reduce((sum, x) => sum + x, 0);
        let accWeight = 0;
        mappedWords = dispWords.map((word, wIdx) => {
          const from = Math.min(
            slice.length - 1,
            Math.floor((accWeight * slice.length) / totalDispWeight)
          );
          accWeight += dispWeights[wIdx];
          const to = Math.max(
            from + 1,
            Math.min(slice.length, Math.round((accWeight * slice.length) / totalDispWeight))
          );
          const first = slice[from];
          const last = slice[to - 1];
          const wStart = Math.max(startSec, Math.min(endSec, first.startSec));
          const wEnd = Math.max(wStart + 0.03, Math.min(endSec, last.endSec));
          return { word, startSec: wStart, endSec: wEnd };
        });
      }
    }

    result.push({
      text: cues[i],
      startSec,
      endSec,
      ...(mappedWords ? { wordTimings: mappedWords } : {}),
    });
  }

  return result;
}

/**
 * Turn cue texts into timed windows. Priority order:
 * 1) Real provider word timestamps (`wordTimings`),
 * 2) Measured silence boundaries (`boundaries`),
 * 3) TTS-weighted character-length estimate.
 */
export function buildNarrationCues(
  cues: string[],
  voiceDurationSecs: number,
  reelDurationSecs: number,
  options?: BuildNarrationCuesOptions | number[] | null
): { cues: NarrationCue[]; timingSource: 'word timestamps' | 'detected pauses' | 'estimated' } {
  if (cues.length === 0 || voiceDurationSecs <= 0) {
    return { cues: [], timingSource: 'estimated' };
  }
  const windowSecs = Math.min(voiceDurationSecs, reelDurationSecs);
  const opts: BuildNarrationCuesOptions = Array.isArray(options)
    ? { boundaries: options }
    : options || {};

  if (opts.wordTimings && opts.wordTimings.length > 0) {
    const wordSynced = alignCuesToWordTimings(
      cues,
      opts.wordTimings,
      windowSecs,
      Boolean(opts.isEnglish)
    );
    if (wordSynced) {
      return { cues: wordSynced, timingSource: 'word timestamps' };
    }
  }

  const boundaries = opts.boundaries;
  if (boundaries && boundaries.length === cues.length - 1) {
    const clamped = boundaries.map((b) => Math.min(windowSecs, Math.max(0, b)));
    const valid = clamped.every((b, i) => i === 0 || b > clamped[i - 1] + 0.05);
    if (valid) {
      return {
        cues: cues.map((text, i) => ({
          text,
          startSec: i === 0 ? 0 : clamped[i - 1],
          endSec: i === cues.length - 1 ? windowSecs : clamped[i],
        })),
        timingSource: 'detected pauses',
      };
    }
  }

  const weights = computeCueWeights(cues, Boolean(opts.isEnglish));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  let cursor = 0;
  return {
    cues: cues.map((text, i) => {
      const startSec = cursor;
      const endSec =
        i === cues.length - 1
          ? windowSecs
          : Math.min(windowSecs, startSec + (weights[i] / totalWeight) * windowSecs);
      cursor = endSec;
      return { text, startSec, endSec };
    }),
    timingSource: 'estimated',
  };
}

/**
 * Compute per-word karaoke reveal progress (0..1) for `totalWords`. Uses real
 * per-word timestamps when supplied and matching `totalWords`; falls back to
 * uniform linear sweep across `fallbackReveal` otherwise.
 */
export function computeWordRevealProgress(
  totalWords: number,
  fallbackReveal: number,
  wordTimings?: WordTiming[],
  elapsedSec?: number
): number[] {
  if (totalWords <= 0) return [];
  if (
    wordTimings &&
    wordTimings.length >= totalWords &&
    typeof elapsedSec === 'number' &&
    Number.isFinite(elapsedSec)
  ) {
    return wordTimings.slice(0, totalWords).map((wt) =>
      clamp01((elapsedSec - wt.startSec) / Math.max(0.06, wt.endSec - wt.startSec))
    );
  }

  const revealCount = clamp01(fallbackReveal) * totalWords;
  return Array.from({ length: totalWords }, (_, idx) => clamp01(revealCount - idx));
}
