import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import { config } from '../../config/env.js';
import { resolveCategoryTheme, isEnglishText } from '../../config/constants.js';
import { createRequire } from 'node:module';
import { ScriptRewriterService, StorySubject } from '../llm/script-rewriter.js';
import type { HookVariantLabel } from '../llm/hook-variants.js';
import { UnifiedTtsService } from '../tts/index.js';
import { WordTiming } from '../tts/types.js';
import { cleanHeadlineForDisplay, formatScriptForTts } from '../tts/cleaner.js';
import { firstGrapheme, truncateGraphemes } from '../text/segment.js';
import {
  alignSilenceBoundaries,
  buildCueTexts,
  buildNarrationCues,
  buildSlideTexts,
  computeWordRevealProgress,
  NarrationCue,
  parseSilenceDetectLog,
} from './narration-sync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const nodeRequire = createRequire(import.meta.url);

let ffmpegPath: string = '';
try {
  const ffmpegInstaller = nodeRequire('@ffmpeg-installer/ffmpeg');
  ffmpegPath = ffmpegInstaller?.path || 'ffmpeg';
} catch (e) {
  ffmpegPath = 'ffmpeg';
}

let ffprobePath: string = '';
try {
  const ffprobeInstaller = nodeRequire('@ffprobe-installer/ffprobe');
  ffprobePath = typeof ffprobeInstaller === 'string' ? ffprobeInstaller : ffprobeInstaller?.path || 'ffprobe';
  console.log(`[ReelVideoRenderer] ffprobe resolved: ${ffprobePath}`);
} catch (e: any) {
  ffprobePath = 'ffprobe';
  console.warn(`[ReelVideoRenderer] ffprobe installer unavailable (${e?.message || e}); falling back to system ffprobe on PATH — voice duration will use MP3 frame parsing instead`);
}

export type ReelTheme =
  | 'auto-category'
  | 'canva-studio-rotate'
  | 'canva-studio-a'
  | 'canva-studio-b'
  | 'canva-studio-c'
  | 'cat-bangladesh'
  | 'cat-politics'
  | 'cat-economy'
  | 'cat-international'
  | 'cat-sports'
  | 'cat-technology'
  | 'cat-entertainment'
  | 'cat-opinion'
  | 'cat-religion'
  | 'cat-education'
  | 'cat-job'
  | 'cat-lifestyle'
  | 'cat-todays-match'
  | 'rolling'
  | 'studio-red'
  | 'breaking-bold'
  | 'dark-cinema'
  | 'viral-gradient'
  | 'vertical-916'
  | 'remotion-studio';

export interface CategoryReelStyle {
  id: string;
  banglaName: string;
  gradientStops: [string, string, string, string];
  ambientOrbColor: string;
  ambientOrb2Color: string;
  badgeBg: string;
  badgeText: string;
  badgeDot: string;
  cardBorder: string;
  cardGlow: string;
  headlineColor: string;
  shimmerColor: string;
}

export interface ReelThemeMeta {
  id: ReelTheme;
  label: string;
  description: string;
  /** Rotation pools pick a concrete theme per render instead of being used verbatim. */
  rotates?: boolean;
}

/**
 * The single source of truth for every theme the renderer can actually draw.
 * `/api/themes` and the dashboard both read this list, so a theme can never be
 * advertised unless `renderReel` knows how to render it. Adding a theme to the
 * `ReelTheme` union means adding it here too.
 */
export const REEL_THEMES: ReelThemeMeta[] = [
  {
    id: 'canva-studio-rotate',
    label: 'Studio Rotation (default)',
    description: 'Cycles Studio A → B → C on every render for visual variety.',
    rotates: true,
  },
  { id: 'canva-studio-a', label: 'Studio A', description: 'Editorial split card with warm studio gradient.' },
  { id: 'canva-studio-b', label: 'Studio B', description: 'Bold lower-third headline over deep studio gradient.' },
  { id: 'canva-studio-c', label: 'Studio C', description: 'Centered kinetic headline with soft ambient orbs.' },
  {
    id: 'auto-category',
    label: 'Auto by Category',
    description: 'Picks the matching cat-* style from the article category.',
  },
  { id: 'cat-bangladesh', label: 'Category · Bangladesh', description: 'Red national palette.' },
  { id: 'cat-politics', label: 'Category · Politics', description: 'Red politics palette with punchy bass.' },
  { id: 'cat-economy', label: 'Category · Economy', description: 'Red economy palette with bright treble.' },
  { id: 'cat-international', label: 'Category · International', description: 'Red international palette.' },
  { id: 'cat-sports', label: 'Category · Sports', description: 'High-energy sports palette.' },
  { id: 'cat-technology', label: 'Category · Technology', description: 'Cool tech palette.' },
  { id: 'cat-entertainment', label: 'Category · Entertainment', description: 'Vibrant entertainment palette.' },
  { id: 'cat-opinion', label: 'Category · Opinion', description: 'Muted opinion palette.' },
  { id: 'cat-religion', label: 'Category · Religion', description: 'Calm religion palette.' },
  { id: 'cat-education', label: 'Category · Education', description: 'Clean education palette.' },
  { id: 'cat-job', label: 'Category · Jobs', description: 'Career-oriented palette.' },
  { id: 'cat-lifestyle', label: 'Category · Lifestyle', description: 'Soft lifestyle palette.' },
  { id: 'cat-todays-match', label: "Category · Today's Match", description: 'Match-day scorecard palette.' },
  {
    id: 'rolling',
    label: 'Rolling Ticker',
    description: 'Scrolling ticker layout; rotates through the Studio pool.',
    rotates: true,
  },
  { id: 'studio-red', label: 'Studio Red', description: 'Solid red studio background.' },
  { id: 'breaking-bold', label: 'Breaking Bold', description: 'High-contrast breaking-news treatment.' },
  { id: 'dark-cinema', label: 'Dark Cinema', description: 'Cinematic letterboxed look.' },
  { id: 'viral-gradient', label: 'Viral Gradient', description: 'Social-first gradient background.' },
  { id: 'vertical-916', label: 'Vertical 9:16', description: 'Full-bleed vertical framing for Reels/Shorts.' },
  { id: 'remotion-studio', label: 'Remotion Studio', description: 'Remotion-style studio composition.' },
];

/** Flat id list, kept for callers that only need the names. */
export const REEL_THEME_IDS: ReelTheme[] = REEL_THEMES.map((t) => t.id);

/** Every concrete theme id, i.e. the rotation pools expanded to their members. */
export const REEL_CONCRETE_THEME_IDS: ReelTheme[] = REEL_THEMES.filter((t) => !t.rotates).map((t) => t.id);

export function isReelTheme(value: unknown): value is ReelTheme {
  return typeof value === 'string' && (REEL_THEME_IDS as string[]).includes(value);
}

export function resolveReelFrameRate(fps?: number): number {
  if (typeof fps !== 'number' || !Number.isFinite(fps)) return 30;
  return Math.min(60, Math.max(24, Math.round(fps)));
}

export function formatReelSourceCredit(sourceUrl?: string): string | undefined {
  if (!sourceUrl) return undefined;
  try {
    return new URL(sourceUrl).hostname.replace(/^www\./i, '') || undefined;
  } catch {
    return undefined;
  }
}

export const CATEGORY_STYLES: Record<string, CategoryReelStyle> = {
  'cat-bangladesh': {
    id: 'cat-bangladesh',
    banglaName: 'বাংলাদেশ',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-politics': {
    id: 'cat-politics',
    banglaName: 'রাজনীতি',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-economy': {
    id: 'cat-economy',
    banglaName: 'অর্থনীতি',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-international': {
    id: 'cat-international',
    banglaName: 'আন্তর্জাতিক',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-sports': {
    id: 'cat-sports',
    banglaName: 'খেলাধুলা',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-technology': {
    id: 'cat-technology',
    banglaName: 'তথ্যপ্রযুক্তি',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-entertainment': {
    id: 'cat-entertainment',
    banglaName: 'বিনোদন',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-opinion': {
    id: 'cat-opinion',
    banglaName: 'মতামত',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-religion': {
    id: 'cat-religion',
    banglaName: 'ধর্ম',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-education': {
    id: 'cat-education',
    banglaName: 'শিক্ষা',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-job': {
    id: 'cat-job',
    banglaName: 'চাকরি',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-lifestyle': {
    id: 'cat-lifestyle',
    banglaName: 'জীবনযাপন',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.25)',
    ambientOrb2Color: 'rgba(251, 158, 11, 0.18)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.5)',
    cardGlow: 'rgba(220, 38, 38, 0.3)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
  'cat-todays-match': {
    id: 'cat-todays-match',
    banglaName: 'আজকের খেলা',
    gradientStops: ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'],
    ambientOrbColor: 'rgba(239, 68, 68, 0.32)',
    ambientOrb2Color: 'rgba(245, 158, 11, 0.28)',
    badgeBg: '#b91c1c',
    badgeText: '#ffffff',
    badgeDot: '#f59e0b',
    cardBorder: 'rgba(220, 38, 38, 0.65)',
    cardGlow: 'rgba(220, 38, 38, 0.45)',
    headlineColor: '#b91c1c',
    shimmerColor: '#fbbf24',
  },
};

/** Facts about the rendered reel that the publish/metrics layer needs to
 *  diagnose performance (hook A/B style, spoken hook, final duration). */
export interface ReelRenderMetadata {
  hook: string;
  hookVariant: HookVariantLabel;
  hookVariants: Array<{ style: string; text: string }>;
  hookIsSpoken: boolean;
  spokenScript: string;
  narrationWords: number;
  durationSeconds: number;
  rewrittenByLlm: boolean;
}

export interface ReelRenderInput {
  headline: string;
  category?: string;
  imageUrl?: string;
  sourceUrl?: string;
  website?: string;
  durationSeconds?: number;
  fps?: number;
  width?: number;
  height?: number;
  aspectRatio?: '1:1' | '9:16';
  theme?: ReelTheme | string;
  isEnglish?: boolean;
  pageName?: string;
  pageId?: string;
  description?: string;
  /** Per-source TTS provider order (comma-separated), overriding the global chain. */
  ttsProviderOrder?: string;
  voiceoverBuffer?: Buffer;
  /** Called once the narration/hook/duration are final, before encoding. */
  onMetadata?: (meta: ReelRenderMetadata) => void;
}

/**
 * Analytical Remotion-standard spring() calculation.
 * Implements deterministic second-order differential damped harmonic oscillator.
 */
export function remotionSpring(options: {
  frame: number;
  fps: number;
  config?: { damping?: number; stiffness?: number; mass?: number; overshootClamping?: boolean };
}): number {
  const { frame, fps, config = {} } = options;
  if (frame <= 0) return 0;

  const damping = config.damping ?? 12;
  const stiffness = config.stiffness ?? 100;
  const mass = config.mass ?? 1;
  const overshootClamping = config.overshootClamping ?? false;

  const t = frame / fps;
  const dampingRatio = damping / (2 * Math.sqrt(stiffness * mass));
  const angularFrequency = Math.sqrt(stiffness / mass);

  let val = 1;
  if (dampingRatio < 1) {
    // Underdamped harmonic oscillator (spring bounce)
    const dampedFrequency = angularFrequency * Math.sqrt(1 - dampingRatio * dampingRatio);
    const envelope = Math.exp(-dampingRatio * angularFrequency * t);
    val = 1 - envelope * (Math.cos(dampedFrequency * t) + ((dampingRatio * angularFrequency) / dampedFrequency) * Math.sin(dampedFrequency * t));
  } else {
    // Critically / overdamped
    const envelope = Math.exp(-angularFrequency * t);
    val = 1 - envelope * (1 + angularFrequency * t);
  }

  if (overshootClamping && val > 1) return 1;
  return Math.max(0, val);
}

type GraphicCardMode = 'subject_spotlight' | 'editorial_quote';

interface CutSlotPlan {
  kind: 'slide' | 'photo' | 'graphic' | 'number' | 'quote' | 'closing';
  text?: string;
  graphicMode?: GraphicCardMode;
  /** Visual-storytelling payload for the number/quote/closing cards. */
  numberValue?: string;
  numberLabel?: string;
  quoteText?: string;
  quoteSpeaker?: string;
  quoteRole?: string;
  place?: string;
  /** Timed narration window; absent only for the legacy even-cut fallback. */
  startSec?: number;
  endSec?: number;
  wordTimings?: WordTiming[];
}

interface ReelPacingContext {
  durationSeconds: number;
  cutSeconds: number;
  numCuts: number;
  sourceCredit?: string;
  keyPoints: string[];
  slides: string[];
  subjects: StorySubject[];
  cutPlan: CutSlotPlan[];
  narrationCues?: NarrationCue[];
  /** Scroll-stopping text burned over the first cut. */
  hook?: string;
}

export class ReelVideoRenderer {
  private fontsRegistered: boolean = false;
  private ttsService: UnifiedTtsService;
  private scriptRewriter: ScriptRewriterService;
  private static cachedAnchorImages: any[] | null = null;
  private static rotationCounter: number = 0;

  public static resolveRotationTheme(theme: ReelTheme | string): ReelTheme | string {
    if (theme === 'canva-studio-rotate' || theme === 'rolling') {
      const rotationPool: Array<'canva-studio-a' | 'canva-studio-b' | 'canva-studio-c'> = [
        'canva-studio-a',
        'canva-studio-b',
        'canva-studio-c',
      ];
      const selected = rotationPool[ReelVideoRenderer.rotationCounter % rotationPool.length];
      ReelVideoRenderer.rotationCounter++;
      console.log(`[ReelVideoRenderer] 🔄 Rotation selected: ${selected} (run #${ReelVideoRenderer.rotationCounter})`);
      return selected;
    }
    return theme;
  }

  public static async getAnchorImages(): Promise<any[]> {
    return [];
  }

  /** Exposed so diagnostics can probe the TTS fallback chain directly. */
  public getTtsService(): UnifiedTtsService {
    return this.ttsService;
  }

  constructor() {
    this.registerFonts();
    this.ttsService = new UnifiedTtsService();
    this.scriptRewriter = new ScriptRewriterService();
  }

  private getDefaultDimensions(isVertical: boolean): { defaultWidth: number; defaultHeight: number } {
    const requestedResolution = (
      process.env.REEL_RESOLUTION ||
      (process.env.LOW_RES === 'true' ? '540p' : config.REEL_RESOLUTION) ||
      '720p'
    )
      .trim()
      .toLowerCase();

    if (process.env.LOW_RES === 'true' || requestedResolution === '540p') {
      return {
        defaultWidth: isVertical ? 540 : 1080,
        defaultHeight: isVertical ? 960 : 1080,
      };
    }
    if (requestedResolution === '720p') {
      return {
        defaultWidth: isVertical ? 720 : 1080,
        defaultHeight: isVertical ? 1280 : 1080,
      };
    }
    return {
      defaultWidth: 1080,
      defaultHeight: isVertical ? 1920 : 1080,
    };
  }

  private async loadImageWithTimeout(imageUrl: string, timeoutMs: number = 5000): Promise<any> {
    const res = await fetch(imageUrl, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return loadImage(buf);
  }

  private punchVideoStageWindow(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number = 0
  ): void {
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#000000';
    ctx.beginPath();
    if (radius > 0) {
      ctx.roundRect(x, y, w, h, radius);
    } else {
      ctx.rect(x, y, w, h);
    }
    ctx.fill();
    ctx.restore();
  }

  private getActiveCutState(
    progress: number,
    f: number,
    articleImg: any,
    hasVideoBg: boolean,
    pacing?: ReelPacingContext
  ): {
    cutIdx: number;
    numCuts: number;
    localProgress: number;
    elapsedSec: number;
    showArticlePhoto: boolean;
    showGraphicCard: boolean;
    showSlide: boolean;
    showNumberCard: boolean;
    showQuoteCard: boolean;
    showClosingCard: boolean;
    numberValue?: string;
    numberLabel?: string;
    quoteText?: string;
    quoteSpeaker?: string;
    quoteRole?: string;
    place?: string;
    slideText: string;
    graphicVariant: number;
    graphicMode: GraphicCardMode;
    wordTimings?: WordTiming[];
  } {
    const duration = pacing?.durationSeconds || 16;
    const cutSeconds = pacing?.cutSeconds || 4;
    const numCuts = pacing?.numCuts || Math.max(1, Math.round(duration / cutSeconds));
    const elapsedSec = Math.min(duration - 0.001, Math.max(0, f / 24));

    // When timed narration cues exist, the active visual follows the words
    // being spoken rather than a fixed metronome. localProgress is relative to
    // that cue, so the entrance animation starts exactly when its sentence does.
    const timedPlan = pacing?.cutPlan?.filter(
      (slot) => typeof slot.startSec === 'number' && typeof slot.endSec === 'number'
    );
    let cutIdx: number;
    let localProgress: number;
    if (timedPlan && timedPlan.length === pacing?.cutPlan.length) {
      const active = timedPlan.findIndex(
        (slot) => elapsedSec >= (slot.startSec as number) && elapsedSec < (slot.endSec as number)
      );
      cutIdx = active >= 0 ? active : timedPlan.length - 1;
      const slot = timedPlan[cutIdx];
      const start = slot.startSec as number;
      const end = slot.endSec as number;
      localProgress = Math.min(1, Math.max(0, (elapsedSec - start) / Math.max(0.25, end - start)));
    } else {
      cutIdx = Math.min(numCuts - 1, Math.floor(elapsedSec / cutSeconds));
      localProgress = Math.min(
        1,
        Math.max(0, (elapsedSec - cutIdx * cutSeconds) / Math.max(0.5, cutSeconds))
      );
    }

    const slot = pacing?.cutPlan?.[cutIdx];
    const photoAvailable = Boolean(articleImg) || hasVideoBg;
    const showArticlePhoto = slot
      ? slot.kind === 'photo' && photoAvailable
      : Boolean(articleImg) && cutIdx % 2 === 0;
    // A photo slot with no image to show degrades into a text slide rather than
    // leaving the stage empty.
    const showGraphicCard = slot ? slot.kind === 'graphic' : !showArticlePhoto;
    const showNumberCard = slot ? slot.kind === 'number' && Boolean(slot.numberValue) : false;
    const showQuoteCard = slot ? slot.kind === 'quote' && Boolean(slot.quoteText) : false;
    const showClosingCard = slot ? slot.kind === 'closing' : false;
    const showSlide = slot
      ? slot.kind === 'slide' ||
        (slot.kind === 'photo' && !photoAvailable) ||
        ((slot.kind === 'number' || slot.kind === 'quote') && !showNumberCard && !showQuoteCard)
      : !showArticlePhoto && !showGraphicCard;
    const slideText =
      slot?.text ||
      (pacing?.slides?.length ? pacing.slides[cutIdx % pacing.slides.length] : '') ||
      (pacing?.keyPoints?.[cutIdx] || pacing?.keyPoints?.[0] || '');
    const graphicMode: GraphicCardMode =
      slot?.graphicMode ||
      ((pacing?.subjects?.length || 0) > 0 ? 'subject_spotlight' : 'editorial_quote');

    return {
      cutIdx,
      numCuts,
      localProgress,
      elapsedSec,
      showArticlePhoto,
      showGraphicCard,
      showSlide,
      showNumberCard,
      showQuoteCard,
      showClosingCard,
      numberValue: slot?.numberValue,
      numberLabel: slot?.numberLabel,
      quoteText: slot?.quoteText,
      quoteSpeaker: slot?.quoteSpeaker,
      quoteRole: slot?.quoteRole,
      place: slot?.place,
      slideText,
      graphicVariant: cutIdx,
      graphicMode,
      wordTimings: slot?.wordTimings,
    };
  }

  private renderStageVisualCut(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number,
    progress: number,
    f: number,
    articleImg: any,
    hasVideoBg: boolean,
    isEnglish: boolean,
    brandText: string,
    displayCategory: string,
    strapBg: string,
    strapAccent: string,
    pacing?: ReelPacingContext,
    bottomReserve: number = 0,
    captionBottomLimit?: number
  ): void {
    const cut = this.getActiveCutState(progress, f, articleImg, hasVideoBg, pacing);

    ctx.save();
    if (radius > 0) {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, radius);
      ctx.clip();
    }

    // Studio base plate, so a stage never renders as an empty slab.
    if (!cut.showArticlePhoto) {
      const baseGrad = ctx.createLinearGradient(x, y, x, y + h);
      baseGrad.addColorStop(0, '#0b1220');
      baseGrad.addColorStop(0.55, '#141a33');
      baseGrad.addColorStop(1, '#1b1533');
      ctx.fillStyle = baseGrad;
      ctx.fillRect(x, y, w, h);
      this.drawAmbientOrbs(
        ctx,
        x,
        y,
        w,
        h,
        Math.round(cut.localProgress * 24),
        'rgba(99, 102, 241, 0.16)',
        'rgba(236, 72, 153, 0.12)',
        0.85
      );
    }

    if (cut.showArticlePhoto && articleImg) {
      // Transform the press photo inside a branded studio editorial frame rather than bare raw crop
      const backdropGrad = ctx.createLinearGradient(x, y, x + w, y + h);
      backdropGrad.addColorStop(0, '#090d16');
      backdropGrad.addColorStop(1, '#1e1b4b');
      ctx.fillStyle = backdropGrad;
      ctx.fillRect(x, y, w, h);

      const framePadX = Math.round(w * 0.065);
      const framePadTop = Math.max(150, Math.round(h * 0.14));
      // Reserve room below the frame so the caption strip never collides with
      // the scrolling ticker underneath the stage.
      const framePadBot = Math.max(140, Math.round(h * 0.14)) + bottomReserve;
      const fw = Math.max(120, w - framePadX * 2);
      const fh = Math.max(120, h - framePadTop - framePadBot);
      const fx = x + framePadX;
      const fy = y + framePadTop;

      const easedCut = 1 - Math.pow(1 - cut.localProgress, 2.0);
      const zoom = 1.03 + easedCut * 0.11;
      const panX = (cut.localProgress - 0.5) * 26;
      const panY = Math.sin(cut.localProgress * Math.PI) * 18;

      // The frame settles into place when the cut lands, so a slide change
      // reads as a motion beat rather than a hard cut.
      const enter = this.easeOutBack(Math.min(1, cut.localProgress * 3.4));
      const frameScale = 0.955 + 0.045 * enter;
      const frameOffsetY = (1 - enter) * 26;

      ctx.save();
      ctx.translate(fx + fw / 2, fy + fh / 2 + frameOffsetY);
      ctx.scale(frameScale, frameScale);
      ctx.translate(-(fx + fw / 2), -(fy + fh / 2));
      ctx.beginPath();
      ctx.roundRect(fx, fy, fw, fh, 22);
      ctx.clip();
      this.drawZoomedImage(ctx, articleImg, fx, fy, fw, fh, zoom, panY, panX);
      this.drawLightSweep(ctx, fx, fy, fw, fh, cut.localProgress);
      ctx.restore();

      ctx.strokeStyle = strapAccent || '#f59e0b';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.roundRect(fx, fy, fw, fh, 22);
      ctx.stroke();

      // Context caption strip beneath framed photo. Shows the full spoken
      // sentence (one per slide) and slides each line in with a short stagger.
      const caption =
        cut.slideText ||
        (pacing?.keyPoints && pacing.keyPoints[0]) ||
        `${brandText} • ${displayCategory}`;
      const capX = fx;
      const capW = fw;
      const capY = fy + fh + 12;
      let capFont = isEnglish ? 21 : 23;
      let capLines: string[] = [];
      for (let attempt = 0; attempt < 5; attempt++) {
        ctx.font = isEnglish
          ? `${capFont}px "RobotoBold", sans-serif`
          : `bold ${capFont}px "Hind Siliguri", "Roboto", sans-serif`;
        capLines = this.wrapText(ctx, caption, capW - 40);
        if (capLines.length <= 3) break;
        capFont = Math.max(15, Math.round(capFont * 0.88));
      }
      capLines = capLines.slice(0, 3);

      const capLineH = Math.round(capFont * 1.25);
      const capH = 14 + capLines.length * capLineH + 14;
      const capEnter = this.easeOutCubic(cut.localProgress * 3.2);
      const animatedCapY = capY + (1 - capEnter) * 18;

      ctx.save();
      ctx.globalAlpha = 0.3 + capEnter * 0.7;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
      ctx.beginPath();
      ctx.roundRect(capX, animatedCapY, capW, capH, 14);
      ctx.fill();
      ctx.strokeStyle = strapAccent || '#f59e0b';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const captionStagger = 0.12;
      const captionDuration = 0.45;
      const lineAlpha = (i: number) => this.easeOutCubic((cut.localProgress - i * captionStagger) / captionDuration);
      const lineOffset = (i: number) => (1 - this.easeOutCubic((cut.localProgress - i * captionStagger) / captionDuration)) * 12;

      // The sentence itself, revealed word by word with an accent sweep that
      // travels with the narration instead of flashing on at once.
      const sweepReveal = this.clamp01((cut.localProgress - 0.1) / 0.7);
      this.drawWordRevealLines(
        ctx,
        capLines,
        capX + capW / 2,
        animatedCapY + 14 + capLineH * 0.5,
        capLineH,
        isEnglish ? `${capFont}px "RobotoBold", sans-serif` : `bold ${capFont}px "Hind Siliguri", "Roboto", sans-serif`,
        capFont,
        '#f8fafc',
        strapAccent || '#f59e0b',
        sweepReveal,
        'center',
        0,
        (i) => capLineH * i + lineOffset(i),
        lineAlpha,
        cut.wordTimings,
        cut.elapsedSec
      );
      ctx.restore();
    } else if (cut.showNumberCard) {
      this.drawNumberCard(
        ctx,
        x,
        y,
        w,
        h,
        cut.localProgress,
        cut.numberValue || '',
        cut.numberLabel || '',
        cut.place || '',
        isEnglish,
        displayCategory,
        strapBg,
        strapAccent
      );
      this.drawNarrationCaptionStrip(
        ctx, x, y, w, h, cut.slideText, cut.localProgress, isEnglish,
        displayCategory, strapBg, strapAccent, captionBottomLimit, cut.wordTimings, cut.elapsedSec
      );
    } else if (cut.showQuoteCard) {
      this.drawQuoteCard(
        ctx,
        x,
        y,
        w,
        h,
        cut.localProgress,
        cut.quoteText || '',
        cut.quoteSpeaker || '',
        cut.quoteRole || '',
        isEnglish,
        displayCategory,
        strapBg,
        strapAccent
      );
      this.drawNarrationCaptionStrip(
        ctx, x, y, w, h, cut.slideText, cut.localProgress, isEnglish,
        displayCategory, strapBg, strapAccent, captionBottomLimit, cut.wordTimings, cut.elapsedSec
      );
    } else if (cut.showClosingCard) {
      this.drawClosingCard(
        ctx,
        x,
        y,
        w,
        h,
        cut.localProgress,
        cut.slideText,
        brandText,
        isEnglish,
        displayCategory,
        strapBg,
        strapAccent,
        pacing?.sourceCredit
      );
    } else if (cut.showGraphicCard) {
      this.drawEditorialGraphicCard(
        ctx,
        x,
        y,
        w,
        h,
        cut.localProgress,
        cut.graphicMode,
        cut.graphicVariant,
        isEnglish,
        brandText,
        displayCategory,
        strapBg,
        strapAccent,
        pacing?.keyPoints || [],
        pacing?.subjects || []
      );
      this.drawNarrationCaptionStrip(
        ctx,
        x,
        y,
        w,
        h,
        cut.slideText,
        cut.localProgress,
        isEnglish,
        displayCategory,
        strapBg,
        strapAccent,
        captionBottomLimit,
        cut.wordTimings,
        cut.elapsedSec
      );
    } else if (cut.showSlide) {
      this.drawSlideCard(
        ctx,
        x,
        y,
        w,
        h,
        cut.localProgress,
        cut.slideText,
        isEnglish,
        brandText,
        displayCategory,
        strapBg,
        strapAccent,
        cut.wordTimings,
        cut.elapsedSec
      );
    }

    // Hook text: burned over the first cut when it is the photo, visible from
    // frame 0, so the opening frame carries a scroll-stopping line. On a text
    // slide the sentence itself is already the hero, so no overlay is needed.
    if (cut.cutIdx === 0 && cut.showArticlePhoto && pacing?.hook) {
      this.drawHookOverlay(
        ctx,
        x,
        y,
        w,
        h,
        pacing.hook,
        cut.localProgress,
        isEnglish,
        strapAccent || '#f59e0b'
      );
    }
    ctx.restore();
  }

