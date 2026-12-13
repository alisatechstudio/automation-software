import { config } from '../../config/env.js';
import {
  cleanHeadlineForDisplay,
  cleanSpeechScript,
  isBengaliText,
  stripRepeatedHeadlinePrefix,
} from '../tts/cleaner.js';
import {
  isLlmEndpointConfigured,
  isNaraRouterEndpoint,
  NARAROUTER_DEFAULT_CHAT_MODEL,
  resolveChatFallbackModels,
  resolveLlmEndpoint,
} from './client.js';

/**
 * Narration is capped so the resulting reel stays under 30 seconds.
 *
 * Reel length follows the voiceover (plus a 0.65s tail), so the word budget is
 * derived from measured TTS speed rather than assumed: Bangla reads at ~2.1
 * words/second and English at ~2.55, so 55 words lands at ~26s Bangla / ~22s
 * English — under the 30s target with margin for voice variation.
 *
 * Encoding cost is proportional to reel length too, and the container renders at
 * roughly 0.1x realtime, so keeping reels short is what keeps the render inside
 * the watchdog window.
 */
const MAX_NARRATION_WORDS = Number(process.env.MAX_NARRATION_WORDS || 55);

export function capNarration(text: string, maxWords = MAX_NARRATION_WORDS): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return clean;

  const words = clean.split(' ');
  if (words.length <= maxWords) return clean;

  // Cut on a sentence boundary only when one lands right at the end of the
  // budget. Snapping back to any earlier boundary threw away up to 40% of the
  // allowed words (55 → 37 in practice), which made reels far shorter than the
  // 30s target. A trailing ellipsis reads as a natural pause, so keeping the
  // full budget and trailing off is better than dropping whole sentences.
  const clipped = words.slice(0, maxWords).join(' ');
  const lastStop = Math.max(
    clipped.lastIndexOf('।'),
    clipped.lastIndexOf('.'),
    clipped.lastIndexOf('?'),
    clipped.lastIndexOf('!')
  );
  if (lastStop > clipped.length * 0.85) {
    return clipped.slice(0, lastStop + 1).trim();
  }
  return `${clipped.replace(/[,;:\s]+$/, '')}…`;
}

export interface StoryMetric {
  label: string;
  value: string;
  numericValue?: number;
}
export interface StorySubject {
  name: string;
  role: string;
}

export interface ReelScriptRewriteResult {
  spokenScript: string;
  slides: string[];
  keyPoints: string[];
  metrics: StoryMetric[];
  subjects: StorySubject[];
  rewrittenByLlm: boolean;
}

/**
 * Uses OpenAI-compatible router chat models (NaraRouter / FreeLLMAPI) to turn raw RSS headlines/descriptions
 * into original broadcast narration and short presentation slide caption sentences, falling back cleanly
 * to `cleanSpeechScript`.
 */
export class ScriptRewriterService {
  private apiKey: string;
  private baseUrl: string;
  private primaryModel: string;

  constructor() {
    this.apiKey = (config.LLM_API_KEY || '').trim();
    this.baseUrl = (config.LLM_BASE_URL || '').trim();
    const defaultModel = isNaraRouterEndpoint(this.apiKey, this.baseUrl)
      ? NARAROUTER_DEFAULT_CHAT_MODEL
      : 'mistral-small-3.2-24b';
    this.primaryModel = (config.LLM_CHAT_MODEL || defaultModel).trim();
  }

  public isConfigured(): boolean {
    return config.LLM_SCRIPT_REWRITE && isLlmEndpointConfigured(this.apiKey, this.baseUrl);
  }

  public async rewriteForReel(input: {
    headline: string;
    description?: string;
    category?: string;
    isEnglish: boolean;
  }): Promise<ReelScriptRewriteResult> {
    const fallback = this.buildEditorialFallback(input);

    if (!this.isConfigured() || (!input.headline && !input.description)) {
      return fallback;
    }

    const modelsToTry = resolveChatFallbackModels(this.primaryModel, this.apiKey, this.baseUrl);
    for (const model of modelsToTry) {
      const outcome = await this.requestRewrite(model, input, fallback);
      if (outcome.result) {
        return outcome.result;
      }
      if (outcome.stopRetrying) {
        break;
      }
    }

    return fallback;
  }

