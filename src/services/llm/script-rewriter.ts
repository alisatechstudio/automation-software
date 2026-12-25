import { config } from '../../config/env.js';
import {
  cleanHeadlineForDisplay,
  cleanSpeechScript,
  isBengaliText,
  stripRepeatedHeadlinePrefix,
} from '../tts/cleaner.js';
import { splitSentences, truncateGraphemes } from '../text/segment.js';
import {
  isLlmEndpointConfigured,
  isNaraRouterEndpoint,
  isOmniRouteEndpoint,
  NARAROUTER_DEFAULT_CHAT_MODEL,
  OMNIROUTE_DEFAULT_CHAT_MODEL,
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

export interface StorySubject {
  name: string;
  role: string;
}

export type VisualBeat = 'photo' | 'slide' | 'number' | 'quote' | 'explainer' | 'closing';

export interface ReelScriptRewriteResult {
  spokenScript: string;
  /** Short scroll-stopping text burned into the first frame of the reel. */
  hook: string;
  slides: string[];
  keyPoints: string[];
  subjects: StorySubject[];
  /** Visual-storytelling assets, used by the renderer's number/quote cards. */
  numberValue?: string;
  numberLabel?: string;
  quoteText?: string;
  quoteSpeaker?: string;
  quoteRole?: string;
  place?: string;
  visualPlan?: VisualBeat[];
  rewrittenByLlm: boolean;
}

/**
 * Uses OpenAI-compatible router chat models (OmniRoute / NaraRouter / FreeLLMAPI) to turn raw RSS headlines/descriptions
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
    const defaultModel = isOmniRouteEndpoint(this.apiKey, this.baseUrl)
      ? OMNIROUTE_DEFAULT_CHAT_MODEL
      : isNaraRouterEndpoint(this.apiKey, this.baseUrl)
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
    const subjects = this.extractStorySubjects(cleanHead, cleanDesc, input.isEnglish);
    const slides = this.buildSlides(spokenScript);

    return {
      spokenScript,
      hook: this.buildHook(cleanHead, spokenScript, input.isEnglish),
      slides,
      keyPoints,
      subjects,
      rewrittenByLlm: false,
    };
  }

  /** Fallback on-screen hook: the headline, or the first sentence if it is short. */
  private buildHook(headline: string, script: string, isEnglish: boolean): string {
    const cleanHead = (headline || '').replace(/\s+/g, ' ').trim();
    const firstSentence = splitSentences(script)[0] || '';
    const candidate = firstSentence.length >= 18 && firstSentence.length <= 64 ? firstSentence : cleanHead;
    const maxLen = isEnglish ? 70 : 62;
    return truncateGraphemes(candidate, maxLen).replace(/["“”']/g, '').trim();
  }

  private buildSlides(script: string): string[] {
    return splitSentences(script)
      .filter((s) => s.length >= 16 && s.length <= 90)
      .slice(0, 8);
  }

  private buildKeyPoints(
    headline: string,
    spokenScript: string,
    category?: string,
    isEnglish: boolean = true
  ): string[] {
    const clauses = splitSentences(spokenScript).filter((s) => s.length >= 16);

    const trimPoint = (text: string) => truncateGraphemes(text, 68);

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
    const targetWords = input.isEnglish ? 40 : 36;
    const langInstruction = input.isEnglish
      ? `Write natural spoken English for a 15-second social reel, about ${targetWords} words (hard limit ${MAX_NARRATION_WORDS}). FIRST SENTENCE IS THE HOOK: at most 12 words, lead with the story's most consequential verified fact. Follow with 1-2 short sentences covering distinct facts, names and exact numbers. End with one concise "why this matters" sentence that explains context or stakes grounded in the supplied facts, not a restatement. Synthesize in fresh wording; do not copy the article's phrasing except names, exact figures and verbatim attributed quotes. Never invent facts, pad, repeat the lead, name another outlet, or imply a live broadcast.`
      : `১৫ সেকেন্ডের স্বাভাবিক কথ্য বাংলায় প্রায় ${targetWords} শব্দে (সর্বোচ্চ ${MAX_NARRATION_WORDS} শব্দ) সোশ্যাল রিলের নারেশন লিখুন। প্রথম বাক্যই হুক: সর্বোচ্চ ১২ শব্দে প্রতিবেদনের সবচেয়ে গুরুত্বপূর্ণ যাচাইকৃত তথ্য দিয়ে শুরু করুন। এরপর ১-২টি ছোট বাক্যে আলাদা তথ্য, নাম ও সঠিক সংখ্যা বলুন। শেষে সরবরাহ করা তথ্যের ভিত্তিতে "কেন এটি গুরুত্বপূর্ণ"—এমন একটি সংক্ষিপ্ত বাক্যে প্রেক্ষাপট বা প্রভাব ব্যাখ্যা করুন, আগের তথ্যের পুনরাবৃত্তি নয়। নাম, নির্ভুল সংখ্যা ও সূত্রসহ হুবহু উদ্ধৃতি ছাড়া নিবন্ধের ভাষা নকল করবেন না; নতুন তথ্য বানাবেন না। বাড়তি কথা, একই হুক পুনরাবৃত্তি, অন্য সংবাদমাধ্যমের নাম বা লাইভ সম্প্রচারের দাবি নয়।`;

    const keyPointInstruction = input.isEnglish
      ? 'keyPoints: array of 2-3 clean concise highlights (5-8 words). subjects: array of up to 3 {"name":"...","role":"..."} for key individuals named in the story.'
      : 'keyPoints: array of 2-3 concise Bengali highlights. subjects: up to 3 {"name":"...","role":"..."} naming key individuals & roles.';

    const hookInstruction = input.isEnglish
      ? 'hook: 4-8 words burned on the first frame, all caps, no period, no emoji, the single most gripping fact of the story.'
      : 'hook: ৪-৮ শব্দের একটি ঝটকা দেওয়া বাক্যাংশ যা প্রথম ফ্রেমে বড় করে দেখানো হবে, শেষে দাড়ি নয়, ইমোজি নয়, গল্পের সবচেয়ে নাটকীয় তথ্যটিই থাকবে।';

    const systemPrompt = [
      'You are a social-media news scriptwriter producing factual, original commentary reels that must stop the scroll in the first second.',
      'Return ONLY valid JSON: {"hook":"...","spokenScript":"...","slides":["...","...","..."],"keyPoints":["..."],"subjects":[{"name":"...","role":"..."}],"number":{"value":"...","label":"..."},"quote":{"text":"...","speaker":"...","role":"..."},"place":"...","visualPlan":["photo","slide","number","closing"]}.',
      langInstruction,
      hookInstruction,
      keyPointInstruction,
      'visualPlan: one beat per narration sentence in the same order, using photo, slide, number, quote, explainer or closing. Start with photo when an article image exists, include an explainer beat for the story context, use number at most once for a verified figure and quote only for a verbatim quote. Avoid more than two consecutive slide beats. The final beat must be closing.',
      'number.value: the single most striking figure from the story, digits only (e.g. "123", "3.5%"), number.label: at most 5 words explaining it. Omit number when the story has no clear figure.',
      'quote: a verbatim short quote with the speaker and role. Omit quote when the article has no direct quote. place: city or area, at most 4 words.',
      'slides: array of 4-8 concise on-screen captions (each 8-90 chars), distinct from one another, in story order and matching the narration language. Use fresh phrasing; preserve exact names and figures.',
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
          temperature: 0.55,
          // Reasoning models (DeepSeek V4.1 Flash) spend this budget on hidden
          // reasoning before emitting content. 1600 and 4096 were both fully
          // consumed after adding the visual-story fields, returning an empty
          // body. 8192 leaves room for reasoning plus the JSON object.
          max_tokens: Number(process.env.LLM_MAX_TOKENS || 0) || 8192,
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
        hook?: string;
        spokenScript?: string;
        slides?: string[];
        keyPoints?: string[];
        subjects?: Array<{ name?: string; role?: string }>;
        number?: { value?: string; label?: string };
        quote?: { text?: string; speaker?: string; role?: string };
        place?: string;
        visualPlan?: string[];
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

      const rawHook = String(parsed.hook || '').replace(/[*_`#"]/g, '').replace(/\s+/g, ' ').trim();
      const hook =
        rawHook && rawHook.length >= 6 && rawHook.length <= 80
          ? rawHook
          : this.buildHook(cleanHead, cleanedScript, input.isEnglish);

      const cleanField = (value: unknown, max: number) =>
        truncateGraphemes(String(value ?? '').replace(/[*_`#"]/g, '').replace(/\s+/g, ' ').trim(), max);

      const numberValue = cleanField(parsed.number?.value, 24);
      const numberLabel = cleanField(parsed.number?.label, 52);
      const quoteText = cleanField(parsed.quote?.text, 180);
      const quoteSpeaker = cleanField(parsed.quote?.speaker, 48);
      const quoteRole = cleanField(parsed.quote?.role, 48);
      const place = cleanField(parsed.place, 44);
      const validBeats = new Set(['photo', 'slide', 'number', 'quote', 'explainer', 'closing']);
      const visualPlan = Array.isArray(parsed.visualPlan)
        ? parsed.visualPlan.map((b) => String(b || '').trim().toLowerCase()).filter((b) => validBeats.has(b)).slice(0, 8) as VisualBeat[]
        : [];

      console.log(
        `[ScriptRewriter] ✨ Editorial script via ${model} (${cleanedScript.length} chars, hook="${hook.slice(0, 48)}", subjects=${subjects.length}, slides=${slides.length}, ` +
          `visual: ${visualPlan.length ? visualPlan.join('>') : 'derived'}, number=${numberValue || '-'}, quote=${quoteText ? 'yes' : '-'})`
      );
      return {
        result: {
          spokenScript: cleanedScript,
          hook,
          slides,
          keyPoints,
          subjects,
          numberValue: numberValue || undefined,
          numberLabel: numberLabel || undefined,
          quoteText: quoteText || undefined,
          quoteSpeaker: quoteSpeaker || undefined,
          quoteRole: quoteRole || undefined,
          place: place || undefined,
          visualPlan: visualPlan.length > 0 ? visualPlan : undefined,
          rewrittenByLlm: true,
        },
      };
    } catch (err: any) {
      console.warn(`[ScriptRewriter] ⚠️ ${model} error: ${err?.message || err}`);
      return { result: null };
    }
  }
}