  /**
   * Big bold hook line over the top of the stage. Rendered from frame 0 (no
   * fade-in delay) with a small settle, over a dark scrim so it stays legible
   * on any photo.
   */
  private drawHookOverlay(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    hook: string,
    localProgress: number,
    isEnglish: boolean,
    accent: string
  ): void {
    const text = String(hook || '').replace(/\s+/g, ' ').trim();
    if (!text) return;

    const maxW = w * 0.84;
    const centerX = x + w / 2;
    const topY = Math.max(y + 30, 170);

    // Shrink until the hook fits in at most 2 lines.
    let fontPx = isEnglish ? 54 : 56;
    let lines: string[] = [];
    const maxLines = 2;
    for (let attempt = 0; attempt < 6; attempt++) {
      ctx.font = isEnglish ? `${fontPx}px "RobotoBold", sans-serif` : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
      lines = this.wrapText(ctx, text, maxW);
      if (lines.length <= maxLines) break;
      fontPx = Math.max(30, Math.round(fontPx * 0.86));
    }
    lines = lines.slice(0, maxLines);

    const lineH = Math.round(fontPx * (isEnglish ? 1.18 : 1.3));
    const blockH = lines.length * lineH;

    // Scrim behind the hook so white text reads on any photo.
    const scrimH = blockH + 150;
    const scrim = ctx.createLinearGradient(0, topY - 40, 0, topY + scrimH);
    scrim.addColorStop(0, 'rgba(2, 6, 16, 0.82)');
    scrim.addColorStop(0.7, 'rgba(2, 6, 16, 0.55)');
    scrim.addColorStop(1, 'rgba(2, 6, 16, 0)');
    ctx.save();
    ctx.fillStyle = scrim;
    ctx.fillRect(x, topY - 40, w, scrimH);

    // Quick settle so frame 0 is already fully readable.
    const settle = this.easeOutCubic(Math.min(1, localProgress * 16));
    const scale = 1.05 - 0.05 * settle;

    ctx.translate(centerX, topY + blockH / 2);
    ctx.scale(scale, scale);
    ctx.translate(-centerX, -(topY + blockH / 2));

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = isEnglish ? `${fontPx}px "RobotoBold", sans-serif` : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 4;

    lines.forEach((line, i) => {
      const ly = topY + lineH * (i + 0.5);
      ctx.strokeStyle = 'rgba(2, 6, 16, 0.92)';
      ctx.lineWidth = Math.max(8, Math.round(fontPx * 0.16));
      ctx.strokeText(line, centerX, ly);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(line, centerX, ly);
    });
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    // Accent bar that grows under the hook.
    const barW = Math.min(180, maxW * 0.4) * this.easeOutCubic(Math.min(1, localProgress * 10 + 0.35));
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.roundRect(centerX - barW / 2, topY + blockH + 14, barW, 7, 4);
    ctx.fill();
    ctx.restore();
  }

  /**
   * Measure real sentence boundaries from the synthesized voiceover using
   * ffmpeg silencedetect + DP alignment against expected cue proportions.
   */
  private detectSentenceBoundaries(
    voiceFile: string,
    cues: string[],
    voiceDurationSecs: number,
    isEnglish: boolean
  ): number[] | null {
    if (cues.length <= 1 || !voiceDurationSecs || !ffmpegPath) return null;
    try {
      const res = spawnSync(
        ffmpegPath,
        ['-hide_banner', '-nostats', '-i', voiceFile, '-af', 'silencedetect=noise=-35dB:d=0.08', '-f', 'null', '-'],
        { encoding: 'utf8', timeout: 8000 }
      );
      const silences = parseSilenceDetectLog(String(res.stderr || ''));
      return alignSilenceBoundaries(silences, cues, voiceDurationSecs, isEnglish);
    } catch {
      return null;
    }
  }

  /** Cubic ease-out on a clamped 0..1 progress. */
  private easeOutCubic(progress: number): number {
    const p = Math.min(1, Math.max(0, progress));
    return 1 - Math.pow(1 - p, 3);
  }

  /** Clamp any number into the 0..1 range. */
  private clamp01(value: number): number {
    return Math.min(1, Math.max(0, value));
  }

  /** Ease-out with a small overshoot, used for elements that should "pop" in. */
  private easeOutBack(progress: number, overshoot = 1.4): number {
    const p = this.clamp01(progress);
    const c3 = overshoot + 1;
    const shifted = p - 1;
    return 1 + c3 * shifted * shifted * shifted + overshoot * shifted * shifted;
  }

  /**
   * Drifting studio ambience: two soft radial glows that move on independent
   * sine paths so the background never feels frozen.
   */
  private drawAmbientOrbs(
    ctx: any,
    x: number,
    y: number,
    width: number,
    height: number,
    f: number,
    colorA: string,
    colorB: string,
    alpha: number = 1
  ): void {
    ctx.save();
    const t = f / 24;

    const orb1X = x + width * 0.78 + Math.sin(t * 0.6) * width * 0.08;
    const orb1Y = y + height * 0.36 + Math.cos(t * 0.45) * height * 0.05;
    const orb1 = ctx.createRadialGradient(orb1X, orb1Y, 0, orb1X, orb1Y, width * 0.55);
    orb1.addColorStop(0, colorA);
    orb1.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = alpha;
    ctx.fillStyle = orb1;
    ctx.fillRect(x, y, width, height);

    const orb2X = x + width * 0.18 + Math.cos(t * 0.5) * width * 0.09;
    const orb2Y = y + height * 0.72 + Math.sin(t * 0.35) * height * 0.04;
    const orb2 = ctx.createRadialGradient(orb2X, orb2Y, 0, orb2X, orb2Y, width * 0.5);
    orb2.addColorStop(0, colorB);
    orb2.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = orb2;
    ctx.fillRect(x, y, width, height);

    ctx.restore();
  }

  /**
   * Slow bokeh dust over a stage. Keeps flat areas alive without competing
   * with the headline typography.
   */
  private drawBokehField(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    f: number,
    color: string,
    count: number = 12
  ): void {
    ctx.save();
    ctx.fillStyle = color;
    const t = f / 24;
    for (let i = 0; i < count; i++) {
      const seed = i * 1.618;
      const drift = Math.sin(t * (0.12 + (i % 5) * 0.03) + seed) * 26;
      const rise = ((t * (8 + (i % 4) * 4) + i * 90) % (h + 80)) - 40;
      const px = x + ((i * 137.5) % w) + drift;
      const py = y + h - rise;
      const r = 3 + ((i * 7) % 9);
      ctx.globalAlpha = 0.1 + ((i % 4) * 0.04);
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /**
   * A light sweep that crosses a stage when a new cut lands. Gives every slide
   * change a deliberate motion beat instead of a hard jump cut.
   */
  private drawLightSweep(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    localProgress: number,
    color: string = 'rgba(255,255,255,'
  ): void {
    const p = this.clamp01(localProgress / 0.42);
    if (p <= 0 || p >= 1) return;
    const sweepX = x - w * 0.25 + p * w * 1.5;
    const strength = Math.sin(p * Math.PI) * 0.5;
    const grad = ctx.createLinearGradient(sweepX - 150, y, sweepX + 150, y);
    grad.addColorStop(0, `${color}0)`);
    grad.addColorStop(0.5, `${color}${strength.toFixed(3)})`);
    grad.addColorStop(1, `${color}0)`);
    ctx.save();
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, w, h);
    ctx.restore();
  }

  /**
   * Word-by-word reveal with an accent-coloured sweep, the "karaoke" treatment
   * used on captions and headlines. `reveal` is 0..1 across the whole block.
   */
  private drawWordRevealLines(
    ctx: any,
    lines: string[],
    centerX: number,
    startY: number,
    lineHeight: number,
    font: string,
    fontSize: number,
    baseColor: string,
    accentColor: string,
    reveal: number,
    align: 'center' | 'left' = 'center',
    leftX: number = 0,
    lineOffset: (index: number) => number = () => 0,
    lineAlpha: (index: number) => number = () => 1,
    wordTimings?: WordTiming[],
    elapsedSec?: number
  ): void {
    const split = lines.map((l) => l.split(/\s+/).filter(Boolean));
    const totalWords = split.reduce((sum, words) => sum + words.length, 0);
    if (totalWords === 0) return;

    ctx.save();
    ctx.font = font;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    const spaceWidth = ctx.measureText(' ').width;
    const wordReveals = computeWordRevealProgress(totalWords, reveal, wordTimings, elapsedSec);
    let globalWord = 0;

    for (let lineIdx = 0; lineIdx < split.length; lineIdx++) {
      const words = split[lineIdx];
      if (words.length === 0) continue;
      const widths = words.map((w) => ctx.measureText(w).width);
      const lineWidth = widths.reduce((a, b) => a + b, 0) + spaceWidth * (words.length - 1);
      let x = align === 'center' ? centerX - lineWidth / 2 : leftX;
      const y = startY + lineIdx * lineHeight + lineOffset(lineIdx);
      const alpha = this.clamp01(lineAlpha(lineIdx));
      if (alpha <= 0) {
        globalWord += words.length;
        continue;
      }

      for (let wIdx = 0; wIdx < words.length; wIdx++) {
        const word = words[wIdx];
        const wordWidth = widths[wIdx];
        const wordProgress = wordReveals[globalWord] ?? 0;
        globalWord++;

        // The word currently being spoken pops very slightly.
        const pop = wordProgress > 0 && wordProgress < 1 ? 1 + 0.06 * Math.sin(wordProgress * Math.PI) : 1;

        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.translate(x + wordWidth / 2, y);
        if (pop !== 1) ctx.scale(pop, pop);
        ctx.fillStyle = baseColor;
        ctx.fillText(word, -wordWidth / 2, 0);

        if (wordProgress > 0) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(-wordWidth / 2, -fontSize, wordWidth * wordProgress, fontSize * 2);
          ctx.clip();
          ctx.fillStyle = accentColor;
          ctx.fillText(word, -wordWidth / 2, 0);
          ctx.restore();
        }
        ctx.restore();

        x += wordWidth + spaceWidth;
      }
    }
    ctx.restore();
  }

  /**
   * Segmented progress rail with a glowing playhead and one tick per spoken
   * sentence, so the viewer can see which line is being narrated.
   */
  private drawCueProgressRail(
    ctx: any,
    x: number,
    y: number,
    w: number,
    progress: number,
    cutIdx: number,
    numCues: number,
    accent: string,
    baseColor: string = 'rgba(255,255,255,0.22)'
  ): void {
    const h = 8;
    const p = this.clamp01(progress);

    ctx.save();
    ctx.fillStyle = baseColor;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 4);
    ctx.fill();

    const filled = w * p;
    const grad = ctx.createLinearGradient(x, y, x + w, y);
    grad.addColorStop(0, accent);
    grad.addColorStop(1, '#ffffff');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(x, y, Math.max(h, filled), h, 4);
    ctx.fill();

    // Per-cue ticks
    const cues = Math.max(1, numCues);
    for (let i = 1; i < cues; i++) {
      const tx = x + (w * i) / cues;
      ctx.fillStyle = 'rgba(9, 13, 22, 0.85)';
      ctx.fillRect(tx - 1, y - 2, 2, h + 4);
    }