  private parseNumericScale(rawNum: string, unit: string): number {
    const ascii = rawNum
      .replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)))
      .replace(/,/g, '');
    const base = parseFloat(ascii);
    if (!Number.isFinite(base)) return 0;
    const u = (unit || '').toLowerCase();
    if (/কোটি|crore/.test(u)) return base * 10_000_000;
    if (/লাখ|lakh/.test(u)) return base * 100_000;
    if (/হাজার|thousand/.test(u)) return base * 1_000;
    if (/billion/.test(u)) return base * 1_000_000_000;
    if (/million/.test(u)) return base * 1_000_000;
    return base;
  }

  private extractStoryMetrics(headline: string, body: string, isEnglish: boolean): StoryMetric[] {
    const combined = `${headline} ${body}`.trim();
    const metrics: StoryMetric[] = [];
    const seenLabels = new Set<string>();

    const tryPush = (label: string, rawNum: string, unit: string) => {
      const key = label.toLowerCase();
      if (seenLabels.has(key)) return;
      seenLabels.add(key);
      const valText = `${rawNum.trim()}${unit ? ` ${unit.trim()}` : ''}`.trim();
      metrics.push({
        label,
        value: valText,
        numericValue: this.parseNumericScale(rawNum, unit),
      });
    };

    const numUnit = '([০-৯0-9][০-৯0-9.,]*)\\s*(কোটি|লাখ|হাজার|টাকা|ডলার|crore|lakh|million|billion|%)?';
    // Check number-before-keyword first (e.g. "২ কোটি বাজেটে", "৪৫২ কোটির বক্স অফিস"), then keyword-before-number
    const budgetBeforeRe = /([০-৯0-9][০-৯0-9.,]*)\s*(কোটি|লাখ|হাজার|crore|lakh|million|billion)\s*(?:টাকার|ডলারের)?\s*(?:বাজেট|বাজেটে|ব্যয়ে|খরচে|budget|cost)/i;
    const budgetAfterRe = new RegExp(`(?:বাজেট|নির্মাণ ব্যয়|ব্যয়|খরচ|budget|cost)[^০-৯0-9।.]{0,20}${numUnit}`, 'i');
    const revBeforeRe = /([০-৯0-9][০-৯0-9.,]*)\s*(কোটি|লাখ|হাজার|crore|lakh|million|billion)(?:র|ের)?\s*(?:টাকার)?\s*(?:বক্স অফিস|আয়|কালেকশন|box office|gross|revenue)/i;
    const revAfterRe = new RegExp(`(?:বক্স অফিস|আয়|কালেকশন|উপার্জন|বিক্রি|box office|gross|revenue|earning)[^০-৯0-9।.]{0,24}${numUnit}`, 'i');

    const bm = combined.match(budgetBeforeRe) || combined.match(budgetAfterRe);
    if (bm) tryPush(isEnglish ? 'Budget' : 'বাজেট', bm[1], bm[2] || '');

    const rm = combined.match(revBeforeRe) || combined.match(revAfterRe);
    if (rm) tryPush(isEnglish ? 'Box Office' : 'বক্স অফিস আয়', rm[1], rm[2] || '');

    if (metrics.length < 2) {
      const genericNumRe = /([০-৯0-9][০-৯0-9.,]*)\s*(কোটি|লাখ|হাজার|শতাংশ|%|জন|টি|deals|percent|million|billion|crore)/gi;
      let m: RegExpExecArray | null;
      while ((m = genericNumRe.exec(combined)) !== null && metrics.length < 3) {
        const valText = `${m[1]} ${m[2]}`.trim();
        if (metrics.some((x) => x.value === valText)) continue;
        const idx = m.index;
        const snippetBefore = combined.slice(Math.max(0, idx - 32), idx).trim().split(/\s+/).slice(-2).join(' ');
        const label = snippetBefore.replace(/[^\p{L}\p{N}\s-]/gu, '').trim() || (isEnglish ? 'Key Figure' : 'মূল পরিসংখ্যান');
        tryPush(label.slice(0, 22), m[1], m[2]);
      }
    }

    return metrics.slice(0, 3);
  }

  private extractStorySubjects(headline: string, body: string, isEnglish: boolean): StorySubject[] {
    const combined = `${headline}. ${body}`;
    const subjects: StorySubject[] = [];
    const seen = new Set<string>();

    if (!isEnglish) {
      // Match Bangla patterns like "প্রযোজক সুমনা হক" or "সুমনা হক (প্রযোজক)" or "কৌশলবিদ তানিয়া রহমান"
      const roleFirstRe = /(প্রযোজক|সহ-প্রযোজক|পরিচালক|কৌশলবিদ|অভিনেত্রী|অভিনেতা|প্রতিষ্ঠাতা|সিইও|চেয়ারম্যান|মহাসচিব|বিশ্লেষক|গবেষক|উপদেষ্টা|প্রধান|মুখপাত্র)\s+([\u0980-\u09FF]{2,}(?:\s+[\u0980-\u09FF]{2,}){1,2})/g;
      let m: RegExpExecArray | null;
      while ((m = roleFirstRe.exec(combined)) !== null && subjects.length < 3) {
        const role = m[1].trim();
        const name = m[2].replace(/(?:বলেন|জানান|মতে|এর|কে|ও|এবং).*$/, '').trim();
        if (name.length >= 4 && !seen.has(name)) {
          seen.add(name);
          subjects.push({ name, role });
        }
      }
    } else {
      const enRoleRe = /\b(producer|director|strategist|founder|ceo|analyst|chair|president|lead)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})\b/gi;
      let m: RegExpExecArray | null;
      while ((m = enRoleRe.exec(combined)) !== null && subjects.length < 3) {
        const role = m[1].trim();
        const name = m[2].trim();
        if (!seen.has(name)) {
          seen.add(name);
          subjects.push({ name, role });
        }
      }
    }

    return subjects;
  }

  private buildEditorialFallback(input: {
    headline: string;
    description?: string;
    category?: string;
    isEnglish: boolean;
  }): ReelScriptRewriteResult {
    const cleanHead = cleanHeadlineForDisplay(input.headline);
    const cleanDesc = cleanSpeechScript(input.description, cleanHead);
    const bodyOnly = stripRepeatedHeadlinePrefix(cleanDesc, cleanHead);

    // Full-read narration: the entire cleaned description, with the repeated-headline
    // prefix stripped so the headline is not read twice. Thin/empty bodies narrate the
    // cleaned description as-is (which is the clean headline when no description
    // exists) — no generic filler sentences are appended.
    let spokenScript: string;
    if (bodyOnly && bodyOnly.length >= 35) {
      spokenScript = bodyOnly;
    } else {
      spokenScript = cleanDesc;
    }
    spokenScript = capNarration(spokenScript);

    const keyPoints = this.buildKeyPoints(cleanHead, spokenScript, input.category, input.isEnglish);
    const metrics = this.extractStoryMetrics(cleanHead, cleanDesc, input.isEnglish);
    const subjects = this.extractStorySubjects(cleanHead, cleanDesc, input.isEnglish);
    const slides = this.buildSlides(spokenScript);

    return {
      spokenScript,
      slides,
      keyPoints,
      metrics,
      subjects,
      rewrittenByLlm: false,
    };
  }

  private buildSlides(script: string): string[] {
    const sentences = (script || '')
      .split(/[।.!?\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 16 && s.length <= 90);
    return sentences.slice(0, 8);
  }

  private buildKeyPoints(
    headline: string,
    spokenScript: string,
    category?: string,
    isEnglish: boolean = true
  ): string[] {
    const clauses = spokenScript
      .split(/[।.!?\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 16);

    const trimPoint = (text: string) =>
      text.length > 68 ? `${text.slice(0, 65).replace(/\s+\S*$/, '').trim()}...` : text;

    const points: string[] = [];
    const leadDiffers = clauses[0] && clauses[0].slice(0, 25).toLowerCase() !== headline.slice(0, 25).toLowerCase();
    if (leadDiffers && clauses[0]) points.push(trimPoint(clauses[0]));
    if (clauses[1]) points.push(trimPoint(clauses[1]));
    if (clauses[2]) points.push(trimPoint(clauses[2]));

    if (points.length < 2) {
      points.push(
        isEnglish
          ? `${(category || 'Briefing').toUpperCase()} • Context & Key Takeaways`
          : `${category || 'প্রতিবেদন'} • প্রেক্ষাপট ও মূল প্রভাব বিশ্লেষণ`
      );
    }
    return Array.from(new Set(points)).slice(0, 3);
  }

  private async requestRewrite(
    model: string,
    input: { headline: string; description?: string; category?: string; isEnglish: boolean },
    fallback: ReelScriptRewriteResult
  ): Promise<{ result: ReelScriptRewriteResult | null; stopRetrying?: boolean }> {
    // Ask for exactly the length the renderer will keep. The old "60-400 words"
    // instruction made the model plan a long script that capNarration then cut to
    // MAX_NARRATION_WORDS, and on reasoning models that wasted planning showed up
    // as reasoning tokens eating the whole completion budget.
    const langInstruction = input.isEnglish
      ? `Narrate the article as natural broadcast English in about ${MAX_NARRATION_WORDS} words (hard limit ${MAX_NARRATION_WORDS}). Lead with the single most important fact, then cover the key names, roles and exact numbers from the Article Facts. Do not pad, do not repeat the lead, and never mention third-party outlets or claim a live broadcast.`
      : `সম্পূর্ণ নিবন্ধটি স্বাভাবিক ঢাকার বাংলায় প্রায় ${MAX_NARRATION_WORDS} শব্দে নারেশন করুন (সর্বোচ্চ ${MAX_NARRATION_WORDS} শব্দ)। সবচেয়ে গুরুত্বপূর্ণ তথ্য দিয়ে শুরু করুন, তারপর Article Facts-এর প্রধান নাম, ভূমিকা ও সংখ্যাগুলো উল্লেখ করুন। বাড়তি কথা বা একই বাক্য পুনরাবৃত্তি করবেন না; অন্য সাংবাদিক প্রতিষ্ঠানের নাম উল্লেখ করবেন না বা লাইভ সম্প্রচারের দাবি করবেন না।`;

    const keyPointInstruction = input.isEnglish
      ? 'keyPoints: array of 2-3 clean concise highlights (5-8 words). metrics: array of up to 3 {"label":"...","value":"..."} comparing key numbers (e.g. Budget vs Box Office). subjects: array of up to 3 {"name":"...","role":"..."} for key individuals named in the story.'
      : 'keyPoints: array of 2-3 concise Bengali highlights. metrics: up to 3 {"label":"...","value":"..."} (যেমন {"label":"বাজেট","value":"২ কোটি"}, {"label":"বক্স অফিস","value":"৪৫২ কোটি"}). subjects: up to 3 {"name":"...","role":"..."} naming key individuals & roles.';

    const systemPrompt = [
      'You are an editorial video scriptwriter producing factual, original commentary reports.',
      'Return ONLY valid JSON: {"spokenScript":"...","slides":["...","...","..."],"keyPoints":["..."],"metrics":[{"label":"...","value":"..."}],"subjects":[{"name":"...","role":"..."}]}.',
      langInstruction,
      keyPointInstruction,
      'slides: array of 4-8 short presentation slide caption sentences (each 8-90 chars) drawn from the article facts, in story order, matching the narration language.',
    ].join(' ');

    const cleanHead = cleanHeadlineForDisplay(input.headline);
    const cleanSummary = cleanSpeechScript(input.description, cleanHead);

    const userPrompt = [
      `Category: ${input.category || 'News'}`,
      `Headline Hook: ${cleanHead}`,
      `Article Facts & Details: ${cleanSummary}`,
    ].join('\n');

    try {
      const response = await fetch(resolveLlmEndpoint(this.baseUrl, '/chat/completions'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0.35,
          // Reasoning models (DeepSeek V4.1 Flash) spend this budget on hidden
          // reasoning tokens before emitting any content. A 1600 cap was fully
          // consumed by reasoning (finish_reason=length, reasoning_tokens=1600),
          // which returned an empty body or truncated JSON.
          max_tokens: Number(process.env.LLM_MAX_TOKENS || 0) || 4096,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
        // Serverless (Render/Vercel) needs shorter timeouts to fit within cron budgets
        signal: AbortSignal.timeout((process.env.RENDER || process.env.VERCEL) ? 15000 : 30000),
      });

      if (!response.ok) {
        const errSnippet = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 180);
        console.warn(
          `[ScriptRewriter] ⚠️ ${model} HTTP ${response.status}${errSnippet ? `: ${errSnippet}` : ''}`
        );
        return {
          result: null,
          stopRetrying: response.status === 429 || response.status === 401 || response.status === 403,
        };
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
        usage?: { completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
      };
      const rawContent = (data?.choices?.[0]?.message?.content || '').trim();
      if (!rawContent) {
        const finish = data?.choices?.[0]?.finish_reason || 'unknown';
        const usage = data?.usage;
        console.warn(
          `[ScriptRewriter] ⚠️ ${model} returned empty content (finish_reason=${finish}, ` +
            `completion_tokens=${usage?.completion_tokens ?? '?'}, reasoning_tokens=${usage?.completion_tokens_details?.reasoning_tokens ?? '?'})`
        );
        return { result: null };
      }

      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        console.warn(
          `[ScriptRewriter] ⚠️ ${model} returned no JSON object: "${rawContent.slice(0, 160)}"`
        );
        return { result: null };
      }

      const parsed = JSON.parse(jsonMatch[0]) as {
        spokenScript?: string;
        slides?: string[];
        keyPoints?: string[];
        metrics?: Array<{ label?: string; value?: string }>;
        subjects?: Array<{ name?: string; role?: string }>;
      };
      let cleanedScript = cleanSpeechScript(
        (parsed.spokenScript || '').replace(/[*_`#"]/g, '').trim(),
        cleanHead
      );
      // Keep the LLM narration within the encodable window too.
      cleanedScript = capNarration(cleanedScript);

      if (!cleanedScript || cleanedScript.length < 30) {
        console.warn(
          `[ScriptRewriter] ⚠️ ${model} script too short (${cleanedScript.length} chars): "${cleanedScript.slice(0, 120)}"`
        );
        return { result: null };
      }

      const hasBengali = isBengaliText(cleanedScript);
      if (input.isEnglish && hasBengali) {
        console.warn(`[ScriptRewriter] ⚠️ ${model} returned Bengali for an English article`);
        return { result: null };
      }
      if (!input.isEnglish && !hasBengali) {
        console.warn(
          `[ScriptRewriter] ⚠️ ${model} returned non-Bengali for a Bengali article: "${cleanedScript.slice(0, 120)}"`
        );
        return { result: null };
      }

      const rawSlides = Array.isArray(parsed.slides)
        ? parsed.slides
            .map((s) => String(s || '').replace(/[*_`#"]/g, '').trim())
            .filter((s) => s.length >= 8 && s.length <= 90)
        : [];
      const slides = rawSlides.length >= 2 ? rawSlides.slice(0, 8) : this.buildSlides(cleanedScript);

      const rawPoints = Array.isArray(parsed.keyPoints)
        ? parsed.keyPoints
            .map((p) => String(p || '').replace(/[*_`#"]/g, '').trim())
            .filter((p) => p.length >= 8 && p.length <= 90)
        : [];
      const keyPoints =
        rawPoints.length >= 2
          ? rawPoints.slice(0, 3)
          : this.buildKeyPoints(cleanHead, cleanedScript, input.category, input.isEnglish);

      const parsedMetrics: StoryMetric[] = Array.isArray(parsed.metrics)
        ? parsed.metrics
            .map((m) => ({
              label: String(m?.label || '').trim(),
              value: String(m?.value || '').trim(),
              numericValue: this.parseNumericScale(String(m?.value || ''), String(m?.value || '')),
            }))
            .filter((m) => m.label && m.value)
            .slice(0, 3)
        : [];
      const metrics = parsedMetrics.length > 0 ? parsedMetrics : fallback.metrics;

      const parsedSubjects: StorySubject[] = Array.isArray(parsed.subjects)
        ? parsed.subjects
            .map((s) => ({
              name: String(s?.name || '').trim(),
              role: String(s?.role || '').trim(),
            }))
            .filter((s) => s.name && s.role)
            .slice(0, 3)
        : [];
      const subjects = parsedSubjects.length > 0 ? parsedSubjects : fallback.subjects;

      console.log(
        `[ScriptRewriter] ✨ Editorial script via ${model} (${cleanedScript.length} chars, metrics=${metrics.length}, subjects=${subjects.length}, slides=${slides.length})`
      );
      return {
        result: {
          spokenScript: cleanedScript,
          slides,
          keyPoints,
          metrics,
          subjects,
          rewrittenByLlm: true,
        },
      };
    } catch (err: any) {
      console.warn(`[ScriptRewriter] ⚠️ ${model} error: ${err?.message || err}`);
      return { result: null };
    }
  }
}
