import { truncateGraphemes } from '../services/text/segment.js';
export function isEnglishText(text?: string): boolean {
  if (!text) return false;
  const bengaliCount = (text.match(/[ঀ-৿]/g) || []).length;
  const latinCount = (text.match(/[a-zA-Z]/g) || []).length;
  return latinCount > bengaliCount;
}

export function stripCategoryFromTitle(title: string): string {
  if (!title) return '';
  return title
    .replace(
      /^(International|Breaking News|Sports|Economy|Entertainment|Politics|Technology|National|জাতীয়|আন্তর্জাতিক|খেলাধুলা|বিনোদন|রাজনীতি|অর্থনীতি|তথ্যপ্রযুক্তি|বিশেষ খবর)\s*[-:|–]\s*/i,
      ''
    )
    .trim();
}

export function resolveCategoryTheme(categoryName?: string): string {
  if (!categoryName) return 'cat-international';
  const c = categoryName.toLowerCase().trim();
  if (c.includes('রাজনীতি') || c.includes('politic')) return 'cat-politics';
  if (c.includes('অর্থনীতি') || c.includes('বাণিজ্য') || c.includes('econom') || c.includes('business')) return 'cat-economy';
  if (c.includes('আন্তর্জাতিক') || c.includes('বিশ্ব') || c.includes('internat') || c.includes('world')) return 'cat-international';
  if (c.includes('খেলা') || c.includes('sport')) return 'cat-sports';
  if (c.includes('তথ্যপ্রযুক্তি') || c.includes('প্রযুক্তি') || c.includes('বিজ্ঞান') || c.includes('tech') || c.includes('science') || c.includes('research') || c.includes('space')) return 'cat-technology';
  if (c.includes('বিনোদন') || c.includes('সিনেমা') || c.includes('নাটক') || c.includes('entertain')) return 'cat-entertainment';
  if (c.includes('মতামত') || c.includes('কলাম') || c.includes('opinion') || c.includes('editorial')) return 'cat-opinion';
  if (c.includes('ধর্ম') || c.includes('ইসলাম') || c.includes('relig')) return 'cat-religion';
  if (c.includes('শিক্ষা') || c.includes('ক্যাম্পাস') || c.includes('ভর্তি') || c.includes('educat')) return 'cat-education';
  if (c.includes('চাকরি') || c.includes('নিয়োগ') || c.includes('job') || c.includes('career')) return 'cat-job';
  if (c.includes('জীবনযাপন') || c.includes('স্বাস্থ্য') || c.includes('লাইফস্টাইল') || c.includes('lifestyle') || c.includes('health')) return 'cat-lifestyle';
  if (c.includes('আজকের খেলা') || c.includes('ম্যাচ') || c.includes('match') || c.includes('ব্রেকিং') || c.includes('জরুরি')) return 'cat-todays-match';
  return isEnglishText(c) ? 'cat-international' : 'cat-bangladesh';
}

// --- Input-stage hashtag generators ---

export interface GenerateViralHashtagsOptions {
  category?: string;
  headline?: string;
  targetCount?: number;
  userTags?: string;
  isEnglish?: boolean;
}

export function generateTrendingNewsHashtags(options?: GenerateViralHashtagsOptions): string {
  const targetCount = options?.targetCount ?? 15;
  const baseTags = [
    '#Shorts',
    '#TrendingNews',
    '#BreakingNews',
    '#ViralNews',
    '#WorldNews',
    '#NewsUpdate',
    '#Headlines',
    '#TopStories',
    '#CurrentAffairs',
    '#DailyNews',
    '#USANews',
    '#Trending',
    '#Viral',
    '#FYP',
    '#Explore',
  ];

  const userTags = (options?.userTags || '')
    .split(/\s+/)
    .filter((t) => t.startsWith('#'));

  const combined = Array.from(new Set([...userTags, ...baseTags]));
  return combined.slice(0, targetCount).join(' ');
}

export function generateViralReelHashtags(options?: GenerateViralHashtagsOptions): string {
  const headline = (options?.headline || '').trim();
  const isEnglish = options?.isEnglish || isEnglishText(headline) || isEnglishText(options?.category);

  if (isEnglish) {
    return generateTrendingNewsHashtags(options);
  }

  const targetCount = options?.targetCount ?? 15;
  const baseTags = [
    '#Shorts',
    '#রিলস',
    '#ব্রেকিংনিউজ',
    '#বাংলাদেশ',
    '#খবর',
    '#আজকেরখবর',
    '#ভাইরালভিডিও',
    '#bdnews',
    '#banglanews',
    '#viralreels',
    '#trending',
    '#newsupdate',
    '#bangladesh',
    '#fbreels',
    '#reelsvideo',
  ];

  const userTags = (options?.userTags || '')
    .split(/\s+/)
    .filter((t) => t.startsWith('#'));

  const combined = Array.from(new Set([...userTags, ...baseTags]));
  return combined.slice(0, targetCount).join(' ');
}

export function generateViralShortsHashtags(options?: GenerateViralHashtagsOptions): string {
  return generateViralReelHashtags(options);
}

// --- Output-stage (Google Drive reel) hashtag generator ---