    // Glowing playhead
    ctx.shadowColor = accent;
    ctx.shadowBlur = 14;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(x + filled, y + h / 2, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    // Current cue marker
    if (numCues > 1) {
      const cueX = x + (w * (cutIdx + 0.5)) / numCues;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(cueX, y + h / 2, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /**
   * Caption strip under graphic cards. Shows the whole spoken sentence, sized to
   * fit, and slides each line in with a short stagger so the caption reads as
   * motion rather than appearing as a block.
   */
  private drawNarrationCaptionStrip(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    text: string,
    localProgress: number,
    isEnglish: boolean,
    displayCategory: string,
    strapBg: string,
    strapAccent: string,
    bottomLimit?: number,
    wordTimings?: WordTiming[],
    elapsedSec?: number
  ): void {
    if (!text) return;

    const stripX = x + w * 0.07;
    const stripW = w * 0.86;
    const innerW = stripW - 44;
    const cap = truncateGraphemes(text, 160);

    // Shrink the font until the full sentence fits in three lines.
    const baseFont = isEnglish ? 20 : 22;
    let fontPx = baseFont;
    let lines: string[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      ctx.font = isEnglish
        ? `${fontPx}px "RobotoBold", sans-serif`
        : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
      lines = this.wrapText(ctx, cap, innerW);
      if (lines.length <= 3) break;
      fontPx = Math.max(14, Math.round(fontPx * 0.88));
    }
    lines = lines.slice(0, 3);

    const lineH = Math.round(fontPx * 1.32);
    const labelH = 24;
    const padTop = 12;
    const padBottom = 14;
    const stripH = padTop + labelH + lines.length * lineH + padBottom;

    // Container slides up into place, then settles. The strip is kept clear of
    // the scrolling ticker that runs beneath the stage.
    const enter = this.easeOutCubic(localProgress * 3.2);
    const naturalY = y + h * 0.94 - stripH;
    const stripY = (bottomLimit ? Math.min(naturalY, bottomLimit - stripH) : naturalY) + (1 - enter) * 28;

    ctx.save();
    ctx.globalAlpha = 0.25 + enter * 0.75;
    ctx.fillStyle = strapBg || 'rgba(15, 23, 42, 0.9)';
    ctx.beginPath();
    ctx.roundRect(stripX, stripY, stripW, stripH, 16);
    ctx.fill();
    ctx.strokeStyle = strapAccent || '#f59e0b';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Accent rail grows down the left edge as the strip enters.
    ctx.fillStyle = strapAccent || '#f59e0b';
    ctx.beginPath();
    ctx.roundRect(stripX + 2, stripY + 8, 5, (stripH - 16) * enter, 3);
    ctx.fill();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    // Category label fades in first.
    const labelProgress = this.easeOutCubic(localProgress * 4);
    ctx.globalAlpha = labelProgress;
    ctx.fillStyle = strapAccent || '#f59e0b';
    ctx.font = isEnglish ? '15px "RobotoBold", sans-serif' : 'bold 17px "Hind Siliguri", "Roboto", sans-serif';
    ctx.fillText(displayCategory.toUpperCase(), stripX + 22, stripY + padTop - 2);

    // Body lines: each one slides up + in, staggered so they cascade, while an
    // accent sweep travels word by word across the sentence as it is spoken.
    ctx.fillStyle = '#f8fafc';
    const bodyFont = isEnglish
      ? `${fontPx}px "RobotoBold", sans-serif`
      : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.font = bodyFont;
    const stagger = 0.12;
    const lineDur = 0.45;
    const lineAlpha = (i: number) => this.easeOutCubic((localProgress - i * stagger) / lineDur);
    const lineOffset = (i: number) => (1 - this.easeOutCubic((localProgress - i * stagger) / lineDur)) * 14;
    const reveal = this.clamp01((localProgress - 0.08) / 0.78);

    this.drawWordRevealLines(
      ctx,
      lines,
      0,
      stripY + padTop + labelH + Math.round(fontPx * 0.5),
      lineH,
      bodyFont,
      fontPx,
      '#f8fafc',
      strapAccent || '#f59e0b',
      reveal,
      'left',
      stripX + 22 + (1 - lineAlpha(0)) * 26,
      lineOffset,
      lineAlpha,
      wordTimings,
      elapsedSec
    );

    ctx.restore();
  }

  /** Shared studio plate for the visual-story cards. */
  private drawVisualCardBase(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    localProgress: number,
    accent: string,
    displayCategory: string,
    isEnglish: boolean
  ): void {
    const grad = ctx.createLinearGradient(x, y, x, y + h);
    grad.addColorStop(0, '#0b1220');
    grad.addColorStop(0.55, '#141a33');
    grad.addColorStop(1, '#1b1533');
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, w, h);

    this.drawAmbientOrbs(
      ctx, x, y, w, h, Math.round(localProgress * 24),
      'rgba(99, 102, 241, 0.22)', 'rgba(236, 72, 153, 0.14)', 0.9
    );
    this.drawBokehField(ctx, x, y, w, h, Math.round(localProgress * 24), 'rgba(226, 232, 240, 0.9)', 9);
    this.drawLightSweep(ctx, x, y, w, h, localProgress);

    const ease = this.easeOutCubic(localProgress * 2.5);
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.roundRect(x + w * 0.09, y + h * 0.14, Math.min(96, w * 0.2) * ease, 8, 4);
    ctx.fill();
    ctx.save();
    ctx.globalAlpha = this.easeOutCubic(localProgress * 3.5);
    ctx.fillStyle = 'rgba(248, 250, 252, 0.62)';
    ctx.font = isEnglish
      ? '19px "RobotoBold", sans-serif'
      : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(String(displayCategory || '').toUpperCase(), x + w * 0.09, y + h * 0.14 + 18);
    ctx.restore();
  }

  /** One huge number + label: the most shareable element in a news reel. */
  private drawNumberCard(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    localProgress: number,
    value: string,
    label: string,
    place: string,
    isEnglish: boolean,
    displayCategory: string,
    strapBg: string,
    accent: string
  ): void {
    this.drawVisualCardBase(ctx, x, y, w, h, localProgress, accent, displayCategory, isEnglish);
    const centerX = x + w / 2;

    let valueFont = Math.round(w * (isEnglish ? 0.27 : 0.23));
    ctx.font = isEnglish
      ? `${valueFont}px "RobotoBold", sans-serif`
      : `bold ${valueFont}px "Hind Siliguri", "Roboto", sans-serif`;
    while (ctx.measureText(value).width > w * 0.8 && valueFont > 60) {
      valueFont -= 6;
      ctx.font = isEnglish
        ? `${valueFont}px "RobotoBold", sans-serif`
        : `bold ${valueFont}px "Hind Siliguri", "Roboto", sans-serif`;
    }

    const pop = this.easeOutBack(Math.min(1, localProgress * 3.2));
    ctx.save();
    ctx.translate(centerX, y + h * 0.42);
    ctx.scale(0.9 + 0.1 * pop, 0.9 + 0.1 * pop);
    ctx.globalAlpha = this.clamp01(localProgress * 4);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = accent;
    ctx.font = isEnglish
      ? `${valueFont}px "RobotoBold", sans-serif`
      : `bold ${valueFont}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.fillText(value, 0, 0);
    ctx.restore();

    if (label) {
      ctx.save();
      ctx.globalAlpha = this.easeOutCubic((localProgress - 0.12) / 0.4);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#f8fafc';
      ctx.font = isEnglish
        ? '38px "RobotoBold", sans-serif'
        : 'bold 42px "Hind Siliguri", "Roboto", sans-serif';
      ctx.fillText(label, centerX, y + h * 0.62);
      ctx.restore();
    }

    if (place) {
      ctx.save();
      ctx.globalAlpha = this.easeOutCubic((localProgress - 0.2) / 0.4);
      ctx.font = isEnglish
        ? '24px "Roboto", sans-serif'
        : 'bold 26px "Hind Siliguri", "Roboto", sans-serif';
      const chipW = ctx.measureText(place).width + 42;
      ctx.fillStyle = 'rgba(2, 6, 16, 0.6)';
      ctx.beginPath();
      ctx.roundRect(centerX - chipW / 2, y + h * 0.7, chipW, 46, 23);
      ctx.fill();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(place, centerX, y + h * 0.7 + 23);
      ctx.restore();
    }
  }

  /** Verbatim quote with speaker and role — the human face of the story. */
  private drawQuoteCard(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    localProgress: number,
    quote: string,
    speaker: string,
    role: string,
    isEnglish: boolean,
    displayCategory: string,
    strapBg: string,
    accent: string
  ): void {
    this.drawVisualCardBase(ctx, x, y, w, h, localProgress, accent, displayCategory, isEnglish);
    const wrapX = x + w * 0.1;
    const wrapW = w * 0.8;

    ctx.save();
    ctx.globalAlpha = this.easeOutCubic(localProgress * 3);
    ctx.fillStyle = accent;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = isEnglish ? '150px "RobotoBold", sans-serif' : '150px "Hind Siliguri", "Roboto", sans-serif';
    ctx.fillText('“', wrapX, y + h * 0.17);

    let fontPx = Math.round(w * (isEnglish ? 0.062 : 0.068));
    let lines: string[] = [];
    ctx.font = isEnglish
      ? `${fontPx}px "RobotoBold", sans-serif`
      : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
    lines = this.wrapText(ctx, quote, wrapW);
    while (lines.length > 3 && fontPx > 38) {
      fontPx -= 4;
      ctx.font = isEnglish
        ? `${fontPx}px "RobotoBold", sans-serif`
        : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
      lines = this.wrapText(ctx, quote, wrapW);
    }
    lines = lines.slice(0, 3);

    const lineH = Math.round(fontPx * 1.3);
    ctx.font = isEnglish
      ? `${fontPx}px "RobotoBold", sans-serif`
      : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
    lines.forEach((line, i) => {
      const p = this.easeOutCubic((localProgress - i * 0.12) / 0.45);
      if (p <= 0) return;
      ctx.save();
      ctx.globalAlpha = p;
      ctx.fillStyle = '#f8fafc';
      ctx.textBaseline = 'middle';
      ctx.fillText(line, wrapX + (1 - p) * 22, y + h * 0.3 + lineH * (i + 0.5));
      ctx.restore();
    });

    const byline = [speaker, role].filter(Boolean).join(' • ');
    if (byline) {
      ctx.globalAlpha = this.easeOutCubic((localProgress - 0.25) / 0.4);
      ctx.fillStyle = accent;
      ctx.font = isEnglish
        ? '30px "RobotoBold", sans-serif'
        : 'bold 32px "Hind Siliguri", "Roboto", sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(byline, wrapX, y + h * 0.3 + lines.length * lineH + 26);
    }
    ctx.restore();
  }

  /** Closing brand card: takeaway, identity and a site line. */
  private drawClosingCard(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    localProgress: number,
    takeaway: string,
    brandText: string,
    isEnglish: boolean,
    displayCategory: string,
    strapBg: string,
    accent: string,
    sourceCredit?: string
  ): void {
    this.drawVisualCardBase(ctx, x, y, w, h, localProgress, accent, displayCategory, isEnglish);
    const centerX = x + w / 2;

    ctx.save();
    ctx.globalAlpha = this.easeOutCubic((localProgress - 0.1) / 0.35);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f8fafc';
    ctx.font = isEnglish
      ? '62px "RobotoBold", sans-serif'
      : 'bold 66px "Hind Siliguri", "Roboto", sans-serif';
    ctx.fillText(brandText, centerX, y + h * 0.34);

    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.roundRect(centerX - 90, y + h * 0.43, 180 * this.easeOutCubic(localProgress * 2), 7, 4);
    ctx.fill();

    if (takeaway) {
      let fontPx = Math.round(w * (isEnglish ? 0.05 : 0.055));
      ctx.font = isEnglish
        ? `${fontPx}px "RobotoBold", sans-serif`
        : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
      let lines = this.wrapText(ctx, takeaway, w * 0.8);
      while (lines.length > 3 && fontPx > 36) {
        fontPx -= 4;
        ctx.font = isEnglish
          ? `${fontPx}px "RobotoBold", sans-serif`
          : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
        lines = this.wrapText(ctx, takeaway, w * 0.8);
      }
      const lineH = Math.round(fontPx * 1.32);
      lines.slice(0, 3).forEach((line, i) => {
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(line, centerX, y + h * 0.55 + lineH * i);
      });
    }

    ctx.fillStyle = 'rgba(248, 250, 252, 0.72)';
    ctx.font = isEnglish
      ? '30px "Roboto", sans-serif'
      : 'bold 32px "Hind Siliguri", "Roboto", sans-serif';
    ctx.fillText(isEnglish ? 'trendingnews.world' : 'bdnews.site', centerX, y + h * 0.76);
    if (sourceCredit) {
      ctx.fillStyle = 'rgba(248, 250, 252, 0.62)';
      ctx.font = isEnglish
        ? '22px "Roboto", sans-serif'
        : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
      ctx.fillText(
        `${isEnglish ? 'Source' : 'সূত্র'}: ${sourceCredit}`,
        centerX,
        y + h * 0.83
      );
    }
    ctx.restore();
  }

  private drawSlideCard(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    localProgress: number,
    text: string,
    isEnglish: boolean,
    brandText: string,
    displayCategory: string,
    strapBg: string,
    strapAccent: string,
    wordTimings?: WordTiming[],
    elapsedSec?: number
  ): void {
    const c0 = '#090d16';
    const c1 = '#1e1b4b';
    const c2 = '#042f2e';
    const grad = ctx.createLinearGradient(x, y, x + w, y + h);
    grad.addColorStop(0, c0);
    grad.addColorStop(0.55, c1);
    grad.addColorStop(1, c2);
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, w, h);

    const ease = this.easeOutCubic(localProgress * 2.5);
    const slideUp = (1 - ease) * 22;

    // Drifting ambience so a text-only slide still feels alive.
    this.drawAmbientOrbs(
      ctx,
      x,
      y,
      w,
      h,
      Math.round(localProgress * 24),
      'rgba(99, 102, 241, 0.20)',
      'rgba(16, 185, 129, 0.16)',
      0.9
    );
    this.drawBokehField(ctx, x, y, w, h, Math.round(localProgress * 24), 'rgba(226, 232, 240, 0.9)', 10);

    // Accent bar + category strap
    ctx.fillStyle = strapAccent || '#f59e0b';
    ctx.fillRect(x + w * 0.08, y + h * 0.22, Math.min(72, w * 0.18) * ease, 8);
    ctx.save();
    ctx.globalAlpha = this.easeOutCubic(localProgress * 3.5);
    ctx.fillStyle = 'rgba(248, 250, 252, 0.55)';
    ctx.font = isEnglish ? '20px "RobotoBold", sans-serif' : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(displayCategory.toUpperCase(), x + w * 0.08, y + h * 0.22 + 18);
    ctx.restore();

    // Slide body text. A full sentence can run long, so shrink the font until it
    // fits the available lines instead of clipping the end of the sentence.
    const body = text || brandText;
    const wrapX = x + w * 0.08;
    const wrapW = w * 0.84;
    const lineH = Math.round(h * 0.062);
    const maxLines = 4;

    const baseFont = isEnglish ? Math.round(w * 0.045) : Math.round(w * 0.05);
    let fontPx = baseFont;
    let wrapped: string[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      ctx.font = isEnglish
        ? `${fontPx}px "RobotoBold", sans-serif`
        : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`;
      wrapped = this.wrapText(ctx, body, wrapW - 26);
      if (wrapped.length <= maxLines) break;
      fontPx = Math.max(Math.round(baseFont * 0.6), Math.round(fontPx * 0.9));
    }
    wrapped = wrapped.slice(0, maxLines);

    // Centre the text block in the card so a one-line sentence sits in the
    // optical middle instead of floating high under the category label.
    const regionTop = y + h * 0.3;
    const regionBottom = y + h * 0.8;
    const startY =
      regionTop + Math.max(0, (regionBottom - regionTop - wrapped.length * lineH) / 2) + slideUp;

    ctx.fillStyle = '#f8fafc';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    // Each line slides up-and-in on its own short delay, so a multi-line
    // sentence cascades instead of snapping into place as one block. On top of
    // that, an accent sweep travels word by word as the line is spoken.
    const stagger = 0.13;
    const lineDur = 0.45;
    const lineAlpha = (i: number) => this.easeOutCubic((localProgress - i * stagger) / lineDur);
    const lineOffset = (i: number) => (1 - this.easeOutCubic((localProgress - i * stagger) / lineDur)) * 26;
    const reveal = this.clamp01((localProgress - 0.08) / 0.78);

    this.drawWordRevealLines(
      ctx,
      wrapped,
      0,
      startY + Math.round(fontPx * 0.5),
      lineH,
      isEnglish ? `${fontPx}px "RobotoBold", sans-serif` : `bold ${fontPx}px "Hind Siliguri", "Roboto", sans-serif`,
      fontPx,
      '#f8fafc',
      strapAccent || '#f59e0b',
      reveal,
      'left',
      wrapX + (1 - ease) * 34,
      lineOffset,
      lineAlpha,
      wordTimings,
      elapsedSec
    );

    // Markers that pop in beside each line, giving the slide a structured,
    // interactive rhythm rather than a plain paragraph.
    wrapped.forEach((_line, i) => {
      const p = this.easeOutBack((localProgress - i * stagger) / lineDur);
      if (p <= 0) return;
      const dotY = startY + i * lineH + lineOffset(i) + fontPx * 0.5;
      const dotX = wrapX - 18;
      ctx.save();
      ctx.globalAlpha = this.clamp01(p);
      ctx.fillStyle = strapAccent || '#f59e0b';
      ctx.beginPath();
      ctx.roundRect(dotX, dotY - 4, 8 * p, 8 * p, 4);
      ctx.fill();
      ctx.restore();
    });

    // Underline that draws itself under the block.
    const underlineW = wrapW * this.easeOutCubic(Math.min(1, localProgress * 1.6));
    ctx.save();
    ctx.globalAlpha = 0.85;
    ctx.fillStyle = strapAccent || '#f59e0b';
    ctx.beginPath();
    ctx.roundRect(wrapX, startY + wrapped.length * lineH + 6, underlineW, 4, 2);
    ctx.fill();
    ctx.restore();

    // Brand footer
    ctx.fillStyle = strapBg || 'rgba(15, 23, 42, 0.6)';
    ctx.fillRect(x, y + h * 0.82, w, h * 0.1);
    ctx.fillStyle = '#f8fafc';
    ctx.font = isEnglish ? `${Math.round(w * 0.028)}px "RobotoBold", sans-serif` : `bold ${Math.round(w * 0.032)}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(brandText, x + w * 0.08, y + h * 0.87);
  }

  private drawEditorialGraphicCard(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    localProgress: number,
    graphicMode: GraphicCardMode,
    variant: number,
    isEnglish: boolean,
    brandText: string,
    displayCategory: string,
    strapBg: string,
    strapAccent: string,
    keyPoints: string[],
    subjects: StorySubject[]
  ): void {
    const palettes = [
      ['#b91c1c', '#7f1d1d', '#450a0a'],
      ['#dc2626', '#b91c1c', '#7f1d1d'],
      ['#7f1d1d', '#450a0a', '#b91c1c'],
    ];
    const [c0, c1, c2] = palettes[variant % palettes.length];
    const grad = ctx.createLinearGradient(x, y, x + w, y + h);
    grad.addColorStop(0, c0);
    grad.addColorStop(0.55, c1);
    grad.addColorStop(1, c2);
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, w, h);

    // Subtle geometric accent lines
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.lineWidth = 2;
    for (let i = 0; i < 4; i++) {
      const lx = x + w * (0.2 + i * 0.2);
      ctx.beginPath();
      ctx.moveTo(lx, y);
      ctx.lineTo(lx - 120, y + h);
      ctx.stroke();
    }

    // Drifting ambience + an entry sweep so graphic cuts also feel alive.
    this.drawAmbientOrbs(
      ctx,
      x,
      y,
      w,
      h,
      Math.round(localProgress * 24),
      'rgba(255, 255, 255, 0.10)',
      'rgba(0, 0, 0, 0.16)',
      0.9
    );
    this.drawLightSweep(ctx, x, y, w, h, localProgress);

    const ease = 1 - Math.pow(1 - Math.min(1, localProgress * 2.5), 3);
    const slideUp = (1 - ease) * 22;

    if (graphicMode === 'subject_spotlight' && subjects.length > 0) {
      this.drawSubjectSpotlightGraphic(ctx, x, y, w, h, ease, slideUp, isEnglish, displayCategory, strapBg, strapAccent, subjects);
      return;
    }

    this.drawEditorialPullQuoteGraphic(
      ctx,
      x,
      y,
      w,
      h,
      slideUp,
      isEnglish,
      brandText,
      displayCategory,
      strapBg,
      strapAccent,
      keyPoints
    );
  }

  private drawSubjectSpotlightGraphic(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    _ease: number,
    slideUp: number,
    isEnglish: boolean,
    displayCategory: string,
    strapBg: string,
    strapAccent: string,
    subjects: StorySubject[]
  ): void {
    const headerTag = isEnglish ? `${displayCategory} • KEY PEOPLE & ROLES` : `${displayCategory} • মূল ব্যক্তিত্ব ও ভূমিকা`;
    ctx.font = isEnglish ? '24px "RobotoBold", sans-serif' : 'bold 26px "Hind Siliguri", "Roboto", sans-serif';
    const tagW = Math.min(w - 100, ctx.measureText(headerTag).width + 44);
    const tagY = y + h * 0.22 + slideUp;
    ctx.fillStyle = strapBg || '#2563eb';
    ctx.beginPath();
    ctx.roundRect(x + (w - tagW) / 2, tagY, tagW, 46, 23);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(headerTag, x + w / 2, tagY + 23);

    const shown = subjects.slice(0, 3);
    const cardW = w - 150;
    const rowH = 98;
    const startY = y + h * 0.37 + slideUp;
    shown.forEach((subj, idx) => {
      const cy = startY + idx * (rowH + 22);
      const cx = x + 75;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.09)';
      ctx.beginPath();
      ctx.roundRect(cx, cy, cardW, rowH, 18);
      ctx.fill();
      ctx.strokeStyle = idx === 0 ? strapAccent || '#f59e0b' : 'rgba(255, 255, 255, 0.2)';
      ctx.lineWidth = 2;
      ctx.stroke();

      // Monogram circle
      const orbX = cx + 52;
      const orbY = cy + rowH / 2;
      ctx.fillStyle = strapBg || '#2563eb';
      ctx.beginPath();
      ctx.arc(orbX, orbY, 30, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = isEnglish ? '26px "RobotoBold", sans-serif' : 'bold 28px "Hind Siliguri", "Roboto", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(firstGrapheme(subj.name).toUpperCase(), orbX, orbY);

      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffffff';
      ctx.font = isEnglish ? '28px "RobotoBold", sans-serif' : 'bold 30px "Hind Siliguri", "Roboto", sans-serif';
      ctx.fillText(truncateGraphemes(subj.name, 34), cx + 102, cy + 34);

      ctx.fillStyle = strapAccent || '#fbbf24';
      ctx.font = isEnglish ? '600 22px "Roboto", sans-serif' : 'bold 23px "Hind Siliguri", "Roboto", sans-serif';
      ctx.fillText(truncateGraphemes(subj.role, 36), cx + 102, cy + 68);
      ctx.textAlign = 'center';
    });
  }

  private drawEditorialPullQuoteGraphic(
    ctx: any,
    x: number,
    y: number,
    w: number,
    h: number,
    slideUp: number,
    isEnglish: boolean,
    brandText: string,
    displayCategory: string,
    strapBg: string,
    strapAccent: string,
    keyPoints: string[]
  ): void {
    const headerTag = isEnglish ? `${displayCategory} • EDITORIAL TAKEAWAY` : `${displayCategory} • সম্পাদকীয় সারসংক্ষেপ`;
    ctx.font = isEnglish ? '24px "RobotoBold", sans-serif' : 'bold 26px "Hind Siliguri", "Roboto", sans-serif';
    const tagW = Math.min(w - 100, ctx.measureText(headerTag).width + 44);
    const tagY = y + h * 0.23 + slideUp;
    ctx.fillStyle = strapBg || '#2563eb';
    ctx.beginPath();
    ctx.roundRect(x + (w - tagW) / 2, tagY, tagW, 46, 23);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(headerTag, x + w / 2, tagY + 23);

    const quoteText = keyPoints[0] || `${brandText} • ${displayCategory}`;
    const qX = x + 95;
    const qY = y + h * 0.4 + slideUp;
    const qW = w - 190;

    // Vertical accent quote spine
    ctx.fillStyle = strapAccent || '#f59e0b';
    ctx.beginPath();
    ctx.roundRect(qX - 24, qY, 8, 220, 4);
    ctx.fill();

    ctx.fillStyle = '#f8fafc';
    const qFont = isEnglish ? 38 : 38;
    ctx.font = isEnglish ? `${qFont}px "RobotoBold", sans-serif` : `bold ${qFont}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const qLines = this.wrapText(ctx, `“${quoteText}”`, qW).slice(0, 4);
    qLines.forEach((ln, idx) => {
      ctx.fillText(ln, qX, qY + idx * 54);
    });
  }

  private drawEditorialCutOverlay(
    ctx: any,
    stageX: number,
    stageW: number,
    _beatTopY: number,
    calloutBottomY: number,
    strapBg: string,
    _strapAccent: string,
    progress: number,
    f: number,
    isEnglish: boolean,
    articleImg: any,
    hasVideoBg: boolean,
    pacing?: ReelPacingContext
  ): void {
    const cut = this.getActiveCutState(progress, f, articleImg, hasVideoBg, pacing);
    const keyPoints = pacing?.keyPoints || [];
    if (cut.showGraphicCard || keyPoints.length === 0 || cut.cutIdx < 1) {
      return;
    }

    const activePoint = keyPoints[(cut.cutIdx - 1) % keyPoints.length];
    const maxBoxW = Math.max(260, stageW - 260);
    ctx.save();
    ctx.font = isEnglish ? '21px "RobotoBold", sans-serif' : 'bold 23px "Hind Siliguri", "Roboto", sans-serif';
    const pointText = truncateGraphemes(activePoint, 62);
    const boxW = Math.min(maxBoxW, ctx.measureText(pointText).width + 52);
    const boxX = stageX + 26;
    const boxY = calloutBottomY - 56;

    ctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, 50, 12);
    ctx.fill();

    ctx.fillStyle = strapBg || '#dc2626';
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, 8, 50, [12, 0, 0, 12]);
    ctx.fill();

    ctx.fillStyle = '#f8fafc';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(pointText, boxX + 22, boxY + 25);
    ctx.restore();
  }

  private registerFonts(): void {
    if (this.fontsRegistered) return;

    const candidatePaths = [
      path.join(config.ASSETS_DIR, 'fonts'),
      path.join(process.cwd(), 'assets', 'fonts'),
      path.join(process.cwd(), 'public', 'assets', 'fonts'),
    ];

    const fontsDir = candidatePaths.find((p) => fs.existsSync(p));

    if (fontsDir) {
      const boldPath = path.join(fontsDir, 'HindSiliguri-Bold.ttf');
      const regularPath = path.join(fontsDir, 'HindSiliguri-Regular.ttf');
      const notoPath = path.join(fontsDir, 'NotoSansBengali-Regular.ttf');

      if (fs.existsSync(boldPath)) {
        GlobalFonts.registerFromPath(boldPath, 'Hind Siliguri');
      }
      if (fs.existsSync(regularPath)) {
        GlobalFonts.registerFromPath(regularPath, 'Hind Siliguri Regular');
      }
      if (fs.existsSync(notoPath)) {
        GlobalFonts.registerFromPath(notoPath, 'Noto Sans Bengali');
      }

      // Latin fallback bundled with the repo. Bare Linux render containers
      // often have no default sans-serif, which turned English headlines into
      // tofu boxes. Registering Roboto makes English rendering deterministic.
      const latinBoldPath = path.join(fontsDir, 'Roboto-Bold.ttf');
      const latinRegularPath = path.join(fontsDir, 'Roboto-Regular.ttf');
      // @napi-rs/canvas resolves a family to a single face and ignores the
      // `bold` keyword, so the bold file gets its own family alias.
      if (fs.existsSync(latinBoldPath)) {
        GlobalFonts.registerFromPath(latinBoldPath, 'RobotoBold');
      }
      if (fs.existsSync(latinRegularPath)) {
        GlobalFonts.registerFromPath(latinRegularPath, 'Roboto');
      }
      this.fontsRegistered = true;
    }
  }

  /**
   * Helper to wrap Bengali text within a max width
   */
  private wrapText(ctx: any, text: string, maxWidth: number): string[] {
    const words = text.split(/\s+/);
    const lines: string[] = [];
    let currentLine = '';

    for (const word of words) {
      const testLine = currentLine ? currentLine + ' ' + word : word;
      if (ctx.measureText(testLine).width > maxWidth && currentLine) {
        lines.push(currentLine);
        currentLine = word;
      } else {
        currentLine = testLine;
      }
    }
    if (currentLine) lines.push(currentLine);
    return lines;
  }

  /**
   * Helper to draw an article image with cinematic Ken Burns dynamic motion
   */
  private drawZoomedImage(
    ctx: any,
    img: any,
    x: number,
    y: number,
    w: number,
    h: number,
    zoom: number = 1.0,
    panY: number = 0,
    panX: number = 0
  ) {
    if (!img) return;
    const imgRatio = img.width / img.height;
    const frameRatio = w / h;
    let drawW: number;
    let drawH: number;

    if (imgRatio > frameRatio) {
      drawH = h * zoom;
      drawW = drawH * imgRatio;
    } else {
      drawW = w * zoom;
      drawH = drawW / imgRatio;
    }

    const drawX = x - (drawW - w) / 2 + panX;
    const drawY = y - (drawH - h) / 2 + panY;

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, drawX, drawY, drawW, drawH);
    ctx.restore();
  }

  /**
   * Generates a single static preview JPEG buffer for a specific theme
   */
  public async renderStaticPreview(input: ReelRenderInput): Promise<Buffer> {
    this.registerFonts();

    const rawTheme = input.theme || 'auto-category';
    const headline = (input.headline || '২০২৬-২৭ শিক্ষাবর্ষের মেডিক্যাল ভর্তি পরীক্ষা স্থগিত, চূড়ান্ত হয়নি নতুন সময়সূচি').trim();
    const isEnglish = Boolean(
      input.isEnglish ||
      (input.website && input.website.includes('trendingnews')) ||
      (input.pageName && input.pageName.includes('Trending')) ||
      (input.pageId === '1526917347161119') ||
      (typeof rawTheme === 'string' && rawTheme.includes('trendingnews')) ||
      isEnglishText(headline)
    );

    let category = (input.category || '').trim();
    if (isEnglish) {
      if (!category || category === 'সাধারণ' || !isEnglishText(category)) {
        category = 'BREAKING NEWS';
      } else {
        category = category.toUpperCase();
      }
    } else {
      if (!category) {
        category = 'আন্তর্জাতিক';
      }
    }

    const defaultSite = isEnglish ? 'trendingnews.world' : 'bdnews.site';
    const website = (input.website || defaultSite).replace(/^https?:\/\//, '').replace(/\/.*$/, '');

    let theme = rawTheme;
    if (!theme || theme === 'canva-studio-rotate' || theme === 'rolling' || theme === 'auto-category') {
      theme = ReelVideoRenderer.resolveRotationTheme('canva-studio-rotate');
    }

    // All Reels are 9:16 vertical format by default (required by Meta Reels, YouTube Shorts, and TikTok).
    const isExplicitlySquare = input.aspectRatio === '1:1' || Boolean(input.height && input.width && input.height === input.width && input.theme !== 'vertical-916');
    const isVertical = !isExplicitlySquare;

    // 720x1280 vertical by default (override with REEL_RESOLUTION=540p or 1080p).
    const { defaultWidth, defaultHeight } = this.getDefaultDimensions(isVertical);

    let width = input.width || defaultWidth;
    let height = input.height || defaultHeight;

    const refWidth = 1080;
    const refHeight = isVertical ? 1920 : 1080;
    const scaleX = width / refWidth;
    const scaleY = height / refHeight;

    let articleImg: any = null;
    if (input.imageUrl) {
      try {
        articleImg = await this.loadImageWithTimeout(input.imageUrl, 5000);
      } catch (e) {}
    }

    const logoImg = await this.loadLogoImage(isEnglish);
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';

    ctx.save();
    if (scaleX !== 1 || scaleY !== 1) {
      ctx.scale(scaleX, scaleY);
    }
    this.renderFrameByTheme(theme, ctx, refWidth, refHeight, 0.4, 60, articleImg, logoImg, headline, category, website, isEnglish);
    ctx.restore();
    return canvas.toBuffer('image/jpeg', 96);
  }

  /**
   * Generates a vertical MP4 reel with story-specific visuals, source credit,
   * and platform-compatible H.264/AAC encoding.
   */
  public async renderReel(input: ReelRenderInput): Promise<Buffer> {
    this.registerFonts();

    const rawTheme = input.theme || 'auto-category';
    const headline = cleanHeadlineForDisplay(input.headline);
    const isEnglish = Boolean(
      input.isEnglish ||
      (input.website && input.website.includes('trendingnews')) ||
      (input.pageName && input.pageName.includes('Trending')) ||
      (input.pageId === '1526917347161119') ||
      (typeof rawTheme === 'string' && rawTheme.includes('trendingnews')) ||
      isEnglishText(headline)
    );

    let category = (input.category || '').trim();
    if (isEnglish) {
      if (!category || category === 'সাধারণ' || !isEnglishText(category)) {
        category = 'BREAKING NEWS';
      } else {
        category = category.toUpperCase();
      }
    } else {
      if (!category) {
        category = 'বিশেষ খবর';
      }
    }

    const defaultSite = isEnglish ? 'trendingnews.world' : 'bdnews.site';
    const website = (input.website || defaultSite).replace(/^https?:\/\//, '').replace(/\/.*$/, '');

    let theme = rawTheme;
    if (!theme || theme === 'canva-studio-rotate' || theme === 'rolling' || theme === 'auto-category') {
      theme = ReelVideoRenderer.resolveRotationTheme('canva-studio-rotate');
    }

    // All Reels are 9:16 vertical format by default (required by Meta Reels, YouTube Shorts, and TikTok).
    const isExplicitlySquare = input.aspectRatio === '1:1' || Boolean(input.height && input.width && input.height === input.width && input.theme !== 'vertical-916');
    const isVertical = !isExplicitlySquare;

    // 720x1280 vertical by default (override with REEL_RESOLUTION=540p or 1080p).
    const { defaultWidth, defaultHeight } = this.getDefaultDimensions(isVertical);

    let width = input.width || defaultWidth;
    let height = input.height || defaultHeight;

    const refWidth = 1080;
    const refHeight = isVertical ? 1920 : 1080;
    const scaleX = width / refWidth;
    const scaleY = height / refHeight;
    const needsScale = scaleX !== 1 || scaleY !== 1;

    // Reel length is set later from the TTS readout of the full description.
    // This is only the fallback when no voiceover is produced (TTS failed or
    // not requested) — an explicit durationSeconds always wins.
    let durationSeconds = input.durationSeconds && input.durationSeconds > 0 ? input.durationSeconds : 20;
    // Keep exports within Meta's supported 24-60 fps range; 30 fps is the cross-platform default.
    const fps = resolveReelFrameRate(input.fps);
    let totalFrames = Math.max(1, Math.round(durationSeconds * fps));

    // Temporary output directory in /tmp or data directory
    const tempOutputDir = process.env.RENDER ? '/tmp' : path.join(config.DATA_DIR, 'temp');
    if (!fs.existsSync(tempOutputDir)) {
      try {
        fs.mkdirSync(tempOutputDir, { recursive: true });
      } catch (e) {}
    }
    const tempFile = path.join(tempOutputDir, `reel_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp4`);

    // 1. Rewrite script into editorial commentary + extract topic-matched B-roll searches and key points
    let voiceoverBuffer = input.voiceoverBuffer || null;
    const textToSpeak = (input.description && input.description.trim()) ? input.description : headline;
    const rewriteResult = await this.scriptRewriter.rewriteForReel({
      headline,
      description: input.description,
      category,
      isEnglish,
    });

    const rawSpeechScript = rewriteResult.spokenScript || this.ttsService.cleanDescription(textToSpeak, headline);
    const ttsScript = formatScriptForTts(rawSpeechScript, isEnglish);

    // 2. Derive slide caption sentences for the presentation reel (no B-roll)
    const slideTexts = buildSlideTexts(rewriteResult, textToSpeak, headline);
    if (slideTexts.length > 0) {
      console.log(`[ReelVideoRenderer] 📽️ ${slideTexts.length} slide captions derived for presentation reel`);
    }

    // 3. Fetch channel logo, story image, and TTS in parallel
    const [logoImg, fetchedArticleImg, synthesizedTts] = await Promise.all([
      this.loadLogoImage(isEnglish),
      input.imageUrl
        ? this.loadImageWithTimeout(input.imageUrl, 5000).catch((e: any) => {
            console.warn('[ReelVideoRenderer] Could not load article image for reel:', e.message);
            return null;
          })
        : Promise.resolve(null),
      !voiceoverBuffer && ttsScript
        ? (async () => {
            try {
              console.log(`[ReelVideoRenderer] 🎙️ Synthesizing news voiceover: "${ttsScript.substring(0, 55)}..."`);
              const result = await this.ttsService.synthesizeWithTimings(ttsScript, {
                isEnglish,
                providerOrder: input.ttsProviderOrder,
              });
              if (result?.audio) {
                console.log(
                  `[ReelVideoRenderer] ✓ News voiceover generated successfully (${result.audio.length} bytes, provider: ${result.provider}` +
                    (result.wordTimings?.length ? `, ${result.wordTimings.length} word timings` : '') +
                    ')'
                );
              }
              return result;
            } catch (ttsErr: any) {
              console.warn('[ReelVideoRenderer] TTS voiceover note:', ttsErr.message);
              return null;
            }
          })()
        : Promise.resolve(null),
    ]);

    if (!voiceoverBuffer && synthesizedTts?.audio) {
      voiceoverBuffer = synthesizedTts.audio;
    }
    const synthesizedWordTimings = synthesizedTts?.wordTimings;

    const articleImg: any = fetchedArticleImg;

    let tempVoiceFile: string | null = null;
    let voiceDurationSecs = 0;
    if (voiceoverBuffer && voiceoverBuffer.length > 500) {
      const isWav = voiceoverBuffer.toString('ascii', 0, 4) === 'RIFF';
      const voiceExt = isWav ? '.wav' : '.mp3';
      tempVoiceFile = path.join(tempOutputDir, `voice_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${voiceExt}`);
      try {
        fs.writeFileSync(tempVoiceFile, voiceoverBuffer);
      } catch (e: any) {
        console.warn('[ReelVideoRenderer] Could not write temporary voice file:', e.message);
        tempVoiceFile = null;
      }

      // Calculate exact audio readout duration so reel strictly complies with the complete RSS description
      if (tempVoiceFile && ffprobePath) {
        try {
          const probe = spawnSync(
            ffprobePath,
            ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', tempVoiceFile],
            { timeout: 3000 }
          );
          const probed = parseFloat(probe.stdout?.toString().trim());
          if (!isNaN(probed) && probed > 0) {
            voiceDurationSecs = probed;
          } else {
            console.warn(
              `[ReelVideoRenderer] ffprobe ('${ffprobePath}') returned no duration (status=${probe.status}, err=${
                probe.error?.message || 'none'
              }); using in-process header parsing instead`
            );
          }
        } catch (err: any) {
          console.warn('[ReelVideoRenderer] ffprobe duration check:', err.message);
        }
      }

      // Exact WAV header duration fallback before bitrate estimation
      if (voiceDurationSecs <= 0 && isWav) {
        voiceDurationSecs = this.getWavDurationSeconds(voiceoverBuffer);
      }

      // Exact MP3 duration from the buffer itself (Xing/Info/LAME tag or CBR frame walk) —
      // works without ffprobe, so Render's missing ffprobe no longer degrades to guessing.
      if (voiceDurationSecs <= 0 && !isWav) {
        voiceDurationSecs = this.getMp3DurationSeconds(voiceoverBuffer);
      }

      // Byte-rate estimation of last resort. TTS MP3s are 32-64 kbps, so the old
      // /16000 (128 kbps) assumption under-estimated duration 2-4x and ffmpeg's
      // -shortest clipped the narration. /4800 (38.4 kbps) over-estimates typical
      // files instead — apad pads the surplus with silence; it never cuts words.
      if (voiceDurationSecs <= 0) {
        voiceDurationSecs = isWav ? voiceoverBuffer.length / 48000 : voiceoverBuffer.length / 4800;
        console.warn(
          `[ReelVideoRenderer] ⚠️ Voice duration fell back to byte-rate estimate (${voiceDurationSecs.toFixed(3)}s from ${voiceoverBuffer.length} bytes ${
            isWav ? 'WAV' : 'MP3'
          }); both ffprobe and header parsing failed`
        );
      }

      if (voiceDurationSecs > 0) {
        // Reel length strictly follows the full-description readout: exact
        // voiceover duration + 0.65s tail so AAC encoding never clips final
        // words. No minimum floor, no serverless cap.
        const matchedSeconds = voiceDurationSecs + 0.65;
        totalFrames = Math.max(1, Math.ceil(matchedSeconds * fps));
        durationSeconds = totalFrames / fps;

        // Reels must stay under 30s. 29 is used rather than 30 so the reel is
        // strictly below the limit even after the +0.65s audio tail and rounding.
        // CRITICAL: totalFrames must be recomputed after the clamp — it was
        // derived from the unclamped length above, so leaving it stale meant a
        // 105s narration still encoded 2520 frames even though durationSeconds
        // said 60. That mismatch is what pushed encodes past the watchdog.
        const maxSeconds = Number(process.env.REEL_MAX_SECONDS || 29);
        // Only guard against a degenerate zero-length reel. The old 20s floor
        // padded a 13s narration with 7s of silence, so the last slide sat
        // frozen long after the voiceover had finished.
        const minSeconds = Number(process.env.REEL_MIN_SECONDS || 4);
        if (durationSeconds < minSeconds) durationSeconds = minSeconds;
        if (durationSeconds > maxSeconds) durationSeconds = maxSeconds;
        totalFrames = Math.max(1, Math.round(durationSeconds * fps));
        console.log(
          `[ReelVideoRenderer] ⏱️ Voiceover readout: ${voiceDurationSecs.toFixed(3)}s -> Reel duration matched(+0.65s tail): ${durationSeconds.toFixed(3)}s (${totalFrames} frames @ ${fps}fps)`
        );
      }
    }

    // 3b. Hand hook/duration metadata to the caller so the publish + metrics
    // layer can attribute performance to the hook variant that was rendered.
    try {
      const metaHook = (rewriteResult.hook || '').trim() || headline;
      input.onMetadata?.({
        hook: metaHook,
        hookVariant: rewriteResult.hookVariant || 'fallback',
        hookVariants: (rewriteResult.hookVariants || []).map((v) => ({ style: v.style, text: v.text })),
        hookIsSpoken: Boolean(rewriteResult.hookIsSpoken),
        spokenScript: rawSpeechScript,
        narrationWords: rawSpeechScript.split(/\s+/).filter(Boolean).length,
        durationSeconds,
        rewrittenByLlm: Boolean(rewriteResult.rewrittenByLlm),
      });
    } catch (metaErr: any) {
      console.warn('[ReelVideoRenderer] onMetadata callback failed:', metaErr?.message || metaErr);
    }

    const cueTexts = buildCueTexts(rawSpeechScript, slideTexts);
    let { cues: narrationCues, timingSource } = buildNarrationCues(
      cueTexts,
      voiceDurationSecs,
      durationSeconds,
      { wordTimings: synthesizedWordTimings, isEnglish }
    );
    if (timingSource !== 'word timestamps' && tempVoiceFile && cueTexts.length > 1) {
      const cueBoundaries = this.detectSentenceBoundaries(
        tempVoiceFile,
        cueTexts,
        voiceDurationSecs,
        isEnglish
      );
      if (cueBoundaries) {
        ({ cues: narrationCues, timingSource } = buildNarrationCues(
          cueTexts,
          voiceDurationSecs,
          durationSeconds,
          { boundaries: cueBoundaries, isEnglish }
        ));
      }
    }
    if (narrationCues.length > 0) {
      console.log(
        `[ReelVideoRenderer] 🎯 ${narrationCues.length} voice-synced slide cues (timing: ${timingSource}): ` +
          narrationCues
            .map((cue) => `${cue.startSec.toFixed(1)}-${cue.endSec.toFixed(1)}s`)
            .join(', ')
      );
    }

    const numCuts = Math.max(1, narrationCues.length || Math.min(8, Math.ceil(durationSeconds / 4.5)));
    const cutSeconds = durationSeconds / numCuts;
    const cutPlan: CutSlotPlan[] = [];
    const availableGraphicModes: GraphicCardMode[] = [
      ...(rewriteResult.subjects.length > 0 ? (['subject_spotlight'] as GraphicCardMode[]) : []),
      'editorial_quote',
    ];
    let graphicModeIdx = 0;
    let photoUsed = false;
    const hasPhotoAsset = Boolean(articleImg);

    const pickNextGraphicMode = (): GraphicCardMode => {
      const mode = availableGraphicModes[graphicModeIdx % availableGraphicModes.length];
      graphicModeIdx++;
      return mode;
    };

    // Visual-storytelling plan: each narration beat is assigned one visual.
    // If the script rewriter did not supply a plan, derive one: the face leads,
    // a number or quote carries the middle, and a branded card closes.
    const validBeats = new Set(['photo', 'slide', 'number', 'quote', 'explainer', 'closing']);
    const visualPlan: string[] = Array.isArray(rewriteResult.visualPlan)
      ? (rewriteResult.visualPlan as string[]).filter((b) => validBeats.has(b))
      : [];

    for (let i = 0; i < numCuts; i++) {
      const cue = narrationCues[i];
      const timing = cue
        ? {
            startSec: cue.startSec,
            endSec: cue.endSec,
            ...(cue.wordTimings ? { wordTimings: cue.wordTimings } : {}),
          }
        : {};
      const caption = cue?.text || slideTexts[i % Math.max(1, slideTexts.length)] || '';
      // The final beat is always the branded sign-off: a supplied plan must
      // not leave the reel without a recognisable ending.
      const planned = i === numCuts - 1 ? 'closing' : visualPlan[i];
      let kind: CutSlotPlan['kind'] = 'slide';

      if (i === 0 && hasPhotoAsset) {
        kind = 'photo';
        photoUsed = true;
      } else if (planned === 'number' && rewriteResult.numberValue) {
        kind = 'number';
      } else if (planned === 'quote' && rewriteResult.quoteText) {
        kind = 'quote';
      } else if (planned === 'closing') {
        kind = 'closing';
      } else if (planned === 'photo' && hasPhotoAsset && !photoUsed) {
        kind = 'photo';
        photoUsed = true;
      } else if (planned === 'explainer') {
        kind = 'graphic';
      } else if (planned === 'slide') {
        kind = 'slide';
      } else if (i === 2 && numCuts >= 3) {
        if (rewriteResult.numberValue) kind = 'number';
        else if (rewriteResult.quoteText) kind = 'quote';
        else kind = 'graphic';
      } else if (i === numCuts - 1 && numCuts >= 3) {
        kind = 'closing';
      }

      const slot: CutSlotPlan = { kind, text: caption, ...timing };
      if (kind === 'number') {
        slot.numberValue = rewriteResult.numberValue;
        slot.numberLabel = rewriteResult.numberLabel;
        slot.place = rewriteResult.place;
      } else if (kind === 'quote') {
        slot.quoteText = rewriteResult.quoteText;
        slot.quoteSpeaker = rewriteResult.quoteSpeaker;
        slot.quoteRole = rewriteResult.quoteRole;
        slot.place = rewriteResult.place;
      } else if (kind === 'graphic') {
        slot.graphicMode = pickNextGraphicMode();
      } else if (kind === 'closing') {
        slot.place = rewriteResult.place;
      }
      cutPlan.push(slot);
    }

    const hasVideoBg = false;
    const hookText = (rewriteResult.hook || '').trim() || headline;
    const pacingContext: ReelPacingContext = {
      durationSeconds,
      cutSeconds,
      numCuts,
      sourceCredit: formatReelSourceCredit(input.sourceUrl),
      keyPoints: rewriteResult.keyPoints,
      slides: slideTexts,
      subjects: rewriteResult.subjects,
      cutPlan,
      narrationCues,
      hook: hookText,
    };

    // 4. Configure FFmpeg spawn arguments with non-repeating multi-shot cut sequencing
    // Render's 512MB Starter instance is 0.5 vCPU with a tight cgroup memory cap:
    // x264 with 2 threads on 1080x1920 queues ~2x extra reference/lookahead frame
    // buffers (~3MB each) and oversubscribes the half core, so the encode's peak
    // memory pushed the cgroup over its limit and the kernel OOM-killed ffmpeg
    // with SIGKILL ~70s into the run (before our 120s watchdog could fire).
    // One thread stays inside the cap; the encode just runs a bit slower.
    const numThreads = process.env.RENDER ? 1 : Math.min(2, os.cpus()?.length || 1);
    const ffmpegPreset = 'ultrafast';
    const ffmpegCrf = '23';

    const ffmpegArgs: string[] = ['-y', '-threads', String(numThreads)];

    ffmpegArgs.push(
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${width}x${height}`,
      '-r', String(fps),
      '-i', '-' // Zero-copy raw RGBA stream from stdin (Input 0)
    );

    if (tempVoiceFile) {
      ffmpegArgs.push(
        '-i', tempVoiceFile, // Voiceover stream (Input 1)
        // Normalise loudness so every TTS provider/voice lands at the same
        // level (-16 LUFS is the streaming standard), then pad with silence so
        // the video plays out its full duration without cutting the audio.
        '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad',
        '-map', '0:v',
        '-map', '1:a'
      );
    } else {
      // Silent stereo fallback if no voiceover text exists (Meta Reels strictly requires a stereo 48kHz audio track)
      ffmpegArgs.push(
        '-f', 'lavfi',
        '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
        '-map', '0:v',
        '-map', '1:a'
      );
    }

    ffmpegArgs.push(
      '-c:v', 'libx264',
      '-preset', ffmpegPreset,
      '-threads', String(numThreads),
      '-crf', ffmpegCrf,
      '-pix_fmt', 'yuv420p',
      '-g', String(fps * 2), // Closed GOP (2s keyframe interval as required by Meta)
      '-keyint_min', String(fps * 2),
      '-sc_threshold', '0'
    );
    ffmpegArgs.push('-tune', 'zerolatency');

    // Audio is apad-padded (infinite silence tail), so -shortest bounds the
    // output to the finite video's natural length. We rely on -shortest rather
    // than a numeric -t cap: the video length is already set from the exact
    // probed voiceover readout (+0.65s tail), so -shortest ends the reel exactly
    // where the slides end without ever truncating the narration — a hardcoded
    // -t could under-shoot the true readout and clip the last words. The silent
    // anullsrc fallback is also infinite, so -shortest bounds it to the video too.
    ffmpegArgs.push(
      '-c:a', 'aac',
      '-b:a', '128k', // 128kbps+ AAC as required by Meta
      '-ar', '48000', // 48kHz sample rate as required by Meta
      '-ac', '2',     // Stereo channels as required by Meta
      '-threads', String(numThreads),
      '-shortest'
    );

    ffmpegArgs.push('-movflags', '+faststart');
    ffmpegArgs.push(tempFile);

    const ffmpegProcess = spawn(ffmpegPath || 'ffmpeg', ffmpegArgs);
    if (process.env.DEBUG_FFMPEG === 'true') {
      console.log('[ReelVideoRenderer] DEBUG ffmpegPath:', ffmpegPath || '(PATH)');
      console.log('[ReelVideoRenderer] DEBUG args:', ffmpegArgs.join(' '));
    }

    let ffmpegErr = '';
    let spawnError: any = null;
    let isTerminated = false;
    let watchdogFired = false;

    // Collect stderr immediately. Attaching this later (inside the completion
    // promise) loses the output of an FFmpeg that dies on startup, which is how
    // failures surfaced as "FFmpeg exited with code 5: " with no explanation.
    ffmpegProcess.stderr?.on('data', (d: Buffer) => {
      ffmpegErr += d.toString();
      if (ffmpegErr.length > 8000) ffmpegErr = ffmpegErr.slice(-8000);
    });
    ffmpegProcess.on('error', (err: any) => {
      spawnError = err;
    });

    // Adaptive watchdog: the window scales with the actual encode workload
    // (frames × pixels), not just wall-clock duration, because a 1080p reel
    // costs far more per second of video than a 540p one.
    //
    // The per-frame constants are calibrated from production measurements, not
    // guessed. FFmpeg's own progress lines report ~0.55s/frame at 540p on a
    // Render container (fps≈1.8) and ~0.18s/frame on a normal machine. Earlier
    // values (120ms / 80ms) were roughly 5x too small, so healthy encodes were
    // SIGKILLed mid-render and the article was marked failed with
    // "watchdog timeout".
    //
    // The watchdog exists to catch *stuck* encodes (deadlocks, infinite loops),
    // not slow-but-healthy ones, so the ceiling is generous: the cron endpoint
    // replies immediately and the render runs in the background, so wall-clock
    // length is not bounded by an HTTP timeout.
    const pixelFactor = Math.max(0.5, (width * height) / (540 * 960));
    const isServerlessHost = !!process.env.RENDER || !!process.env.VERCEL;
    const watchdogFloorMs = isServerlessHost ? 60000 : 30000;
    const perSecondMs = isServerlessHost ? 3500 : 2500;
    // Measured cost per frame at 540p, before the resolution multiplier.
    const perFrameMs = isServerlessHost ? 1200 : 500;
    const watchdogCeilingMs = isServerlessHost ? 1200000 : 900000;
    const watchdogMs = Math.min(
      watchdogCeilingMs,
      Math.max(
        watchdogFloorMs,
        Math.ceil(durationSeconds * perSecondMs + totalFrames * perFrameMs * pixelFactor)
      )
    );
    const killWatchdog = setTimeout(() => {
      isTerminated = true;
      try {
        if (!ffmpegProcess.killed) {
          watchdogFired = true;
          console.warn(`[ReelVideoRenderer] Watchdog: FFmpeg exceeded ${Math.round(watchdogMs / 1000)}s timeout, terminating process...`);
          ffmpegProcess.kill('SIGKILL');
        }
      } catch {}
    }, watchdogMs);

    const ffmpegCompletionPromise = new Promise<void>((resolve, reject) => {
      ffmpegProcess.on('close', (code, signal) => {
        isTerminated = true;
        clearTimeout(killWatchdog);
        if (spawnError) {
          return reject(spawnError);
        }
        if (code === 0) {
          resolve();
        } else {
          // code is null when FFmpeg dies from a signal. Distinguish our own
          // watchdog kill from an external SIGKILL (typically the platform
          // OOM-killing the cgroup at peak encode memory) so the stored error
          // points at the real cause.
          const reason = code === null
            ? (watchdogFired
              ? `killed by signal ${signal} (watchdog timeout)`
              : `killed by signal ${signal} (external kill, likely platform OOM)`)
            : `code ${code}`;
          reject(new Error(`FFmpeg exited with ${reason}: ${ffmpegErr}`));
        }
      });
      ffmpegProcess.on('error', (err: any) => {
        spawnError = err;
        isTerminated = true;
        clearTimeout(killWatchdog);
        reject(err);
      });
    });

    // CRITICAL: Prevent unhandled EPIPE exception if FFmpeg exits early
    if (ffmpegProcess.stdin) {
      ffmpegProcess.stdin.on('error', () => {
        isTerminated = true;
      });
    }

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';

    // 5. Render frames loop
    let memoryWarnLogged = false;
    for (let f = 0; f < totalFrames; f++) {
      if (isTerminated || spawnError || !ffmpegProcess.stdin || !ffmpegProcess.stdin.writable) {
        break;
      }

      const progress = f / totalFrames; // 0.0 -> 1.0

      ctx.clearRect(0, 0, width, height);
      if (needsScale) {
        ctx.save();
        ctx.scale(scaleX, scaleY);
        this.renderFrameByTheme(theme, ctx, refWidth, refHeight, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg, pacingContext);
        ctx.restore();
      } else {
        this.renderFrameByTheme(theme, ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg, pacingContext);
      }

      // Zero-copy raw RGBA buffer directly from canvas memory (0ms latency, zero compression overhead)
      const frameBuffer = canvas.data();
      try {
        if (!isTerminated && ffmpegProcess.stdin && ffmpegProcess.stdin.writable) {
          const ok = ffmpegProcess.stdin.write(frameBuffer);
          if (!ok && !isTerminated && ffmpegProcess.stdin.writable) {
            // Respect stream backpressure strictly so raw RGBA frames don't accumulate and OOM small containers.
            // Log heap once per stall so an OOM-killed encode is diagnosable from production logs.
            if (memoryWarnLogged === false) {
              memoryWarnLogged = true;
              const mu = process.memoryUsage();
              console.warn(
                `[ReelVideoRenderer] Encode backpressure at frame ${f}/${totalFrames} — RSS ${Math.round(mu.rss / 1048576)}MB heap ${Math.round(mu.heapUsed / 1048576)}/${Math.round(mu.heapTotal / 1048576)}MB`
              );
            }
            await new Promise<void>((res) => {
              const stdin = ffmpegProcess.stdin!;
              const done = () => {
                stdin.off('drain', done);
                stdin.off('close', done);
                stdin.off('error', done);
                ffmpegProcess.off('close', done);
                ffmpegProcess.off('error', done);
                res();
              };
              stdin.once('drain', done);
              stdin.once('close', done);
              stdin.once('error', done);
              ffmpegProcess.once('close', done);
              ffmpegProcess.once('error', done);
            });
          }
        } else {
          break;
        }
      } catch {
        isTerminated = true;
        break;
      }
    }

    try {
      if (ffmpegProcess.stdin && ffmpegProcess.stdin.writable) {
        ffmpegProcess.stdin.end();
      }
    } catch {}

    try {
      await ffmpegCompletionPromise;

      const videoBuffer = fs.readFileSync(tempFile);
      return videoBuffer;
    } finally {
      clearTimeout(killWatchdog);
      try {
        if (!ffmpegProcess.killed) {
          ffmpegProcess.kill('SIGKILL');
        }
      } catch {}
      try {
        if (fs.existsSync(tempFile)) {
          fs.unlinkSync(tempFile);
        }
      } catch {}
      try {
        if (tempVoiceFile && fs.existsSync(tempVoiceFile)) {
          fs.unlinkSync(tempVoiceFile);
        }
      } catch {}
    }
  }

  private getWavDurationSeconds(buffer: Buffer): number {
    try {
      if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
        return 0;
      }
      let offset = 12;
      let byteRate = 0;
      let dataSize = 0;
      while (offset + 8 <= buffer.length) {
        const chunkId = buffer.toString('ascii', offset, offset + 4);
        const chunkSize = buffer.readUInt32LE(offset + 4);
        const payloadOffset = offset + 8;
        if (chunkId === 'fmt ' && payloadOffset + 12 <= buffer.length) {
          byteRate = buffer.readUInt32LE(payloadOffset + 8);
        } else if (chunkId === 'data') {
          dataSize = chunkSize === 0xffffffff ? buffer.length - payloadOffset : Math.min(chunkSize, buffer.length - payloadOffset);
          break;
        }
        offset = payloadOffset + chunkSize + (chunkSize % 2);
      }
      return byteRate > 0 && dataSize > 0 ? dataSize / byteRate : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Exact MP3 duration parsed from the buffer itself, so it works on Render even
   * when ffprobe is unavailable. Prefers a VBR tag (Xing/Info frame count or byte
   * count, or the LAME total-samples field) and falls back to a CBR estimate from
   * the first frame header's declared bitrate. Returns 0 when no MP3 structure is
   * found, in which case the caller uses a conservative byte-rate guess.
   */
  private getMp3DurationSeconds(buffer: Buffer): number {
    try {
      let offset = 0;
      // Skip a leading ID3v2 tag if present.
      if (buffer.length > 10 && buffer.toString('ascii', 0, 3) === 'ID3') {
        const size =
          ((buffer[6] & 0x7f) << 21) |
          ((buffer[7] & 0x7f) << 14) |
          ((buffer[8] & 0x7f) << 7) |
          (buffer[9] & 0x7f);
        offset = 10 + size;
      }
      if (offset >= buffer.length) return 0;

      const audioBytes = buffer.length - offset;
      const info = this.getMp3FrameInfo(buffer, offset);
      if (!info) return 0;

      // VBR tags live in the first frame body; scan a short window for them.
      const scanEnd = Math.min(offset + 72, buffer.length);
      for (let p = offset; p + 12 <= scanEnd; p++) {
        const tag = buffer.toString('ascii', p, p + 4);
        if (tag === 'Xing' || tag === 'Info') {
          const flags = buffer.readUInt32BE(p + 4);
          if (flags & 0x1) {
            const frames = buffer.readUInt32BE(p + 8);
            if (frames > 0) return (frames * info.samplesPerFrame) / info.sampleRate;
          } else if (flags & 0x2) {
            const byteCount = buffer.readUInt32BE(p + 8);
            if (byteCount > 0 && info.bitrateKbps > 0) return (byteCount * 8) / (info.bitrateKbps * 1000);
          }
          break;
        }
        if (tag === 'LAME') {
          // LAME tag: "music length in ms" (u16 BE) at tag+14 in LAME >= 3.90;
          // total samples (24-bit BE) at tag+9 in older encoders.
          if (p + 16 <= buffer.length) {
            const musicLengthMs = buffer.readUInt16BE(p + 14);
            if (musicLengthMs > 0) return musicLengthMs / 1000;
            const totalSamples = buffer[p + 9] * 0x10000 + buffer[p + 10] * 0x100 + buffer[p + 11];
            if (totalSamples > 0) return totalSamples / info.sampleRate;
          }
          break;
        }
      }

      // CBR fallback: total audio bytes at the frame header's declared bitrate.
      if (info.bitrateKbps > 0 && audioBytes > 0) {
        return (audioBytes * 8) / (info.bitrateKbps * 1000);
      }
      return 0;
    } catch {
      return 0;
    }
  }

  /**
   * Parse the first valid MPEG Layer-III frame header at/after `start` and return
   * its sample rate, bitrate (kbps) and samples-per-frame. Returns null when no
   * valid Layer-III header is found (e.g. the stream is not MP3 after all).
   */
  private getMp3FrameInfo(
    buffer: Buffer,
    start: number
  ): { sampleRate: number; bitrateKbps: number; samplesPerFrame: number } | null {
    const end = Math.min(start + 32, buffer.length - 3);
    for (let i = start; i <= end; i++) {
      if (buffer[i] !== 0xff) continue;
      const b1 = buffer[i + 1];
      if ((b1 & 0xe0) !== 0xe0) continue; // 11-bit sync word
      const version = (b1 >> 3) & 0x3; // 3=MPEG1, 2=MPEG2, 1=reserved, 0=MPEG2.5
      const layer = (b1 >> 1) & 0x3; // 3=Layer I, 2=Layer II, 1=Layer III, 0=reserved
      if (version === 1 || layer !== 1) continue; // TTS MP3 is always Layer III; 1=reserved version
      const b2 = buffer[i + 2];
      const bitrateIndex = (b2 >> 4) & 0xf;
      const rateIndex = (b2 >> 2) & 0x3;
      if (rateIndex === 3 || bitrateIndex === 0 || bitrateIndex === 15) continue;
      const rateTables = [
        [44100, 48000, 32000], // MPEG1
        [22050, 24000, 16000], // MPEG2
        [11025, 12000, 8000], // MPEG2.5
      ];
      const versionIndex = version === 3 ? 0 : version === 2 ? 1 : 2;
      const sampleRate = rateTables[versionIndex][rateIndex];
      // Layer-III bitrate tables (kbps), indexed by bitrateIndex-1 (index 0 is "free").
      const brTables = [
        [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], // MPEG1
        [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], // MPEG2/2.5
      ];
      const bitrateKbps = brTables[version === 3 ? 0 : 1][bitrateIndex - 1];
      const samplesPerFrame = version === 3 ? 1152 : 576;
      return { sampleRate, bitrateKbps, samplesPerFrame };
    }
    return null;
  }

  private async loadLogoImage(isEnglish: boolean = false): Promise<any> {
    const englishCandidates = [
      path.join(config.ASSETS_DIR, 'images', 'trendingnews-logo.png'),
      path.join(process.cwd(), 'assets', 'images', 'trendingnews-logo.png'),
      path.join(__dirname, '..', '..', '..', 'assets', 'images', 'trendingnews-logo.png'),
    ];
    const bdCandidates = [
      path.join(config.ASSETS_DIR, 'images', 'bdnews-logo.png'),
      path.join(config.ASSETS_DIR, 'images', 'favicon.png'),
      path.join(process.cwd(), 'assets', 'images', 'bdnews-logo.png'),
      path.join(process.cwd(), 'assets', 'images', 'favicon.png'),
      path.join(__dirname, '..', '..', '..', 'assets', 'images', 'bdnews-logo.png'),
    ];
    const logoCandidates = isEnglish ? englishCandidates : bdCandidates;
    const finalLogoPath = logoCandidates.find((p) => fs.existsSync(p));
    if (finalLogoPath) {
      try {
        return await loadImage(finalLogoPath);
      } catch (e) {}
    }
    return null;
  }

  /**
   * Router to render a single frame by theme
   */
  private renderFrameByTheme(
    theme: ReelTheme | string,
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false,
    pacing?: ReelPacingContext
  ): void {
    if (theme === 'canva-studio-a') {
      this.renderCanvaStudioAFrame(ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg, pacing);
      return;
    }
    if (theme === 'canva-studio-b') {
      this.renderCanvaStudioBFrame(ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg, pacing);
      return;
    }
    if (theme === 'canva-studio-c') {
      this.renderCanvaStudioCFrame(ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg, pacing);
      return;
    }

    if (height >= 1280 || height > width || theme === 'vertical-916') {
      this.renderVerticalFrameWithTheme(theme, ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg, pacing);
      return;
    }

    if (theme === 'auto-category' || (typeof theme === 'string' && theme.startsWith('cat-'))) {
      const resolvedKey = theme === 'auto-category' ? resolveCategoryTheme(category) : theme;
      const catStyle = CATEGORY_STYLES[resolvedKey] || CATEGORY_STYLES['cat-international'];
      this.renderCategoryReelFrame(catStyle, ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg);
      return;
    }

    switch (theme) {
      case 'breaking-bold':
        this.renderFrameBreakingBold(ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg);
        break;
      case 'dark-cinema':
        this.renderFrameDarkCinema(ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg);
        break;
      case 'studio-red':
        this.renderFrameStudioRed(ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg);
        break;
      case 'viral-gradient':
      default:
        this.renderCategoryReelFrame(CATEGORY_STYLES['cat-international'], ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg);
        break;
    }
  }

  /**
   * Renders broadcast-grade animated kinetic headline text with:
   * - Sequential word-by-word spring entrance (0-1.5s)
   * - Clean, uniform typography with high readability and zero color highlighting
   */
  private drawKineticHeadlineText(
    ctx: any,
    lines: string[],
    width: number,
    startY: number,
    lineHeight: number,
    fontSize: number,
    headlineColor: string,
    accentColor: string,
    f: number,
    align: 'center' | 'left' = 'center',
    leftOffset: number = 0,
    progress: number = 0,
    instant: boolean = false
  ): void {
    ctx.save();
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';

    const lineWords = lines.map((l) => l.split(/\s+/).filter(Boolean));
    const totalWords = lineWords.reduce((sum, words) => sum + words.length, 0);
    const spaceWidth = ctx.measureText(' ').width;

    let globalWordIdx = 0;

    for (let lineIdx = 0; lineIdx < lineWords.length; lineIdx++) {
      const words = lineWords[lineIdx];
      const wordWidths = words.map((w) => ctx.measureText(w).width);
      const totalLineWidth = wordWidths.reduce((a, b) => a + b, 0) + Math.max(0, words.length - 1) * spaceWidth;
      let wordX = align === 'center' ? (width - totalLineWidth) / 2 : leftOffset;
      const lineY = startY + lineIdx * lineHeight;

      for (let wIdx = 0; wIdx < words.length; wIdx++) {
        const word = words[wIdx];
        const wordW = wordWidths[wIdx];
        const currentWordIdx = globalWordIdx;
        globalWordIdx++;

        // Calculate entrance timing for this word across the first ~0.6s so the
        // headline is complete while the hook is still on screen.
        const wordStartF = Math.round(currentWordIdx * (14 / Math.max(1, totalWords)));

        // If in entrance phase and word hasn't appeared yet, skip. When the
        // card must be complete on frame 0 (thumbnail frame), instant=true
        // draws every word at full opacity immediately.
        if (!instant && f < wordStartF) {
          wordX += wordW + spaceWidth;
          continue;
        }

        ctx.save();
        if (!instant && f >= wordStartF && f < wordStartF + 9) {
          // Kinetic Word Entrance: Remotion spring-driven slide & fade
          const springVal = remotionSpring({
            frame: f - wordStartF,
            fps: 30,
            config: { damping: 14, stiffness: 140, mass: 0.5 },
          });
          const offsetY = (1 - Math.min(1, springVal)) * 6;
          const alpha = Math.min(1, springVal * 1.3);

          ctx.globalAlpha = alpha;
          ctx.fillStyle = headlineColor || '#b91c1c';
          ctx.fillText(word, wordX, lineY + offsetY);
        } else {
          // Clean, uniform headline typography with no color highlighting or karaoke highlight pills
          ctx.globalAlpha = 1.0;
          ctx.fillStyle = headlineColor || '#b91c1c';
          ctx.fillText(word, wordX, lineY);
        }
        ctx.restore();

        wordX += wordW + spaceWidth;
      }
    }
    ctx.restore();
  }

  /**
   * Renders a television broadcast scrolling news marquee ticker with a fixed live badge and smooth edge gradients
   */
  private drawScrollingTicker(
    ctx: any,
    width: number,
    y: number,
    height: number,
    strapBg: string,
    strapAccent: string,
    categoryName: string,
    f: number,
    isEnglish: boolean
  ): void {
    ctx.save();

    // 1. Base Ticker Strap
    ctx.fillStyle = strapBg || '#b91c1c';
    ctx.fillRect(0, y, width, height);

    // 2. Top Accent Glow Bar
    ctx.fillStyle = strapAccent || '#facc15';
    ctx.fillRect(0, y, width, 4);

    // 3. Fixed Broadcast Badge on Left (Editorial)
    const badgeW = isEnglish ? 220 : 250;
    const badgeBg = '#090d16';
    ctx.fillStyle = badgeBg;
    ctx.fillRect(0, y, badgeW, height);

    // Static briefing dot inside badge (non-live, monetization-safe)
    const dotX = 35;
    const dotY = y + height / 2;

    // Solid inner amber dot
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.arc(dotX, dotY, 6, 0, Math.PI * 2);
    ctx.fill();

    // Badge Label
    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(isEnglish ? 'BRIEFING' : 'প্রতিবেদন', 52, dotY);

    // Vertical Divider Line after Badge
    ctx.fillStyle = strapAccent || '#facc15';
    ctx.fillRect(badgeW, y, 3, height);

    // 4. Scrolling News Marquee (clipped to right of badge)
    ctx.save();
    ctx.beginPath();
    ctx.rect(badgeW + 10, y, width - badgeW - 10, height);
    ctx.clip();

    const cleanCat = (categoryName || '').replace('ব্রেকিং নিউজ', 'বিশেষ খবর').trim() || (isEnglish ? 'NEWS' : 'বিশেষ খবর');
    const tickerText = isEnglish
      ? `🔹 ${cleanCat.toUpperCase()} • DAILY EDITORIAL BRIEFING • CONTEXT & ANALYSIS • TRENDING NEWS WORLD • `
      : `🔹 ${cleanCat} ডেস্ক • সংবাদ বিশ্লেষণ ও মূল প্রতিবেদন • দেশ ও প্রবাসের তথ্য • BD NEWS 24/7 • `;

    ctx.font = isEnglish ? '24px "RobotoBold", sans-serif' : 'bold 26px "Hind Siliguri", "Roboto", sans-serif';
    const textWidth = ctx.measureText(tickerText).width;
    const speed = 4.2; // 4.2 pixels per frame
    const scrollX = (badgeW + 16) - ((f * speed) % textWidth);

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    // Render repeating segments to fill entire width smoothly
    for (let xPos = scrollX; xPos < width + textWidth; xPos += textWidth) {
      ctx.fillText(tickerText, xPos, y + height / 2);
    }

    // Left and right edge soft fade gradients
    const leftFade = ctx.createLinearGradient(badgeW, y, badgeW + 35, y);
    leftFade.addColorStop(0, strapBg);
    leftFade.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = leftFade;
    ctx.fillRect(badgeW, y, 35, height);

    const rightFade = ctx.createLinearGradient(width - 40, y, width, y);
    rightFade.addColorStop(0, 'rgba(0,0,0,0)');
    rightFade.addColorStop(1, strapBg);
    ctx.fillStyle = rightFade;
    ctx.fillRect(width - 40, y, 40, height);

    ctx.restore();
    ctx.restore();
  }

  private drawCanvaStudioFooter(
    ctx: any,
    width: number,
    progress: number,
    strapBg: string,
    isEnglish: boolean,
    cutIdx: number = 0,
    numCues: number = 1,
    accent: string = '#f59e0b'
  ): void {
    ctx.save();
    const footerY = 1765;

    // Segmented rail: one tick per spoken sentence, plus a glowing playhead.
    this.drawCueProgressRail(ctx, 40, footerY, width - 80, progress, cutIdx, numCues, accent);

    ctx.fillStyle = isEnglish ? '#94a3b8' : '#f8fafc';
    ctx.font = isEnglish ? '20px "RobotoBold", sans-serif' : 'bold 25px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      isEnglish
        ? '📰 TRENDING NEWS WORLD • EDITORIAL BRIEFING'
        : '📰 BD NEWS 24/7 • সংবাদ বিশ্লেষণ ও প্রতিবেদন',
      width / 2,
      footerY + 45
    );

    // Live percentage readout on the right, counting up with the reel.
    ctx.textAlign = 'right';
    ctx.font = isEnglish ? '18px "RobotoBold", sans-serif' : 'bold 20px "Hind Siliguri", "Roboto", sans-serif';
    ctx.fillStyle = accent;
    ctx.fillText(`${Math.round(this.clamp01(progress) * 100)}%`, width - 42, footerY + 45);

    // Disclosure that the narration is synthetic. Both YouTube and Meta now
    // expect realistic AI content to be labelled.
    ctx.textAlign = 'left';
    ctx.font = isEnglish ? '16px "Roboto", sans-serif' : 'bold 17px "Hind Siliguri", "Roboto", sans-serif';
    ctx.fillStyle = 'rgba(148, 163, 184, 0.9)';
    ctx.fillText(
      isEnglish ? 'AI-generated narration' : 'AI-ভয়েস নার্শন',
      40,
      footerY + 45
    );

    ctx.restore();
  }

  /**
   * Full-Screen News Presenter (Style A):
   * Features full-bleed vertical news anchor video, sleek breaking news ticker strap,
   * floating studio headline card, and safe zone mobile footer.
   */
  private renderCanvaStudioAFrame(
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false,
    pacing?: ReelPacingContext
  ): void {
    const activeCategoryKey = resolveCategoryTheme(category);
    const catStyle = CATEGORY_STYLES[activeCategoryKey] || CATEGORY_STYLES['cat-sports'];

    const strapBg = catStyle.badgeBg || '#ea580c';
    const strapAccent = catStyle.badgeDot || '#f59e0b';
    const deskName = isEnglish ? `${catStyle.id.replace('cat-', '').toUpperCase()} DESK` : `${catStyle.banglaName} ডেস্ক`;
    const brandText = isEnglish ? 'TRENDING NEWS WORLD' : 'বিডি নিউজ ২৪/৭';
    const displayCategory = isEnglish ? (isEnglishText(category) ? category.toUpperCase() : 'BREAKING NEWS') : (category || 'বিশেষ খবর');

    // Which sentence is on screen right now, and how many the reel has in
    // total. Drives the segmented progress rail in the footer.
    const cutState = this.getActiveCutState(progress, f, articleImg, hasVideoBg, pacing);
    const numCues = Math.max(1, pacing?.cutPlan?.length || pacing?.numCuts || 1);

    // 1. Dark Studio Ambiance Background
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, '#090d16');
    bgGrad.addColorStop(0.35, '#0f172a');
    bgGrad.addColorStop(0.7, '#1e1b4b');
    bgGrad.addColorStop(1, '#020617');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // Drifting studio ambience behind the frame.
    this.drawAmbientOrbs(
      ctx,
      0,
      0,
      width,
      height,
      f,
      catStyle.ambientOrbColor || 'rgba(239, 68, 68, 0.18)',
      catStyle.ambientOrb2Color || 'rgba(251, 191, 36, 0.14)',
      0.75
    );

    // 2. Full-Bleed Vertical Story Visual Stage (Y: 0 to 1320) with 3-5s cut alternation
    const stageH = 1320;
    this.renderStageVisualCut(
      ctx,
      0,
      0,
      width,
      stageH,
      0,
      progress,
      f,
      articleImg,
      hasVideoBg,
      isEnglish,
      brandText,
      displayCategory,
      strapBg,
      strapAccent,
      pacing,
      70,
      1200
    );

    ctx.save();
    // Top subtle broadcast vignette for header bug clarity
    const topVig = ctx.createLinearGradient(0, 0, 0, 240);
    topVig.addColorStop(0, 'rgba(0,0,0,0.88)');
    topVig.addColorStop(0.7, 'rgba(0,0,0,0.45)');
    topVig.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = topVig;
    ctx.fillRect(0, 0, width, 240);

    // Bottom dramatic studio gradient transitioning to headline card
    const botVig = ctx.createLinearGradient(0, 960, 0, stageH);
    botVig.addColorStop(0, 'rgba(0,0,0,0)');
    botVig.addColorStop(0.55, 'rgba(15, 23, 42, 0.7)');
    botVig.addColorStop(1, '#090d16');
    ctx.fillStyle = botVig;
    ctx.fillRect(0, 960, width, stageH - 960);

    // Animated Audio Equalizer above ticker (Y: 1210)
    const eqX = width - 210;
    const eqY = 1170;
    const numBars = 7;
    const barW = 8;
    const barGap = 6;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
    ctx.beginPath();
    ctx.roundRect(eqX - 18, eqY - 32, numBars * (barW + barGap) + 26, 44, 22);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 1;
    ctx.stroke();

    for (let i = 0; i < numBars; i++) {
      const hScale = Math.abs(Math.sin(f * 0.25 + i * 0.85) * 0.7 + Math.cos(f * 0.18 - i * 0.45) * 0.3);
      const bH = Math.max(8, Math.round(hScale * 26));
      const bX = eqX + i * (barW + barGap);
      const bY = eqY - bH + 2;
      const barGrad = ctx.createLinearGradient(bX, bY, bX, eqY);
      barGrad.addColorStop(0, strapAccent || '#f59e0b');
      barGrad.addColorStop(1, '#ffffff');
      ctx.fillStyle = barGrad;
      ctx.beginPath();
      ctx.roundRect(bX, bY, barW, bH, 4);
      ctx.fill();
    }
    ctx.restore();
    // The context chip sits in the upper band so it never collides with the
    // caption strip under the photo.
    this.drawEditorialCutOverlay(ctx, 0, width, 152, 230, strapBg, strapAccent, progress, f, isEnglish, articleImg, hasVideoBg, pacing);

    // 3. Top Header Bug (Y: 60 to 140)
    const logoCenterY = 100;
    const logoRadius = 38;
    if (logoImg) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(80, logoCenterY, logoRadius, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, 80 - logoRadius, logoCenterY - logoRadius, logoRadius * 2, logoRadius * 2);
      ctx.restore();

      ctx.strokeStyle = `rgba(255, 255, 255, ${0.4 + Math.sin(f * 0.2) * 0.3})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(80, logoCenterY, logoRadius + 2, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '30px "RobotoBold", sans-serif' : 'bold 36px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.9)';
    ctx.shadowBlur = 10;
    ctx.fillText(brandText, 132, logoCenterY);
    ctx.shadowBlur = 0;

    // Category Pill (Top Right)
    const pillLabel = isEnglish ? `BRIEFING • ${displayCategory}` : `${displayCategory} • বিশ্লেষণ`;
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
    const pillW = ctx.measureText(pillLabel).width + 55;
    const pillX = width - 45 - pillW;
    const pillY = 75;
    const pillH = 50;

    ctx.fillStyle = strapBg;
    ctx.beginPath();
    ctx.roundRect(pillX, pillY, pillW, pillH, 25);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = strapAccent;
    ctx.beginPath();
    ctx.arc(pillX + 24, pillY + pillH / 2, 6 + Math.sin(f * 0.3) * 1.5, 0, Math.PI * 2);
    ctx.fill();

    const dotPulse = (Math.sin(f * 0.3) + 1) / 2;
    ctx.save();
    ctx.strokeStyle = strapAccent;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 1 - dotPulse * 0.75;
    ctx.beginPath();
    ctx.arc(pillX + 24, pillY + pillH / 2, 6 + dotPulse * 7, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = '#ffffff';
    ctx.fillText(pillLabel, pillX + 38, pillY + pillH / 2);

    // 4. Smooth Television Broadcast Scrolling Ticker (Y: 1210 to 1278, H: 68)
    const strapY = 1210;
    const strapH = 68;
    this.drawScrollingTicker(ctx, width, strapY, strapH, strapBg, strapAccent, displayCategory, f, isEnglish);

    // 5. Floating Studio Headline Card (Y: 1295 to 1740, H: 445)
    const cardX = 40;
    const cardY = 1295;
    const cardW = width - 80;
    const cardH = 445;

    // The card settles into place as the reel opens. It stays readable from
    // frame 0 (the opening frame is often the thumbnail) instead of fading in
    // from invisible.
    const cardEnter = this.easeOutBack(Math.min(1, f / 18));
    const cardLift = (1 - cardEnter) * 30;

    ctx.save();
    ctx.translate(cardX + cardW / 2, cardY + cardH / 2 + cardLift);
    ctx.scale(0.985 + 0.015 * cardEnter, 0.985 + 0.015 * cardEnter);
    ctx.translate(-(cardX + cardW / 2), -(cardY + cardH / 2));
    ctx.globalAlpha = this.clamp01(0.85 + cardEnter * 0.15);
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = 30;
    ctx.shadowOffsetY = 12;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 24);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    // Card Border & Top Category Bar
    ctx.strokeStyle = catStyle.cardBorder || 'rgba(234, 88, 12, 0.6)';
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.fillStyle = strapBg;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW * cardEnter, 8, [24, 24, 0, 0]);
    ctx.fill();

    // Shimmer that travels across the card as it lands.
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 24);
    ctx.clip();
    this.drawLightSweep(ctx, cardX, cardY, cardW, cardH, Math.min(1, f / 26), 'rgba(255,255,255,');
    ctx.restore();

    // Bengali Headline Typography
    let fontSize = 52;
    if (headline.length > 55) fontSize = 46;
    if (headline.length > 85) fontSize = 40;
    if (headline.length > 115) fontSize = 35;

    ctx.fillStyle = catStyle.headlineColor || '#b91c1c';
    ctx.font = isEnglish ? `${fontSize}px "RobotoBold", sans-serif` : `bold ${fontSize}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    const maxW = cardW - 80;
    const lines = this.wrapText(ctx, headline, maxW);
    const lineHeight = Math.round(fontSize * (isEnglish ? 1.25 : 1.34));
    const totalTextHeight = lines.length * lineHeight;
    const startY = cardY + 20 + (cardH - 70 - totalTextHeight) / 2;

    this.drawKineticHeadlineText(
      ctx,
      lines,
      width,
      startY,
      lineHeight,
      fontSize,
      catStyle.headlineColor || '#b91c1c',
      strapAccent || '#f59e0b',
      f,
      'center',
      0,
      progress,
      true
    );

    // Mini Editorial Ticker row inside lower portion of card
    const cardBadgeY = cardY + cardH - 52;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.06)';
    ctx.beginPath();
    ctx.roundRect(cardX + 24, cardBadgeY, cardW - 48, 38, 10);
    ctx.fill();

    ctx.fillStyle = '#1e293b';
    ctx.font = isEnglish ? '18px "RobotoBold", sans-serif' : 'bold 20px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      isEnglish ? '🎙️ EDITORIAL COMMENTARY' : '🎙️ সম্পাদকীয় সংবাদ বিশ্লেষণ',
      cardX + 42,
      cardBadgeY + 19
    );

    // Audio frequency bars in card
    const cardEqX = cardX + cardW - 140;
    const cardEqY = cardBadgeY + 28;
    for (let i = 0; i < 5; i++) {
      const bH = 6 + Math.abs(Math.sin(f * 0.35 + i * 0.9)) * 18;
      ctx.fillStyle = strapBg;
      ctx.fillRect(cardEqX + i * 12, cardEqY - bH, 6, bH);
    }
    ctx.restore();

    // 6. Footer Safe Bar (Y: 1765 to 1860)
    this.drawCanvaStudioFooter(ctx, width, progress, strapBg, isEnglish, cutState.cutIdx, numCues, strapAccent);
  }

  /**
   * Broadcast Studio Split (Style B):
   * Features full-height hero news photo stage with Ken Burns motion,
   * live broadcast scrolling ticker marquee, high-contrast studio headline card
   * with word-by-word karaoke highlighting, and safe zone mobile footer.
   */
  private renderCanvaStudioBFrame(
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false,
    pacing?: ReelPacingContext
  ): void {
    const activeCategoryKey = resolveCategoryTheme(category);
    const catStyle = CATEGORY_STYLES[activeCategoryKey] || CATEGORY_STYLES['cat-sports'];

    const strapBg = catStyle.badgeBg || '#b91c1c';
    const strapAccent = catStyle.badgeDot || '#f59e0b';
    const deskName = isEnglish ? `${catStyle.id.replace('cat-', '').toUpperCase()} DESK` : `${catStyle.banglaName} ডেস্ক`;
    const brandText = isEnglish ? 'TRENDING NEWS WORLD' : 'বিডি নিউজ ২৪/৭';
    const displayCategory = isEnglish ? (isEnglishText(category) ? category.toUpperCase() : 'BREAKING NEWS') : (category || 'বিশেষ খবর');

    // Which sentence is on screen right now, and how many the reel has in
    // total. Drives the segmented progress rail in the footer.
    const cutState = this.getActiveCutState(progress, f, articleImg, hasVideoBg, pacing);
    const numCues = Math.max(1, pacing?.cutPlan?.length || pacing?.numCuts || 1);

    // 1. Breaking News Dark Studio Background
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, '#090d16');
    bgGrad.addColorStop(0.35, '#0f172a');
    bgGrad.addColorStop(0.7, '#1e1b4b');
    bgGrad.addColorStop(1, '#020617');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // Atmospheric Moving Glow Orbs - Breaking News Red Amber
    this.drawAmbientOrbs(
      ctx,
      0,
      0,
      width,
      height,
      f,
      catStyle.ambientOrbColor || 'rgba(239, 68, 68, 0.22)',
      catStyle.ambientOrb2Color || 'rgba(251, 191, 36, 0.18)',
      0.85
    );

    // 2. Top Header Bug (Y: 60 to 140)
    const logoCenterY = 100;
    const logoRadius = 38;
    if (logoImg) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(80, logoCenterY, logoRadius, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, 80 - logoRadius, logoCenterY - logoRadius, logoRadius * 2, logoRadius * 2);
      ctx.restore();

      ctx.strokeStyle = `rgba(255, 255, 255, ${0.4 + Math.sin(f * 0.2) * 0.3})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(80, logoCenterY, logoRadius + 2, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '30px "RobotoBold", sans-serif' : 'bold 36px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(brandText, 132, logoCenterY);

    // Category Pill (Top Right) - Breaking News Red Pill
    const pillLabel = isEnglish ? `BRIEFING • ${displayCategory}` : `${displayCategory} • বিশেষ সংবাদ`;
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
    const pillW = ctx.measureText(pillLabel).width + 55;
    const pillX = width - 45 - pillW;
    const pillY = 75;
    const pillH = 50;

    ctx.fillStyle = strapBg;
    ctx.beginPath();
    ctx.roundRect(pillX, pillY, pillW, pillH, 25);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Static category marker dot - breaking news amber
    ctx.fillStyle = strapAccent;
    ctx.beginPath();
    ctx.arc(pillX + 24, pillY + pillH / 2, 6, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.fillText(pillLabel, pillX + 38, pillY + pillH / 2);

    // 3. Hero News Article Photo Stage (Y: 160 to 1180, H: 1020)
    const heroX = 40;
    const heroY = 160;
    const heroW = width - 80;
    const heroH = 1020;

    this.renderStageVisualCut(
      ctx,
      heroX,
      heroY,
      heroW,
      heroH,
      22,
      progress,
      f,
      articleImg,
      hasVideoBg,
      isEnglish,
      brandText,
      displayCategory,
      strapBg,
      strapAccent,
      pacing,
      0,
      1185
    );
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(heroX, heroY, heroW, heroH, 22);
    ctx.clip();

    // Dark gradient vignette
    const artVig = ctx.createLinearGradient(0, heroY + heroH - 160, 0, heroY + heroH);
    artVig.addColorStop(0, 'rgba(0,0,0,0)');
    artVig.addColorStop(1, 'rgba(0,0,0,0.88)');
    ctx.fillStyle = artVig;
    ctx.fillRect(heroX, heroY + heroH - 160, heroW, 160);

    // Equalizer bars in corner - breaking news amber
    const heroEqX = heroX + heroW - 170;
    const heroEqY = heroY + heroH - 35;
    for (let i = 0; i < 6; i++) {
      const bH = 10 + Math.abs(Math.sin(f * 0.3 + i * 0.8)) * 25;
      ctx.fillStyle = strapAccent || '#f59e0b';
      ctx.fillRect(heroEqX + i * 14, heroEqY - bH, 8, bH);
    }
    ctx.restore();
    // Context chip in the upper band, clear of the caption strip below the photo.
    this.drawEditorialCutOverlay(ctx, heroX, heroW, heroY + 20, heroY + 70, strapBg, strapAccent, progress, f, isEnglish, articleImg, hasVideoBg, pacing);

    ctx.strokeStyle = '#b91c1c';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(heroX, heroY, heroW, heroH, 22);
    ctx.stroke();

    // 4. Smooth Television Broadcast Scrolling Ticker (Y: 1195 to 1263, H: 68)
    const strapY = 1195;
    const strapH = 68;
    this.drawScrollingTicker(ctx, width, strapY, strapH, strapBg, strapAccent, displayCategory, f, isEnglish);

    // 5. Studio Headline Card (Y: 1280 to 1740, H: 460)
    const cardX = 40;
    const cardY = 1280;
    const cardW = width - 80;
    const cardH = 460;

    // The card settles into place as the reel opens. It stays readable from
    // frame 0 (the opening frame is often the thumbnail) instead of fading in
    // from invisible.
    const cardEnter = this.easeOutBack(Math.min(1, f / 18));
    const cardLift = (1 - cardEnter) * 30;

    ctx.save();
    ctx.translate(cardX + cardW / 2, cardY + cardH / 2 + cardLift);
    ctx.scale(0.985 + 0.015 * cardEnter, 0.985 + 0.015 * cardEnter);
    ctx.translate(-(cardX + cardW / 2), -(cardY + cardH / 2));
    ctx.globalAlpha = this.clamp01(0.85 + cardEnter * 0.15);
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    ctx.shadowBlur = 25;
    ctx.shadowOffsetY = 10;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 24);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    // Card Border & Top Category Bar - breaking news red
    ctx.strokeStyle = '#b91c1c';
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.fillStyle = strapBg;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW * cardEnter, 8, [24, 24, 0, 0]);
    ctx.fill();

    // Shimmer that travels across the card as it lands.
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 24);
    ctx.clip();
    this.drawLightSweep(ctx, cardX, cardY, cardW, cardH, Math.min(1, f / 26), 'rgba(255,255,255,');
    ctx.restore();

    // Bengali Headline Typography - breaking news colors
    let fontSize = 48;
    if (headline.length > 55) fontSize = 44;
    if (headline.length > 85) fontSize = 38;
    if (headline.length > 115) fontSize = 34;

    ctx.fillStyle = '#b91c1c';
    ctx.font = isEnglish ? `${fontSize}px "RobotoBold", sans-serif` : `bold ${fontSize}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    const maxW = cardW - 80;
    const lines = this.wrapText(ctx, headline, maxW);
    const lineHeight = Math.round(fontSize * (isEnglish ? 1.25 : 1.34));
    const totalTextHeight = lines.length * lineHeight;
    const startY = cardY + 16 + (cardH - 16 - totalTextHeight) / 2;

    this.drawKineticHeadlineText(
      ctx,
      lines,
      width,
      startY,
      lineHeight,
      fontSize,
      '#b91c1c',
      '#f59e0b',
      f,
      'center',
      0,
      progress,
      true
    );
    ctx.restore();

    // 6. Footer Safe Bar (Y: 1765 to 1860)
    this.drawCanvaStudioFooter(ctx, width, progress, strapBg, isEnglish, cutState.cutIdx, numCues, strapAccent);
  }

  /**
   * Broadcast Studio Full Story (Style C):
   * Features dynamic hero news article photo stage with Ken Burns motion,
   * live broadcast scrolling ticker marquee, floating studio headline card
   * with word-by-word karaoke highlighting, and safe zone mobile footer.
   */
  private renderCanvaStudioCFrame(
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false,
    pacing?: ReelPacingContext
  ): void {
    const activeCategoryKey = resolveCategoryTheme(category);
    const catStyle = CATEGORY_STYLES[activeCategoryKey] || CATEGORY_STYLES['cat-sports'];

    const strapBg = catStyle.badgeBg || '#b91c1c';
    const strapAccent = catStyle.badgeDot || '#f59e0b';
    const deskName = isEnglish ? `${catStyle.id.replace('cat-', '').toUpperCase()} DESK` : `${catStyle.banglaName} ডেস্ক`;
    const brandText = isEnglish ? 'TRENDING NEWS WORLD' : 'বিডি নিউজ ২৪/৭';
    const displayCategory = isEnglish ? (isEnglishText(category) ? category.toUpperCase() : 'BREAKING NEWS') : (category || 'বিশেষ খবর');

    // Which sentence is on screen right now, and how many the reel has in
    // total. Drives the segmented progress rail in the footer.
    const cutState = this.getActiveCutState(progress, f, articleImg, hasVideoBg, pacing);
    const numCues = Math.max(1, pacing?.cutPlan?.length || pacing?.numCuts || 1);

    // 1. Breaking News Dark Studio Background
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, '#090d16');
    bgGrad.addColorStop(0.35, '#0f172a');
    bgGrad.addColorStop(0.7, '#1e1b4b');
    bgGrad.addColorStop(1, '#020617');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // Atmospheric Moving Glow Orbs - Breaking News Red Amber
    this.drawAmbientOrbs(
      ctx,
      0,
      0,
      width,
      height,
      f,
      catStyle.ambientOrbColor || 'rgba(239, 68, 68, 0.22)',
      catStyle.ambientOrb2Color || 'rgba(251, 191, 36, 0.18)',
      0.85
    );

    // 2. Stage (Y: 140 to 1180, H: 1040)
    const stageY = 140;
    const stageH = 1040;
    const stageW = width - 80;
    const stageX = 40;

    this.renderStageVisualCut(
      ctx,
      stageX,
      stageY,
      stageW,
      stageH,
      22,
      progress,
      f,
      articleImg,
      hasVideoBg,
      isEnglish,
      brandText,
      displayCategory,
      strapBg,
      strapAccent,
      pacing,
      0,
      1185
    );
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(stageX, stageY, stageW, stageH, 22);
    ctx.clip();

    // Vignette
    const artVig = ctx.createLinearGradient(0, stageY + stageH - 170, 0, stageY + stageH);
    artVig.addColorStop(0, 'rgba(0,0,0,0)');
    artVig.addColorStop(1, 'rgba(0,0,0,0.88)');
    ctx.fillStyle = artVig;
    ctx.fillRect(stageX, stageY + stageH - 170, stageW, 170);

    // Animated Audio Equalizer - breaking news amber
    const stageEqX = stageX + stageW - 180;
    const stageEqY = stageY + stageH - 40;
    for (let i = 0; i < 6; i++) {
      const bH = 10 + Math.abs(Math.sin(f * 0.35 + i * 0.8)) * 26;
      ctx.fillStyle = strapAccent || '#f59e0b';
      ctx.fillRect(stageEqX + i * 14, stageEqY - bH, 8, bH);
    }
    ctx.restore();
    // Context chip in the upper band, clear of the caption strip below the photo.
    this.drawEditorialCutOverlay(ctx, stageX, stageW, stageY + 20, stageY + 70, strapBg, strapAccent, progress, f, isEnglish, articleImg, hasVideoBg, pacing);

    // Stage border - breaking news red
    ctx.strokeStyle = '#b91c1c';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(stageX, stageY, stageW, stageH, 22);
    ctx.stroke();

    // 3. Top Header Bug (Y: 60 to 140)
    const logoCenterY = 100;
    const logoRadius = 38;
    if (logoImg) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(80, logoCenterY, logoRadius, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, 80 - logoRadius, logoCenterY - logoRadius, logoRadius * 2, logoRadius * 2);
      ctx.restore();

      ctx.strokeStyle = `rgba(255, 255, 255, ${0.4 + Math.sin(f * 0.2) * 0.3})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(80, logoCenterY, logoRadius + 2, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '30px "RobotoBold", sans-serif' : 'bold 36px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(brandText, 132, logoCenterY);

    // Category Pill (Top Right) - Breaking News Red Pill
    const pillLabel = isEnglish ? `BRIEFING • ${displayCategory}` : `${displayCategory} • বিশেষ সংবাদ`;
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
    const pillW = ctx.measureText(pillLabel).width + 55;
    const pillX = width - 45 - pillW;
    const pillY = 75;
    const pillH = 50;

    ctx.fillStyle = strapBg;
    ctx.beginPath();
    ctx.roundRect(pillX, pillY, pillW, pillH, 25);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Static category marker dot - breaking news amber
    ctx.fillStyle = strapAccent;
    ctx.beginPath();
    ctx.arc(pillX + 24, pillY + pillH / 2, 6, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.fillText(pillLabel, pillX + 38, pillY + pillH / 2);

    // 4. Smooth Television Broadcast Scrolling Ticker (Y: 1195 to 1265, H: 70)
    const strapY = 1195;
    const strapH = 70;
    this.drawScrollingTicker(ctx, width, strapY, strapH, strapBg, strapAccent, displayCategory, f, isEnglish);

    // 5. Studio Headline Card (Y: 1285 to 1740, H: 455)
    const cardX = 40;
    const cardY = 1285;
    const cardW = width - 80;
    const cardH = 455;

    // The card settles into place as the reel opens. It stays readable from
    // frame 0 (the opening frame is often the thumbnail) instead of fading in
    // from invisible.
    const cardEnter = this.easeOutBack(Math.min(1, f / 18));
    const cardLift = (1 - cardEnter) * 30;

    ctx.save();
    ctx.translate(cardX + cardW / 2, cardY + cardH / 2 + cardLift);
    ctx.scale(0.985 + 0.015 * cardEnter, 0.985 + 0.015 * cardEnter);
    ctx.translate(-(cardX + cardW / 2), -(cardY + cardH / 2));
    ctx.globalAlpha = this.clamp01(0.85 + cardEnter * 0.15);
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    ctx.shadowBlur = 25;
    ctx.shadowOffsetY = 10;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 24);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    // Card Border & Top Category Bar - breaking news red
    ctx.strokeStyle = '#b91c1c';
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.fillStyle = strapBg;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW * cardEnter, 8, [24, 24, 0, 0]);
    ctx.fill();

    // Shimmer that travels across the card as it lands.
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 24);
    ctx.clip();
    this.drawLightSweep(ctx, cardX, cardY, cardW, cardH, Math.min(1, f / 26), 'rgba(255,255,255,');
    ctx.restore();

    // Headline Typography - breaking news colors
    let fontSize = 50;
    if (headline.length > 55) fontSize = 44;
    if (headline.length > 85) fontSize = 38;
    if (headline.length > 115) fontSize = 34;

    ctx.fillStyle = '#b91c1c';
    ctx.font = isEnglish ? `${fontSize}px "RobotoBold", sans-serif` : `bold ${fontSize}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    const maxW = cardW - 80;
    const lines = this.wrapText(ctx, headline, maxW);
    const lineHeight = Math.round(fontSize * (isEnglish ? 1.25 : 1.34));
    const totalTextHeight = lines.length * lineHeight;
    const startY = cardY + 20 + (cardH - 60 - totalTextHeight) / 2;

    this.drawKineticHeadlineText(
      ctx,
      lines,
      width,
      startY,
      lineHeight,
      fontSize,
      '#b91c1c',
      '#f59e0b',
      f,
      'center',
      0,
      progress,
      true
    );
    ctx.restore();

    // 6. Footer Safe Bar (Y: 1765 to 1860)
    this.drawCanvaStudioFooter(ctx, width, progress, strapBg, isEnglish, cutState.cutIdx, numCues, strapAccent);
  }

  /**
   * Broadcast-grade unified 9:16 vertical fullscreen Reel (1080x1920) with theme-specific
   * color schemes, typography, and live television studio graphics (Somoy TV / Jamuna TV / BBC style).
   * Specifically tuned for mobile safe zones (Facebook / Instagram Reels / YouTube Shorts) & ultra-crisp display.
   */
  private renderVerticalFrameWithTheme(
    theme: ReelTheme | string,
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false,
    pacing?: ReelPacingContext
  ): void {
    if (theme === 'canva-studio-a') {
      this.renderCanvaStudioAFrame(ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg, pacing);
      return;
    }
    if (theme === 'canva-studio-b') {
      this.renderCanvaStudioBFrame(ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg, pacing);
      return;
    }
    if (theme === 'canva-studio-c') {
      this.renderCanvaStudioCFrame(ctx, width, height, progress, f, articleImg, logoImg, headline, category, website, isEnglish, hasVideoBg, pacing);
      return;
    }

    // 1. Theme Configuration
    let bgColors = ['#3d0202', '#1a0000', '#0f172a', '#020617'];
    let strapBg = '#b91c1c';
    let strapAccent = '#f59e0b';
    let strapText = isEnglish ? 'BREAKING NEWS • SPECIAL DISPATCH' : 'ব্রেকিং নিউজ | BREAKING NEWS';
    let deskColor = '#fecaca';
    let cardBg = '#ffffff';
    let cardBorderColor = 'rgba(185, 28, 28, 0.4)';
    let headlineColor = '#0f172a';
    let pillBg = '#ef4444';
    let pillText = '#ffffff';
    let pillPrefix = isEnglish ? 'BRIEFING • ' : 'প্রতিবেদন • ';
    let commentPillBg = '#b91c1c';
    let commentPillText = '#ffffff';
    let ambientOrb1 = 'rgba(239, 68, 68, 0.22)';
    let ambientOrb2 = 'rgba(245, 158, 11, 0.18)';

    const activeCategoryKey = theme === 'auto-category' ? resolveCategoryTheme(category) : (typeof theme === 'string' && theme.startsWith('cat-') ? theme : '');
    const catStyle = activeCategoryKey ? CATEGORY_STYLES[activeCategoryKey] : null;

    if (catStyle) {
      bgColors = catStyle.gradientStops;
      strapBg = catStyle.badgeBg;
      strapAccent = catStyle.badgeDot || '#f59e0b';
      strapText = isEnglish ? `${catStyle.id.replace('cat-', '').toUpperCase()} • SPECIAL DISPATCH` : `${catStyle.banglaName} | বিশেষ সংবাদ`;
      deskColor = catStyle.badgeBg;
      cardBorderColor = catStyle.cardBorder;
      headlineColor = catStyle.headlineColor || '#b91c1c';
      pillBg = catStyle.badgeBg;
      pillText = catStyle.badgeText;
      commentPillBg = catStyle.badgeBg;
      commentPillText = catStyle.badgeText;
      ambientOrb1 = catStyle.ambientOrbColor;
      ambientOrb2 = catStyle.ambientOrb2Color;
    } else if (theme === 'breaking-bold') {
      bgColors = ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'];
      strapBg = '#b91c1c';
      strapAccent = '#f59e0b';
      strapText = isEnglish ? 'BREAKING NEWS • SPECIAL DISPATCH' : 'ব্রেকিং নিউজ • SPECIAL DISPATCH';
      deskColor = '#b91c1c';
      cardBg = '#ffffff';
      cardBorderColor = '#b91c1c';
      headlineColor = '#b91c1c';
      pillBg = '#b91c1c';
      pillText = '#ffffff';
      pillPrefix = isEnglish ? 'BREAKING • ' : 'ব্রেকিং • ';
      commentPillBg = '#b91c1c';
      commentPillText = '#ffffff';
      ambientOrb1 = 'rgba(185, 28, 28, 0.22)';
      ambientOrb2 = 'rgba(251, 191, 36, 0.18)';
    } else if (theme === 'dark-cinema') {
      bgColors = ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'];
      strapBg = '#b91c1c';
      strapAccent = '#f59e0b';
      strapText = isEnglish ? 'BREAKING NEWS • SPECIAL DISPATCH' : 'ব্রেকিং নিউজ • SPECIAL DISPATCH';
      deskColor = '#b91c1c';
      cardBg = '#ffffff';
      cardBorderColor = '#b91c1c';
      headlineColor = '#b91c1c';
      pillBg = '#b91c1c';
      pillText = '#ffffff';
      pillPrefix = isEnglish ? 'BREAKING • ' : 'ব্রেকিং • ';
      commentPillBg = '#b91c1c';
      commentPillText = '#ffffff';
      ambientOrb1 = 'rgba(185, 28, 28, 0.22)';
      ambientOrb2 = 'rgba(251, 191, 36, 0.18)';
    } else if (theme === 'viral-gradient') {
      bgColors = ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'];
      strapBg = '#b91c1c';
      strapAccent = '#f59e0b';
      strapText = isEnglish ? 'BREAKING NEWS • VIRAL NOW' : 'ব্রেকিং নিউজ • VIRAL NOW';
      deskColor = '#b91c1c';
      cardBg = '#ffffff';
      cardBorderColor = '#b91c1c';
      headlineColor = '#b91c1c';
      pillBg = '#b91c1c';
      pillText = '#ffffff';
      pillPrefix = isEnglish ? 'BREAKING • ' : 'ব্রেকিং • ';
      commentPillBg = '#b91c1c';
      commentPillText = '#ffffff';
      ambientOrb1 = 'rgba(185, 28, 28, 0.22)';
      ambientOrb2 = 'rgba(251, 191, 36, 0.18)';
    } else if (theme === 'remotion-studio') {
      bgColors = ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'];
      strapBg = '#b91c1c';
      strapAccent = '#f59e0b';
      strapText = isEnglish ? 'BREAKING NEWS • SPECIAL DISPATCH' : 'ব্রেকিংニュー • SPECIAL DISPATCH';
      deskColor = '#b91c1c';
      cardBg = '#ffffff';
      cardBorderColor = '#b91c1c';
      headlineColor = '#b91c1c';
      pillBg = '#b91c1c';
      pillText = '#ffffff';
      pillPrefix = isEnglish ? 'BREAKING • ' : 'ব্রেকিং • ';
      commentPillBg = '#b91c1c';
      commentPillText = '#ffffff';
      ambientOrb1 = 'rgba(185, 28, 28, 0.22)';
      ambientOrb2 = 'rgba(251, 191, 36, 0.18)';
    } else if (theme === 'studio-red') {
      bgColors = ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'];
      strapBg = '#b91c1c';
      strapAccent = '#f59e0b';
      strapText = isEnglish ? 'BREAKING NEWS • SPECIAL DISPATCH' : 'ব্রেকিংニュー • SPECIAL DISPATCH';
      deskColor = '#b91c1c';
      cardBg = '#ffffff';
      cardBorderColor = '#b91c1c';
      headlineColor = '#b91c1c';
      pillBg = '#b91c1c';
      pillText = '#ffffff';
      pillPrefix = isEnglish ? 'BREAKING • ' : 'ব্রেকিং • ';
      commentPillBg = '#b91c1c';
      commentPillText = '#ffffff';
      ambientOrb1 = 'rgba(185, 28, 28, 0.22)';
      ambientOrb2 = 'rgba(251, 191, 36, 0.18)';
    } else if (theme === 'vertical-916') {
      bgColors = ['#b91c1c', '#dc2626', '#7f1d1d', '#450a0a'];
      strapBg = '#b91c1c';
      strapAccent = '#f59e0b';
      strapText = isEnglish ? 'NEWS BRIEFING • SPECIAL REPORT' : 'সংবাদ বিশ্লেষণ • বিশেষ প্রতিবেদন';
      deskColor = '#b91c1c';
      cardBg = '#ffffff';
      cardBorderColor = '#b91c1c';
      headlineColor = '#b91c1c';
      pillBg = '#b91c1c';
      pillText = '#ffffff';
      pillPrefix = isEnglish ? 'BREAKING • ' : 'ব্রেকিং • ';
      commentPillBg = '#b91c1c';
      commentPillText = '#ffffff';
      ambientOrb1 = 'rgba(185, 28, 28, 0.22)';
      ambientOrb2 = 'rgba(251, 191, 36, 0.18)';
    }

    // 1. Overall Background (1080x1920)
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, bgColors[0]);
    bgGrad.addColorStop(0.35, bgColors[1]);
    bgGrad.addColorStop(0.7, bgColors[2]);
    bgGrad.addColorStop(1, bgColors[3]);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // Atmospheric Moving Glow Orbs (Studio Ambiance)
    const orb1X = width * 0.75 + Math.sin(progress * Math.PI * 2) * 55;
    const orb1Y = height * 0.68 + Math.cos(progress * Math.PI * 2) * 40;
    ctx.save();
    ctx.fillStyle = ambientOrb1;
    ctx.beginPath();
    ctx.arc(orb1X, orb1Y, 380, 0, Math.PI * 2);
    ctx.fill();

    const orb2X = width * 0.20 + Math.cos(progress * Math.PI * 2) * 45;
    const orb2Y = height * 0.88 + Math.sin(progress * Math.PI * 2) * 35;
    ctx.fillStyle = ambientOrb2;
    ctx.beginPath();
    ctx.arc(orb2X, orb2Y, 340, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 2. Full-Bleed News Visual Stage (0 to 1100px) with 3-5s cut pacing
    const photoH = 1100;
    const vStageBrand = isEnglish ? 'TRENDING NEWS WORLD' : 'বিডি নিউজ ২৪/৭';
    const vStageCat = isEnglish ? (isEnglishText(category) ? category.toUpperCase() : 'BREAKING NEWS') : (category || 'বিশেষ খবর');
    this.renderStageVisualCut(
      ctx,
      0,
      0,
      width,
      photoH,
      0,
      progress,
      f,
      articleImg,
      hasVideoBg,
      isEnglish,
      vStageBrand,
      vStageCat,
      strapBg,
      strapAccent,
      pacing
    );

    // Top subtle vignette for mobile header bug contrast (Y: 0 to 240)
    const topVig = ctx.createLinearGradient(0, 0, 0, 240);
    topVig.addColorStop(0, 'rgba(0, 0, 0, 0.88)');
    topVig.addColorStop(0.7, 'rgba(0, 0, 0, 0.45)');
    topVig.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = topVig;
    ctx.fillRect(0, 0, width, 240);

    // Bottom cinematic vignette transitioning into the lower third
    const botVig = ctx.createLinearGradient(0, photoH - 260, 0, photoH);
    botVig.addColorStop(0, 'rgba(0, 0, 0, 0)');
    botVig.addColorStop(1, 'rgba(0, 0, 0, 0.94)');
    ctx.fillStyle = botVig;
    ctx.fillRect(0, photoH - 260, width, 260);
    this.drawEditorialCutOverlay(ctx, 0, width, 180, photoH - 18, strapBg, strapAccent, progress, f, isEnglish, articleImg, hasVideoBg, pacing);

    // 3. Top Television Header Bug (Mobile Safe Zone: Y: 95 to 165 - safely below notch/dynamic island)
    ctx.save();
    const logoCenterY = 125;
    const logoRadius = 38;
    if (logoImg) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(80, logoCenterY, logoRadius, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, 80 - logoRadius, logoCenterY - logoRadius, logoRadius * 2, logoRadius * 2);
      ctx.restore();

      // Pulsing outer halo ring
      ctx.strokeStyle = `rgba(255, 255, 255, ${0.45 + Math.sin(f * 0.25) * 0.35})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(80, logoCenterY, logoRadius + 2, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.fillStyle = '#ef4444';
      ctx.beginPath();
      ctx.arc(80, logoCenterY, logoRadius, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 3;
      ctx.stroke();
    }

    // Channel name watermark + Category tag
    const brandText = isEnglish ? 'TRENDING NEWS WORLD' : 'বিডি নিউজ ২৪/৭';
    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '30px "RobotoBold", sans-serif' : 'bold 36px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.95)';
    ctx.shadowBlur = 12;
    ctx.fillText(brandText, 132, logoCenterY);

    // Disclosure that the narration is synthetic (YouTube / Meta expect
    // realistic AI content to be labelled).
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(148, 163, 184, 0.85)';
    ctx.font = isEnglish ? '15px "Roboto", sans-serif' : 'bold 16px "Hind Siliguri", "Roboto", sans-serif';
    ctx.fillText(
      isEnglish ? 'AI-generated narration' : 'AI-ভয়েস নার্শন',
      132,
      logoCenterY + 30
    );

    // Category Badge (Top Right) with Category Marker
    const displayCategory = isEnglish ? (isEnglishText(category) ? category.toUpperCase() : 'BREAKING NEWS') : (category || 'বিশেষ খবর');

    // Which sentence is on screen right now, and how many the reel has in
    // total. Drives the segmented progress rail in the footer.
    const cutState = this.getActiveCutState(progress, f, articleImg, hasVideoBg, pacing);
    const numCues = Math.max(1, pacing?.cutPlan?.length || pacing?.numCuts || 1);
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
    const catLabel = pillPrefix + displayCategory;
    const catTextW = ctx.measureText(catLabel).width;
    const pillW = Math.max(240, catTextW + 55);
    const pillX = width - 45 - pillW;
    const pillY = 98;
    const pillH = 54;

    ctx.fillStyle = pillBg;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = 15;
    ctx.beginPath();
    ctx.roundRect(pillX, pillY, pillW, pillH, 27);
    ctx.fill();
    ctx.shadowBlur = 0;

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const beaconX = pillX + 26;
    const beaconY = pillY + pillH / 2;

    // Static Category Marker Dot (no live-broadcast pulsing)
    ctx.fillStyle = pillText === '#ffffff' ? (catStyle?.badgeDot || '#fbbf24') : pillText;
    ctx.beginPath();
    ctx.arc(beaconX, beaconY, 5.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = pillText;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(catLabel, beaconX + 16, beaconY);
    ctx.restore();

    // Animated Audio Equalizer (Sound Wave in Photo Lower Corner)
    // Dynamic animated frequency bars giving visual feedback that narration is live
    const eqX = width - 210;
    const eqY = photoH - 45;
    const numBars = 7;
    const barW = 8;
    const barGap = 6;

    ctx.save();
    ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
    ctx.beginPath();
    ctx.roundRect(eqX - 18, eqY - 32, numBars * (barW + barGap) + 26, 44, 22);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 1;
    ctx.stroke();

    for (let i = 0; i < numBars; i++) {
      const hScale = Math.abs(Math.sin(f * 0.25 + i * 0.85) * 0.7 + Math.cos(f * 0.18 - i * 0.45) * 0.3);
      const bH = Math.max(8, Math.round(hScale * 26));
      const bX = eqX + i * (barW + barGap);
      const bY = eqY - bH + 2;

      const barGrad = ctx.createLinearGradient(bX, bY, bX, eqY);
      barGrad.addColorStop(0, strapAccent || '#f59e0b');
      barGrad.addColorStop(1, '#ffffff');
      ctx.fillStyle = barGrad;
      ctx.beginPath();
      ctx.roundRect(bX, bY, barW, bH, 4);
      ctx.fill();
    }
    ctx.restore();

    // 4. Smooth Television Broadcast Scrolling Ticker (Y: 1100 to 1176, H: 76)
    const strapY = 1100;
    const strapH = 76;
    this.drawScrollingTicker(ctx, width, strapY, strapH, strapBg, strapAccent, displayCategory, f, isEnglish);

    // 5. Mobile-Optimized Studio Headline Card
    // Safe vertical zone: Y: 1195 to 1570 (Leaves bottom clear for Facebook Reels UI overlay!)
    const entranceFactor = Math.min(1, f / 12);
    const easeOut = 1 - Math.pow(1 - entranceFactor, 3);
    const entranceOffset = (1 - easeOut) * 25; // Smooth slide-up
    const breathingOffset = Math.sin(f * 0.08) * 2; // Subtle organic float

    const cardX = 40;
    const cardY = 1195 + entranceOffset + breathingOffset;
    const cardW = width - 80; // 1000px wide
    const cardH = 375;
    const cardRadius = 24;

    ctx.save();
    // Rich 3D Drop Shadow
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 32;
    ctx.shadowOffsetY = 14;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, cardRadius);
    ctx.fill();

    // Category accent border
    ctx.shadowBlur = 0;
    ctx.strokeStyle = cardBorderColor || 'rgba(185, 28, 28, 0.4)';
    ctx.lineWidth = 3.5;
    ctx.stroke();

    // Top Category Color Bar on the card
    ctx.fillStyle = strapBg;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, 8, [cardRadius, cardRadius, 0, 0]);
    ctx.fill();
    ctx.restore();

    // Dynamic Headline Font Sizing & Safe Text Width (860px max width centered)
    // Constraining to 860px prevents right-side collision with mobile Like/Comment buttons!
    let fontSize = 56;
    if (headline.length > 55) fontSize = 50;
    if (headline.length > 85) fontSize = 44;
    if (headline.length > 115) fontSize = 38;

    ctx.save();
    ctx.font = isEnglish ? `${fontSize}px "RobotoBold", sans-serif` : `bold ${fontSize}px "Hind Siliguri", "Roboto", sans-serif`;

    const maxTextWidth = 860;
    const lines = this.wrapText(ctx, headline, maxTextWidth);
    const lineHeight = Math.round(fontSize * (isEnglish ? 1.25 : 1.34));
    const totalTextHeight = lines.length * lineHeight;
    const startY = cardY + 14 + (cardH - 14 - totalTextHeight) / 2;

    this.drawKineticHeadlineText(
      ctx,
      lines,
      width,
      startY,
      lineHeight,
      fontSize,
      headlineColor || '#b91c1c',
      strapAccent || '#f59e0b',
      f,
      'center',
      0,
      progress,
      true
    );
    ctx.restore();

    // 6. Action & Source Bar (Safe Zone: Y = 1590 to 1650)
    const actionY = 1590;
    const websitePillW = isEnglish ? 430 : 340;
    const editorialPillW = isEnglish ? 420 : 495;
    ctx.save();

    // Website Pill (Left)
    ctx.fillStyle = 'rgba(15, 23, 42, 0.90)';
    ctx.beginPath();
    ctx.roundRect(40, actionY, websitePillW, 58, 29);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.arc(75, actionY + 29, 6, 0, Math.PI * 2);
    ctx.fill();

    const cleanWebsite = (website || (isEnglish ? 'trendingnews.world' : 'bdnews.site')).toUpperCase();
    ctx.fillStyle = '#f8fafc';
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(cleanWebsite, 95, actionY + 29);

    // Self-Contained Editorial Badge (Right) - Ends at X: 915 to stay clear of Facebook Like button
    const edPillX = width - 40 - 125 - editorialPillW;
    ctx.fillStyle = commentPillBg;
    ctx.beginPath();
    ctx.roundRect(edPillX, actionY, editorialPillW, 58, 29);
    ctx.fill();

    // Editorial briefing vector icon
    ctx.fillStyle = commentPillText;
    const cIconX = edPillX + 34;
    const cIconY = actionY + 29;
    ctx.beginPath();
    ctx.roundRect(cIconX - 10, cIconY - 9, 18, 18, 4);
    ctx.fill();

    ctx.fillStyle = commentPillText;
    ctx.font = isEnglish ? '21px "RobotoBold", sans-serif' : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(isEnglish ? 'Context & Analysis Report' : 'প্রেক্ষাপট ও বিস্তারিত বিশ্লেষণ', cIconX + 18, actionY + 29);
    ctx.restore();

    // 7. Animated Video Progress Bar (Y = 1665)
    const progY = 1665;
    const progW = width - 80;
    const fillW = Math.max(8, progW * Math.min(1, progress));

    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.beginPath();
    ctx.roundRect(40, progY, progW, 6, 3);
    ctx.fill();

    ctx.fillStyle = strapAccent || '#f59e0b';
    ctx.shadowColor = strapAccent || '#f59e0b';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.roundRect(40, progY, fillW, 6, 3);
    ctx.fill();
    ctx.restore();

    // 8. Bottom Mobile Caption Safe Zone (Y: 1680 to 1920)
    // Deep cinematic gradient giving high contrast to Facebook's Page Name, Follow button, and Caption
    const bottomVig = ctx.createLinearGradient(0, 1680, 0, height);
    bottomVig.addColorStop(0, 'rgba(0, 0, 0, 0.35)');
    bottomVig.addColorStop(0.35, 'rgba(2, 6, 23, 0.85)');
    bottomVig.addColorStop(1, 'rgba(2, 6, 23, 0.98)');
    ctx.fillStyle = bottomVig;
    ctx.fillRect(0, 1680, width, height - 1680);

    // Brand signature line (non-CTA, monetization-safe)
    const followY = 1715;
    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
    ctx.font = isEnglish ? '20px "RobotoBold", sans-serif' : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const followText = isEnglish ? '🌐 Trending News World • Daily Editorial Desk' : '🌐 BD News 24/7 • ডিজিটাল সংবাদ পরিবেশনা';
    ctx.fillText(followText, width / 2, followY);
    ctx.restore();
  }

  // ============================================================================
  // THEME 1: Studio Red (Breaking News - 1080x1080)
  // ============================================================================
  private renderFrameStudioRed(
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false
  ): void {
    // A. Breaking News Red Gradient Background
    const bgGrad = ctx.createRadialGradient(540, 360, 40, 540, 540, 780);
    bgGrad.addColorStop(0, '#b91c1c');
    bgGrad.addColorStop(0.35, '#dc2626');
    bgGrad.addColorStop(0.7, '#7f1d1d');
    bgGrad.addColorStop(1, '#450a0a');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // Moving ambient light streak
    ctx.save();
    ctx.beginPath();
    const beamOffset = Math.sin(progress * Math.PI) * 60;
    ctx.moveTo(-100, 200 + beamOffset);
    ctx.bezierCurveTo(300, 100 - beamOffset, 800, 450 + beamOffset, 1180, 250);
    ctx.lineWidth = 140;
    ctx.strokeStyle = 'rgba(185, 28, 28, 0.06)';
    ctx.stroke();
    ctx.restore();

    // B. Photo Frame with Ken Burns Zoom (1.0 -> 1.08)
    const photoX = 45;
    const photoY = 88;
    const photoW = 990;
    const photoH = 405;
    const photoRadius = 26;

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
    ctx.shadowBlur = 30;
    ctx.shadowOffsetY = 14;
    ctx.fillStyle = '#1e293b';
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.clip();

    if (hasVideoBg) {
      this.punchVideoStageWindow(ctx, photoX, photoY, photoW, photoH, photoRadius);
    } else if (articleImg) {
      const zoom = 1.0 + progress * 0.08;
      this.drawZoomedImage(ctx, articleImg, photoX, photoY, photoW, photoH, zoom);
    } else {
      const fallbackGrad = ctx.createLinearGradient(photoX, photoY, photoX + photoW, photoY + photoH);
      fallbackGrad.addColorStop(0, '#1e293b');
      fallbackGrad.addColorStop(1, '#090d16');
      ctx.fillStyle = fallbackGrad;
      ctx.fillRect(photoX, photoY, photoW, photoH);

      ctx.fillStyle = '#94a3b8';
      ctx.font = isEnglish ? '28px "RobotoBold", sans-serif' : 'bold 32px "Hind Siliguri", "Roboto", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(isEnglish ? 'Trending News World • Special Report' : 'BD News 24/7 • শীর্ষ সংবাদ', photoX + photoW / 2, photoY + photoH / 2);
    }
    ctx.restore();

    // Crisp White Border around photo
    ctx.save();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.stroke();
    ctx.restore();

    // C. Top Category Badge with Static Editorial Indicator
    ctx.save();
    ctx.font = isEnglish ? '26px "RobotoBold", sans-serif' : 'bold 28px "Hind Siliguri", "Roboto", sans-serif';
    const displayCategory = isEnglish ? (isEnglishText(category) ? category.toUpperCase() : 'SPECIAL REPORT') : (category || 'SPECIAL REPORT');

    ctx.beginPath();
    ctx.arc(60, 52, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#f59e0b';
    ctx.shadowColor = '#f59e0b';
    ctx.shadowBlur = 10;
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(displayCategory, 78, 52);

    ctx.font = '500 20px "Roboto", sans-serif';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.textAlign = 'right';
    ctx.fillText(isEnglish ? 'TRENDING NEWS WORLD' : 'BD NEWS 24/7', width - 45, 52);
    ctx.restore();

    // D. Centered Brand Bar (Logo + Brand Name)
    const brandCenterY = 545;
    const logoSize = 72;
    ctx.save();
    ctx.font = isEnglish ? '36px "RobotoBold", sans-serif' : 'bold 44px "Hind Siliguri", "Roboto", sans-serif';
    const brandText = isEnglish ? 'TRENDING NEWS WORLD' : 'বিডি নিউজ ২৪/৭';
    const brandTextWidth = ctx.measureText(brandText).width;
    const brandGap = 18;
    const totalBrandWidth = logoSize + brandGap + brandTextWidth;
    const brandStartX = (width - totalBrandWidth) / 2;
    const logoX = brandStartX;
    const textX = brandStartX + logoSize + brandGap;

    if (logoImg) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(logoX + logoSize / 2, brandCenterY, logoSize / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, logoX, brandCenterY - logoSize / 2, logoSize, logoSize);
      ctx.restore();

      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(logoX + logoSize / 2, brandCenterY, logoSize / 2, 0, Math.PI * 2);
      ctx.stroke();
    } else if (isEnglish) {
      ctx.save();
      ctx.fillStyle = '#e11d48';
      ctx.beginPath();
      ctx.arc(logoX + logoSize / 2, brandCenterY, logoSize / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(logoX + logoSize / 2, brandCenterY, 14, logoSize / 2 - 6, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(logoX + 8, brandCenterY);
      ctx.lineTo(logoX + logoSize - 8, brandCenterY);
      ctx.stroke();
      ctx.restore();
    }

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.9)';
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 3;
    ctx.fillText(brandText, textX, brandCenterY + 1);
    ctx.restore();

    // E. Ultra-Clear White Headline Card
    const cardX = 45;
    const targetCardY = 600;
    const animOffset = Math.max(0, (1 - Math.min(1, progress * 4)) * 30);
    const cardY = targetCardY + animOffset;
    const cardW = 990;
    const cardH = 305;
    const cardRadius = 32;

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.75)';
    ctx.shadowBlur = 35;
    ctx.shadowOffsetY = 15;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, cardRadius);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.strokeStyle = 'rgba(180, 0, 0, 0.15)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();

    // Headline Text
    ctx.save();
    ctx.fillStyle = isEnglish ? '#0b1329' : '#800000';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    const maxTextWidth = cardW - 84;
    let fontSize = 52;
    if (headline.length > 60) fontSize = 48;
    if (headline.length > 85) fontSize = 44;
    if (headline.length > 115) fontSize = 40;
    if (headline.length > 145) fontSize = 35;
    if (headline.length > 180) fontSize = 31;

    ctx.font = isEnglish ? `${fontSize}px "RobotoBold", sans-serif` : `bold ${fontSize}px "Hind Siliguri", "Roboto", sans-serif`;
    const lines = this.wrapText(ctx, headline, maxTextWidth);
    const lineHeight = Math.round(fontSize * (isEnglish ? 1.25 : 1.38));
    const totalTextHeight = lines.length * lineHeight;
    const startY = cardY + (cardH - totalTextHeight) / 2;

    this.drawKineticHeadlineText(
      ctx,
      lines,
      width,
      startY,
      lineHeight,
      fontSize,
      '#7f1d1d',
      '#ef4444',
      f,
      'center',
      0,
      progress,
      true
    );
    ctx.restore();

    // F. Bottom Footer Bar
    const footerY = 948;
    const footerH = 54;

    ctx.save();
    const followW = isEnglish ? 460 : 390;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.beginPath();
    ctx.roundRect(45, footerY, followW, footerH, 27);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const iconRadius = 13;
    const iconCenterX = 45 + 24;
    const iconCenterY = footerY + footerH / 2;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.15)';
    ctx.beginPath();
    ctx.arc(iconCenterX, iconCenterY, iconRadius, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.arc(iconCenterX, iconCenterY, 5, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '500 18px "Noto Sans Bengali", sans-serif';
    ctx.fillStyle = '#cbd5e1';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('News Desk :', iconCenterX + iconRadius + 10, iconCenterY);

    const cleanWebsite = (website || (isEnglish ? 'trendingnews.world' : 'bdnews.site')).toLowerCase();
    ctx.font = '18px "RobotoBold", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(cleanWebsite, iconCenterX + iconRadius + (isEnglish ? 120 : 130), iconCenterY);
    ctx.restore();

    ctx.save();
    const ribbonW = isEnglish ? 275 : 500;
    const ribbonX = width - 45 - ribbonW;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.roundRect(ribbonX, footerY, ribbonW, footerH, 16);
    ctx.fill();

    ctx.strokeStyle = 'rgba(203, 213, 225, 0.8)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Editorial badge icon
    ctx.fillStyle = '#1e293b';
    const cIconX = ribbonX + 28;
    const cIconY = footerY + footerH / 2;
    ctx.beginPath();
    ctx.roundRect(cIconX - 9, cIconY - 8, 16, 16, 3);
    ctx.fill();

    ctx.fillStyle = '#1e293b';
    ctx.font = isEnglish ? '18px "RobotoBold", sans-serif' : 'bold 21px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      isEnglish ? 'Editorial Analysis Report' : 'সংবাদ ও প্রেক্ষাপট বিশ্লেষণ',
      cIconX + (isEnglish ? 14 : 18),
      footerY + footerH / 2 + 1
    );
    ctx.restore();
  }

  // ============================================================================
  // THEME 2: Breaking News (ব্রেকিং নিউজ - 1080x1080)
  // ============================================================================
  private renderFrameBreakingBold(
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false
  ): void {
    // A. Breaking News Red Background
    const bgRad = ctx.createRadialGradient(540, 540, 60, 540, 540, 750);
    bgRad.addColorStop(0, '#b91c1c');
    bgRad.addColorStop(0.5, '#dc2626');
    bgRad.addColorStop(1, '#7f1d1d');
    ctx.fillStyle = bgRad;
    ctx.fillRect(0, 0, width, height);

    // Bold breaking banner scan across bottom
    ctx.save();
    ctx.fillStyle = 'rgba(251, 191, 36, 0.08)';
    const scanY = 500 + Math.sin(progress * Math.PI * 2) * 200;
    ctx.fillRect(0, scanY, width, 18);
    ctx.restore();

    // B. Top Flashing Breaking Banner
    ctx.save();
    ctx.fillStyle = '#b91c1c';
    ctx.fillRect(0, 0, width, 85);
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(0, 80, width, 6);

    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '30px "RobotoBold", sans-serif' : 'bold 36px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
    ctx.shadowBlur = 10;
    ctx.fillText(isEnglish ? '⚡ NEWS BRIEFING ⚡' : '⚡ সংবাদ প্রতিবেদন ⚡', width / 2, 42);
    ctx.restore();

    // C. Photo Box with Gold & Crimson Dual Border
    const photoX = 40;
    const photoY = 115;
    const photoW = 1000;
    const photoH = 420;
    const photoRadius = 24;

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
    ctx.shadowBlur = 30;
    ctx.fillStyle = '#1e1b4b';
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.clip();

    if (hasVideoBg || articleImg) {
      if (hasVideoBg) {
        this.punchVideoStageWindow(ctx, photoX, photoY, photoW, photoH, photoRadius);
      } else if (articleImg) {
        const zoom = 1.0 + progress * 0.07;
        const panY = -progress * 15;
        this.drawZoomedImage(ctx, articleImg, photoX, photoY, photoW, photoH, zoom, panY);
      }

      // Vignette gradient over bottom of photo
      const vig = ctx.createLinearGradient(0, photoY + photoH - 120, 0, photoY + photoH);
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, 'rgba(0,0,0,0.75)');
      ctx.fillStyle = vig;
      ctx.fillRect(photoX, photoY + photoH - 120, photoW, 120);
    } else {
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(photoX, photoY, photoW, photoH);
    }
    ctx.restore();

    // Dual Border
    ctx.save();
    ctx.strokeStyle = '#facc15';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.stroke();

    ctx.strokeStyle = '#dc2626';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();

    // Channel Brand in photo
    if (logoImg) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(photoX + 48, photoY + 48, 30, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, photoX + 18, photoY + 18, 60, 60);
      ctx.restore();
    }
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '24px "RobotoBold", sans-serif' : 'bold 26px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.9)';
    ctx.shadowBlur = 8;
    ctx.fillText(isEnglish ? 'TRENDING NEWS WORLD' : 'BD NEWS 24/7', photoX + 90, photoY + 48);
    ctx.restore();

    // D. High-Visibility Headline Box
    const boxX = 40;
    const boxY = 560;
    const boxW = 1000;
    const boxH = 360;
    const boxRadius = 28;

    ctx.save();
    const boxGrad = ctx.createLinearGradient(boxX, boxY, boxX + boxW, boxY + boxH);
    boxGrad.addColorStop(0, '#991b1b');
    boxGrad.addColorStop(0.5, '#7f1d1d');
    boxGrad.addColorStop(1, '#450a0a');
    ctx.fillStyle = boxGrad;
    ctx.shadowColor = 'rgba(0,0,0,0.85)';
    ctx.shadowBlur = 35;
    ctx.shadowOffsetY = 15;
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, boxH, boxRadius);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(250, 204, 21, 0.45)';
    ctx.lineWidth = 3;
    ctx.stroke();

    // Yellow side bar
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.roundRect(boxX + 15, boxY + 20, 10, boxH - 40, 5);
    ctx.fill();
    ctx.restore();

    // Headline Text with Yellow Accent
    ctx.save();
    const maxTextWidth = boxW - 120;
    let fontSize = 52;
    if (headline.length > 60) fontSize = 48;
    if (headline.length > 85) fontSize = 44;
    if (headline.length > 115) fontSize = 39;
    if (headline.length > 145) fontSize = 34;

    ctx.font = isEnglish ? `${fontSize}px "RobotoBold", sans-serif` : `bold ${fontSize}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    const lines = this.wrapText(ctx, headline, maxTextWidth);
    const lineHeight = Math.round(fontSize * (isEnglish ? 1.25 : 1.38));
    const totalTextHeight = lines.length * lineHeight;
    const startY = boxY + (boxH - totalTextHeight) / 2;

    lines.forEach((l, i) => {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.9)';
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 3;
      ctx.fillStyle = '#ffffff';
      ctx.fillText(l, boxX + 45, startY + i * lineHeight);
    });
    ctx.restore();

    // E. Bottom Ticker Strap
    ctx.save();
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 955, width, 70);
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(0, 950, width, 5);

    const tickerOffset = (progress * 300) % 600;
    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '20px "RobotoBold", sans-serif' : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      isEnglish
        ? '🔹 TRENDING NEWS WORLD • DAILY EDITORIAL BRIEFING • CONTEXT & IN-DEPTH ANALYSIS 🔹'
        : '🔹 BD NEWS 24/7 • শীর্ষ সংবাদ ও প্রেক্ষাপট বিশ্লেষণ • প্রতিদিন প্রতিবেদন 🔹',
      width / 2 - tickerOffset + 150,
      990
    );
    ctx.restore();
  }

  // ============================================================================
  // THEME 3: Cinematic Dark Cyber (Breaking News - 1080x1080)
  // ============================================================================
  private renderFrameDarkCinema(
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false
  ): void {
    // A. Obsidian Background with Ambient Red Glow
    const bgRad = ctx.createRadialGradient(540, 200, 60, 540, 540, 800);
    bgRad.addColorStop(0, '#b91c1c');
    bgRad.addColorStop(0.5, '#7f1d1d');
    bgRad.addColorStop(1, '#450a0a');
    ctx.fillStyle = bgRad;
    ctx.fillRect(0, 0, width, height);

    // B. Top Category Badge & Minimalist Brand
    ctx.save();
    ctx.fillStyle = 'rgba(185, 28, 28, 0.15)';
    ctx.beginPath();
    ctx.roundRect(45, 28, 240, 46, 23);
    ctx.fill();
    ctx.strokeStyle = 'rgba(185, 28, 28, 0.45)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(68, 51, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#f59e0b';
    ctx.fill();

    ctx.fillStyle = '#f59e0b';
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const catText = isEnglish ? (isEnglishText(category) ? category.toUpperCase() : 'WORLD DESK') : (category || 'ব্রেকিং');
    ctx.fillText(catText, 86, 51);

    ctx.fillStyle = '#fbbf24';
    ctx.font = 'bold 18px monospace';
    ctx.textAlign = 'right';
    ctx.fillText(isEnglish ? 'BREAKING NEWS WORLD' : 'ব্রেকিং নিউজ বিশ্ব', width - 45, 51);
    ctx.restore();

    // C. Letterboxed Photo Frame
    const photoX = 45;
    const photoY = 95;
    const photoW = 990;
    const photoH = 440;
    const photoRadius = 24;

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
    ctx.shadowBlur = 28;
    ctx.fillStyle = '#1e293b';
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.clip();

    if (hasVideoBg) {
      this.punchVideoStageWindow(ctx, photoX, photoY, photoW, photoH, photoRadius);
    } else if (articleImg) {
      const zoom = 1.0 + progress * 0.08;
      this.drawZoomedImage(ctx, articleImg, photoX, photoY, photoW, photoH, zoom);
    } else {
      ctx.fillStyle = '#090d16';
      ctx.fillRect(photoX, photoY, photoW, photoH);
    }

    // Subtle scanline overlay
    ctx.fillStyle = 'rgba(6, 182, 212, 0.03)';
    for (let y = photoY; y < photoY + photoH; y += 8) {
      ctx.fillRect(photoX, y, photoW, 2);
    }
    ctx.restore();

    // Cyan Border
    ctx.save();
    ctx.strokeStyle = 'rgba(6, 182, 212, 0.4)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.stroke();
    ctx.restore();

    // D. Center Brand Shield
    const brandCenterY = 580;
    const logoSize = 64;
    ctx.save();
    if (logoImg) {
      ctx.beginPath();
      ctx.arc(width / 2 - 110, brandCenterY, logoSize / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, width / 2 - 110 - logoSize / 2, brandCenterY - logoSize / 2, logoSize, logoSize);
    }
    ctx.restore();

    ctx.save();
    ctx.fillStyle = '#f8fafc';
    ctx.font = isEnglish ? '36px "RobotoBold", sans-serif' : 'bold 38px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(isEnglish ? 'TRENDING NEWS WORLD' : 'বিডি নিউজ ২৪/৭', width / 2 - 60, brandCenterY + 2);
    ctx.restore();

    // E. Frosted Dark Glass Headline Card
    const cardX = 45;
    const cardY = 635;
    const cardW = 990;
    const cardH = 270;
    const cardRadius = 24;

    ctx.save();
    ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
    ctx.shadowBlur = 30;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, cardRadius);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(6, 182, 212, 0.35)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Cyan Quote Accent
    ctx.fillStyle = '#06b6d4';
    ctx.font = 'bold 64px serif';
    ctx.fillText('“', cardX + 30, cardY + 65);
    ctx.restore();

    // Text
    ctx.save();
    const maxTextWidth = cardW - 140;
    let fontSize = 48;
    if (headline.length > 60) fontSize = 44;
    if (headline.length > 85) fontSize = 40;
    if (headline.length > 115) fontSize = 36;
    if (headline.length > 145) fontSize = 32;

    ctx.font = isEnglish ? `${fontSize}px "RobotoBold", sans-serif` : `bold ${fontSize}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.fillStyle = '#f8fafc';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    const lines = this.wrapText(ctx, headline, maxTextWidth);
    const lineHeight = Math.round(fontSize * (isEnglish ? 1.25 : 1.38));
    const totalTextHeight = lines.length * lineHeight;
    const startY = cardY + (cardH - totalTextHeight) / 2;

    this.drawKineticHeadlineText(
      ctx,
      lines,
      width,
      startY,
      lineHeight,
      fontSize,
      '#ffffff',
      '#f59e0b',
      f,
      'left',
      cardX + 75,
      progress
    );
    ctx.restore();

    // F. Footer
    ctx.save();
    const footerY = 935;
    const leftPillW = isEnglish ? 450 : 340;
    const rightPillW = isEnglish ? 280 : 540;
    ctx.fillStyle = 'rgba(6, 182, 212, 0.12)';
    ctx.beginPath();
    ctx.roundRect(45, footerY, leftPillW, 50, 25);
    ctx.fill();
    ctx.strokeStyle = 'rgba(185, 28, 28, 0.5)';
    ctx.lineWidth = 1;
    ctx.stroke();

    const cleanWebsite = (website || (isEnglish ? 'trendingnews.world' : 'bdnews.site')).toLowerCase();
    ctx.fillStyle = '#f59e0b';
    ctx.font = '18px "RobotoBold", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('🌐 ' + cleanWebsite, 75, footerY + 25);

    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.beginPath();
    ctx.roundRect(width - 45 - rightPillW, footerY, rightPillW, 50, 25);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = '#e2e8f0';
    ctx.font = isEnglish ? '18px "RobotoBold", sans-serif' : 'bold 20px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(
      isEnglish ? '📰 Editorial Briefing' : '📰 বিশেষ প্রতিবেদন ও বিশ্লেষণ',
      width - 45 - rightPillW / 2,
      footerY + 25
    );
    ctx.restore();
  }

  // ============================================================================
  // UNIVERSAL ANIMATED CATEGORY REEL FRAME (1080x1080 - 13 CATEGORIES)
  // ============================================================================
  private renderCategoryReelFrame(
    style: CategoryReelStyle,
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false
  ): void {
    // A. Multi-stop Category Background Gradient
    const bgGrad = ctx.createLinearGradient(0, 0, width, height);
    bgGrad.addColorStop(0, style.gradientStops[0]);
    bgGrad.addColorStop(0.35, style.gradientStops[1]);
    bgGrad.addColorStop(0.7, style.gradientStops[2]);
    bgGrad.addColorStop(1, style.gradientStops[3]);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // B. Atmospheric Moving Glow Orbs (Subtle Studio Broadcast Ambiance)
    const orb1X = width * 0.75 + Math.sin(progress * Math.PI * 2) * 50;
    const orb1Y = height * 0.18 + Math.cos(progress * Math.PI * 2) * 30;
    ctx.save();
    ctx.fillStyle = style.ambientOrbColor;
    ctx.beginPath();
    ctx.arc(orb1X, orb1Y, 360, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    const orb2X = width * 0.22 + Math.cos(progress * Math.PI * 2) * 45;
    const orb2Y = height * 0.82 + Math.sin(progress * Math.PI * 2) * 35;
    ctx.save();
    ctx.fillStyle = style.ambientOrb2Color;
    ctx.beginPath();
    ctx.arc(orb2X, orb2Y, 320, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // C. Top Category Badge with Animated Editorial Beacon
    const displayCategory = isEnglish
      ? (isEnglishText(category) && category !== 'সাধারণ' ? category.toUpperCase() : 'BREAKING NEWS')
      : (category || style.banglaName || 'সংবাদ').trim();
    ctx.save();
    ctx.font = isEnglish ? '24px "RobotoBold", sans-serif' : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
    const textWidth = ctx.measureText(displayCategory).width;
    const badgeW = Math.max(isEnglish ? 240 : 220, textWidth + 80);
    const badgeH = 48;
    const badgeX = 50;
    const badgeY = 28;

    // Badge Pill
    ctx.fillStyle = style.badgeBg;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.4)';
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 4;
    ctx.beginPath();
    ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 24);
    ctx.fill();
    ctx.shadowBlur = 0;

    // Pulsing Beacon Core Dot
    const pulseR = 5.5 + Math.sin(f * 0.35) * 1.8;
    const beaconX = badgeX + 26;
    const beaconY = badgeY + badgeH / 2;
    ctx.fillStyle = style.badgeDot;
    ctx.shadowColor = style.badgeDot;
    ctx.shadowBlur = 10 + Math.sin(f * 0.35) * 6;
    ctx.beginPath();
    ctx.arc(beaconX, beaconY, pulseR, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    // Expanding Beacon Ripple Ring (1s period)
    const ripplePhase = (f % 24) / 24;
    const rippleR = 5.5 + ripplePhase * 14;
    const rippleAlpha = Math.max(0, 0.65 * (1 - ripplePhase));
    ctx.strokeStyle = `rgba(255, 255, 255, ${rippleAlpha})`;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(beaconX, beaconY, rippleR, 0, Math.PI * 2);
    ctx.stroke();

    // Badge Category Text
    ctx.fillStyle = style.badgeText;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(displayCategory, beaconX + 16, beaconY);

    // Top Right Brand Tag
    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'right';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
    ctx.shadowBlur = 8;
    ctx.fillText(isEnglish ? 'DIGITAL EDITION' : 'ডিজিটাল সংস্করণ', width - 50, beaconY);
    ctx.restore();

    // D. Floating 3D Framed Visual Stage
    const floatY = hasVideoBg ? 0 : Math.sin(progress * Math.PI * 2) * 5;
    const photoX = 50;
    const photoY = 95 + floatY;
    const photoW = 980;
    const photoH = 410;
    const photoRadius = 28;

    // Photo Box Drop Shadow
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
    ctx.shadowBlur = 35;
    ctx.shadowOffsetY = 15;
    ctx.fillStyle = '#1e293b';
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.fill();
    ctx.restore();

    // Photo Image or Video Window
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.clip();

    if (hasVideoBg) {
      this.punchVideoStageWindow(ctx, photoX, photoY, photoW, photoH, photoRadius);
    } else if (articleImg) {
      const zoom = 1.0 + progress * 0.08;
      const panY = Math.sin(progress * Math.PI) * 10;
      this.drawZoomedImage(ctx, articleImg, photoX, photoY, photoW, photoH, zoom, panY);
    } else {
      ctx.fillStyle = '#1e1b4b';
      ctx.fillRect(photoX, photoY, photoW, photoH);
    }
    ctx.restore();

    // 8px White Photo Border with Animated Specular Shimmer Sweep
    ctx.save();
    const gleamPos = ((f * 20) % (photoW + 400)) - 200;
    const borderGrad = ctx.createLinearGradient(
      photoX + gleamPos - 120,
      photoY,
      photoX + gleamPos + 120,
      photoY + photoH
    );
    borderGrad.addColorStop(0, '#ffffff');
    borderGrad.addColorStop(0.5, style.shimmerColor);
    borderGrad.addColorStop(1, '#ffffff');
    ctx.strokeStyle = borderGrad;
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.stroke();
    ctx.restore();

    // E. Center Brand Section with Dynamic Logo + Channel Typography
    const brandCenterY = 538;
    const logoSize = 68;
    const brandText = isEnglish ? 'TRENDING NEWS WORLD' : 'বিডি নিউজ ২৪/৭';
    ctx.save();
    ctx.font = isEnglish ? '36px "RobotoBold", sans-serif' : 'bold 42px "Hind Siliguri", "Roboto", sans-serif';
    const brandTextWidth = ctx.measureText(brandText).width;
    const brandGap = 16;
    const totalBrandWidth = logoSize + brandGap + brandTextWidth;
    const brandStartX = (width - totalBrandWidth) / 2;
    const logoCenterX = brandStartX + logoSize / 2;
    const textStartX = brandStartX + logoSize + brandGap;

    if (logoImg) {
      // Circular Logo
      ctx.save();
      ctx.beginPath();
      ctx.arc(logoCenterX, brandCenterY, logoSize / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(
        logoImg,
        logoCenterX - logoSize / 2,
        brandCenterY - logoSize / 2,
        logoSize,
        logoSize
      );
      ctx.restore();

      // Pulsing Logo Halo Ring
      ctx.strokeStyle = `rgba(255, 255, 255, ${0.45 + Math.sin(f * 0.25) * 0.3})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(logoCenterX, brandCenterY, logoSize / 2 + 3, 0, Math.PI * 2);
      ctx.stroke();
    } else if (isEnglish) {
      // Clean Globe Vector Emblem Fallback
      ctx.save();
      ctx.fillStyle = '#e11d48';
      ctx.beginPath();
      ctx.arc(logoCenterX, brandCenterY, logoSize / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(logoCenterX, brandCenterY, 12, logoSize / 2 - 6, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(logoCenterX - logoSize / 2 + 6, brandCenterY);
      ctx.lineTo(logoCenterX + logoSize / 2 - 6, brandCenterY);
      ctx.stroke();
      ctx.restore();
    }

    // Brand Name Typography
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 12;
    ctx.fillText(brandText, textStartX, brandCenterY + 2);
    ctx.restore();

    // F. Headline White Card with Smooth Slide Entrance and Organic Float
    // Smooth ease-out entrance during first 12 frames (0.5s at 24fps)
    const entranceFactor = Math.min(1, f / 12);
    const easeOut = 1 - Math.pow(1 - entranceFactor, 3);
    const entranceOffset = (1 - easeOut) * 35; // Slides up from +35px
    const breathingOffset = Math.sin(f * 0.08) * 3; // Gentle organic hover
    const cardX = 50;
    const cardY = 600 + entranceOffset + breathingOffset;
    const cardW = 980;
    const cardH = 300;
    const cardRadius = 32;

    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
    ctx.shadowBlur = 35;
    ctx.shadowOffsetY = 15;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, cardRadius);
    ctx.fill();

    // Subtle category border accent
    ctx.shadowBlur = 0;
    ctx.strokeStyle = style.cardBorder;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.restore();

    // Headline Typography
    ctx.save();
    const maxTextWidth = cardW - 80;
    let fontSize = 52;
    if (headline.length > 60) fontSize = 48;
    if (headline.length > 85) fontSize = 44;
    if (headline.length > 115) fontSize = 40;
    if (headline.length > 145) fontSize = 35;

    ctx.font = isEnglish ? `${fontSize}px "RobotoBold", sans-serif` : `bold ${fontSize}px "Hind Siliguri", "Roboto", sans-serif`;

    const lines = this.wrapText(ctx, headline, maxTextWidth);
    const lineHeight = Math.round(fontSize * (isEnglish ? 1.25 : 1.38));
    const totalTextHeight = lines.length * lineHeight;
    const startY = cardY + (cardH - totalTextHeight) / 2;

    this.drawKineticHeadlineText(
      ctx,
      lines,
      width,
      startY,
      lineHeight,
      fontSize,
      style.headlineColor || '#b91c1c',
      style.badgeDot || style.badgeBg || '#f59e0b',
      f,
      'center',
      0,
      progress,
      true
    );
    ctx.restore();

    // G. Footer Action Buttons with Interactive Feedback
    ctx.save();
    const footerY = 935;

    // Website Pill (Left)
    const cleanWebsite = (website || (isEnglish ? 'trendingnews.world' : 'bdnews.site')).toLowerCase();
    const leftPillW = isEnglish ? 460 : 340;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.beginPath();
    ctx.roundRect(50, footerY, leftPillW, 52, 26);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Amber Globe Dot
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.arc(80, footerY + 26, 5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '20px "RobotoBold", sans-serif' : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(cleanWebsite, 98, footerY + 26);

    // Call-To-Action Pill (Right) with Attention Bounce
    const btnFloat = Math.sin(f * 0.22) * 2;
    const rightPillW = isEnglish ? 300 : 540;
    const rightPillX = width - 50 - rightPillW;
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.4)';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 3;
    ctx.beginPath();
    ctx.roundRect(rightPillX, footerY + btnFloat, rightPillW, 52, 26);
    ctx.fill();
    ctx.shadowBlur = 0;

    // Editorial Badge Icon
    ctx.fillStyle = style.gradientStops[1];
    const cIconX = rightPillX + (isEnglish ? 28 : 34);
    const cIconY = footerY + btnFloat + 26;
    ctx.beginPath();
    ctx.roundRect(cIconX - 9, cIconY - 8, 16, 16, 3);
    ctx.fill();

    ctx.fillStyle = style.gradientStops[0];
    ctx.font = isEnglish ? '20px "RobotoBold", sans-serif' : 'bold 21px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(isEnglish ? 'Special Editorial Report' : 'সংবাদ বিশ্লেষণ ও প্রেক্ষাপট', cIconX + 16, cIconY);
    ctx.restore();
  }

  // ============================================================================
  // THEME 4: Viral Social Mesh (Breaking News Grids - 1080x1080)
  // ============================================================================
  private renderFrameViralGradient(
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false
  ): void {
    // Breaking News gradient: [#b91c1c, #dc2626, #7f1d1d, #450a0a]
    const bgGrad = ctx.createRadialGradient(540, 360, 40, 540, 540, 780);
    bgGrad.addColorStop(0, '#b91c1c');
    bgGrad.addColorStop(0.35, '#dc2626');
    bgGrad.addColorStop(0.7, '#7f1d1d');
    bgGrad.addColorStop(1, '#450a0a');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // Brand badge
    ctx.save();
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.roundRect(45, 28, 240, 46, 23);
    ctx.fill();
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(68, 51, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#f59e0b';
    ctx.fill();

    ctx.fillStyle = '#f59e0b';
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(isEnglish ? 'WORLD' : 'বিশ্ব', 86, 51);

    ctx.fillStyle = '#fbbf24';
    ctx.font = 'bold 18px monospace';
    ctx.textAlign = 'right';
    ctx.fillText(isEnglish ? 'BREAKING NEWS' : 'ব্রেকিং নিউজ', width - 45, 51);
    ctx.restore();

    // Headline card
    ctx.save();
    ctx.fillStyle = 'rgba(185, 28, 28, 0.9)';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 35;
    ctx.shadowOffsetY = 15;
    ctx.beginPath();
    ctx.roundRect(45, 140, 1010, 340, 24);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
    ctx.lineWidth = 3;
    ctx.stroke();

    // Yellow accent bar
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.roundRect(75, 160, 10, 300, 5);
    ctx.fill();

    // Headline text
    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '36px "RobotoBold", sans-serif' : 'bold 38px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.9)';
    ctx.shadowBlur = 10;

    const maxHeadlineW = 960;
    const lines = this.wrapText(ctx, headline, maxHeadlineW);
    const baseFontSize = isEnglish ? 36 : 38;
    const lineHeight = Math.round(baseFontSize * 1.38);
    const totalHeight = lines.length * lineHeight;
    const startY = 140 + (340 - totalHeight) / 2;

    lines.forEach((l, i) => {
      ctx.fillText(l, 95, startY + i * lineHeight);
    });
    ctx.restore();
  }

  // ============================================================================
  // THEME 5: Vertical Fullscreen Breaking News (9:16 - 1080x1920)
  // ============================================================================
  private renderFrameVertical916(
    ctx: any,
    width: number,
    height: number,
    progress: number,
    f: number,
    articleImg: any,
    logoImg: any,
    headline: string,
    category: string,
    website: string,
    isEnglish: boolean = false,
    hasVideoBg: boolean = false
  ): void {
    // A. 9:16 Vertical Breaking News Gradient Background (1080x1920)
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, '#b91c1c');
    bgGrad.addColorStop(0.3, '#dc2626');
    bgGrad.addColorStop(0.65, '#7f1d1d');
    bgGrad.addColorStop(1, '#450a0a');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // B. Top Header Section (y: 60 - 310)
    if (logoImg) {
      ctx.save();
      const logoRadius = 55;
      const logoCenterY = 125;
      ctx.beginPath();
      ctx.arc(width / 2, logoCenterY, logoRadius, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, width / 2 - logoRadius, logoCenterY - logoRadius, logoRadius * 2, logoRadius * 2);
      ctx.restore();

      ctx.save();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(width / 2, logoCenterY, logoRadius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '40px "RobotoBold", sans-serif' : 'bold 46px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.9)';
    ctx.shadowBlur = 12;
    ctx.fillText(isEnglish ? 'TRENDING NEWS WORLD' : 'বিডি নিউজ ২৪/৭', width / 2, 225);

    // Editorial pill - breaking news aesthetic
    ctx.fillStyle = '#b91c1c';
    ctx.beginPath();
    ctx.roundRect(width / 2 - 140, 255, 280, 48, 24);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(width / 2 - 100, 279, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();

    const displayCategory = isEnglish ? (isEnglishText(category) ? category.toUpperCase() : 'BREAKING NEWS') : category;
    ctx.fillStyle = '#ffffff';
    ctx.font = isEnglish ? '22px "RobotoBold", sans-serif' : 'bold 24px "Hind Siliguri", "Roboto", sans-serif';
    ctx.fillText(isEnglish ? 'BREAKING • ' + displayCategory : 'BREAKING NEWS • ' + category, width / 2 + 10, 279);
    ctx.restore();

    // C. Massive Central Photo Box (1000x880)
    const photoX = 40;
    const photoY = 330;
    const photoW = 1000;
    const photoH = 880;
    const photoRadius = 36;

    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.85)';
    ctx.shadowBlur = 40;
    ctx.shadowOffsetY = 20;
    ctx.fillStyle = '#1e293b';
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.clip();

    if (hasVideoBg || articleImg) {
      if (hasVideoBg) {
        this.punchVideoStageWindow(ctx, photoX, photoY, photoW, photoH, photoRadius);
      } else if (articleImg) {
        const zoom = 1.0 + progress * 0.08;
        this.drawZoomedImage(ctx, articleImg, photoX, photoY, photoW, photoH, zoom);
      }

      // Dark vignette gradient at bottom
      const vig = ctx.createLinearGradient(0, photoY + photoH - 180, 0, photoY + photoH);
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, 'rgba(0,0,0,0.8)');
      ctx.fillStyle = vig;
      ctx.fillRect(photoX, photoY + photoH - 180, photoW, 180);
    } else {
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(photoX, photoY, photoW, photoH);
    }
    ctx.restore();

    // 8px White Border
    ctx.save();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.roundRect(photoX, photoY, photoW, photoH, photoRadius);
    ctx.stroke();
    ctx.restore();

    // D. Lower-Third White Headline Card (1000x440)
    const cardX = 40;
    const cardY = 1245;
    const cardW = 1000;
    const cardH = 440;
    const cardRadius = 36;

    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0,0,0,0.85)';
    ctx.shadowBlur = 40;
    ctx.shadowOffsetY = 20;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, cardRadius);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(185, 28, 28, 0.2)';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.restore();

    // Headline Text
    ctx.save();
    const maxTextWidth = cardW - 100;
    let fontSize = 54;
    if (headline.length > 60) fontSize = 50;
    if (headline.length > 85) fontSize = 46;
    if (headline.length > 115) fontSize = 42;
    if (headline.length > 145) fontSize = 38;

    ctx.font = isEnglish ? `${fontSize}px "RobotoBold", sans-serif` : `bold ${fontSize}px "Hind Siliguri", "Roboto", sans-serif`;
    ctx.fillStyle = isEnglish ? '#1e293b' : '#b91c1c';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    const lines = this.wrapText(ctx, headline, maxTextWidth);
    const lineHeight = Math.round(fontSize * (isEnglish ? 1.25 : 1.4));
    const totalTextHeight = lines.length * lineHeight;
    const startY = cardY + (cardH - totalTextHeight) / 2;

    lines.forEach((l, i) => {
      ctx.fillText(l, width / 2, startY + i * lineHeight);
    });
    ctx.restore();

    // E. Social Action Pills (y: 1720)
    ctx.save();
    const pillY = 1718;
    const leftPillW = isEnglish ? 460 : 330;
    const rightPillW = isEnglish ? 240 : 570;
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.beginPath();
    ctx.roundRect(40, pillY, leftPillW, 60, 30);
    ctx.fill();

    const cleanWebsite = (website || (isEnglish ? 'trendingnews.world' : 'bdnews.site')).toLowerCase();
    ctx.fillStyle = '#ffffff';
    ctx.font = '22px "RobotoBold", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('🌐 ' + cleanWebsite, 75, pillY + 30);

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.roundRect(width - 40 - rightPillW, pillY, rightPillW, 60, 30);
    ctx.fill();

    ctx.fillStyle = '#1e293b';
    ctx.font = isEnglish ? '20px "RobotoBold", sans-serif' : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(
      isEnglish ? '📰 Editorial Desk' : '📰 তথ্যবহুল সংবাদ বিশ্লেষণ',
      width - 40 - rightPillW / 2,
      pillY + 30
    );

    // Follow Ribbon (y: 1800)
    const ribbonY = 1800;
    ctx.fillStyle = 'rgba(185, 28, 28, 0.2)';
    ctx.beginPath();
    ctx.roundRect(40, ribbonY, 1000, 60, 30);
    ctx.fill();
    ctx.strokeStyle = '#b91c1c';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = '#f59e0b';
    ctx.font = isEnglish ? '20px "RobotoBold", sans-serif' : 'bold 22px "Hind Siliguri", "Roboto", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(isEnglish ? 'NEWS DESK • ALL CHANNELS' : 'সংবাদ ডেস্ক • সব চ্যানেল', width / 2, ribbonY + 30);
    ctx.restore();
  }
}