export interface GenerateGDriveHashtagsOptions {
  videoTitle?: string;
  channelName?: string;
  category?: string;
  userTags?: string;
  isEnglish?: boolean;
  targetCount?: number;
  isNews?: boolean;
}

export function generateGDriveReelHashtags(options?: GenerateGDriveHashtagsOptions): string {
  const targetCount = options?.targetCount ?? 15;
  const title = (options?.videoTitle || '').trim();
  const isEnglish = options?.isEnglish ?? isEnglishText(title);
  const isNews = options?.isNews ?? false;

  let baseTags: string[];
  if (isNews) {
    baseTags = isEnglish
      ? [
          '#Shorts',
          '#TrendingNews',
          '#BreakingNews',
          '#ViralNews',
          '#WorldNews',
          '#NewsUpdate',
          '#Headlines',
          '#TopStories',
          '#Trending',
          '#Viral',
          '#FYP',
          '#Explore',
        ]
      : [
          '#Shorts',
          '#রিলস',
          '#ব্রেকিংনিউজ',
          '#বাংলাদেশ',
          '#আজকেরখবর',
          '#ভাইরালভিডিও',
          '#bdnews',
          '#banglanews',
          '#viralreels',
          '#trending',
          '#fbreels',
          '#reelsvideo',
        ];
  } else {
    baseTags = isEnglish
      ? [
          '#Shorts',
          '#Viral',
          '#Trending',
          '#Explore',
          '#FYP',
          '#ForYou',
          '#Reels',
          '#ReelsFB',
          '#ViralVideo',
          '#Entertainment',
        ]
      : [
          '#Shorts',
          '#রিলস',
          '#ভাইরালভিডিও',
          '#বিনোদন',
          '#trending',
          '#viral',
          '#fbreels',
          '#reelsvideo',
          '#foryou',
        ];
  }

  const userTags = (options?.userTags || '')
    .split(/\s+/)
    .filter((t) => t.startsWith('#'));

  const combined = Array.from(new Set([...userTags, ...baseTags]));
  return combined.slice(0, targetCount).join(' ');
}

// --- Editorial caption builder (compliance-friendly post copy) ---
// Hashtag-only captions read as low-value/spammy content to Meta. The
// editorial strategy leads with real sentences from the story, carries the
// source link in the caption itself, and discloses the AI narration.

export interface EditorialCaptionOptions {
  title?: string;
  summary?: string;
  link?: string;
  hashtags?: string;
  isEnglish?: boolean;
  aiDisclosure?: boolean;
  brandName?: string;
}

function splitSentences(text: string): string[] {
  return String(text || '')
    // Bengali danda, then Latin terminators. The lookahead keeps a trailing
    // '.' inside a quoted title ("... 'Maa'.") from splitting the sentence.
    .split(/(?<=[।!?])\s+|(?<=[.!?])\s+(?=[\"'\u201cA-Z\u0980-\u09FF])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 12);
}

/** Rough prose test: a headline list is mostly capitalised or names sources. */
function looksLikeProse(sentence: string, isEnglish: boolean): boolean {
  const text = sentence.trim();
  if (!text) return false;
  if (/[\u2026]{1,}$|\.\.\.$/.test(text)) return false;
  if (isEnglish) {
    const words = text.split(/\s+/);
    const lowerCased = words.filter((w) => /^[a-z]/.test(w)).length;
    return lowerCased >= 3 && words.length >= 5;
  }
  const bengaliWords = text.split(/\s+/).filter((w) => /[\u0980-\u09FF]/.test(w));
  return bengaliWords.length >= 5;
}

function clipSentence(text: string, max: number): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return truncateGraphemes(clean, max);
}

export function buildEditorialReelCaption(options: EditorialCaptionOptions): string {
  const isEnglish = options.isEnglish !== false;
  const title = clipSentence(options.title || '', 180);
  const sentences = splitSentences(options.summary || '');

  // The headline is the cleanest opening line. A second line is only added
  // when the summary contains real prose — RSS summaries are often a run of
  // other outlets' headlines, which read as scraped filler.
  const detailSource = sentences.find(
    (sentence) =>
      sentence.length >= 35 &&
      sentence.length <= 260 &&
      !title.includes(clipSentence(sentence, 120)) &&
      looksLikeProse(sentence, isEnglish)
  );
  const hook = title;
  const detail = clipSentence(detailSource || '', 220);

  const lines: string[] = [];
  if (hook) lines.push(isEnglish ? `📰 ${hook}` : `📰 ${hook}`);
  if (detail) lines.push('', detail);
  if (options.link) {
    lines.push('', isEnglish ? `🔗 Full story: ${options.link}` : `🔗 বিস্তারিত খবর: ${options.link}`);
  }
  if (options.aiDisclosure) {
    lines.push(
      '',
      isEnglish
        ? '🎙️ This narration is AI-generated.'
        : '🎙️ এই ভিডিওর ভয়েস AI-ভয়েসে প্রযোজিত।'
    );
  }
  if (options.brandName) {
    lines.push('', isEnglish ? `— ${options.brandName}` : `— ${options.brandName}`);
  }
  if (options.hashtags) lines.push('', options.hashtags.trim());

  return lines.join('\n').trim();
}
