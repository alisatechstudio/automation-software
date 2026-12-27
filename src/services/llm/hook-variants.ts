import { createHash } from 'crypto';

/**
 * Spoken-hook A/B test.
 *
 * Diagnosis of the <300-view reels: the burned hook text was written on the
 * first frame, but the voiceover opened with a summary sentence, so the
 * scroll-stopping line only arrived 5-6 seconds in. Viewers decide in the
 * first 1-2 seconds, so the reel died at the hook gate before the algorithm
 * ever tested retention or shares.
 *
 * Fix: the scriptwriter now produces one hook per style, the chosen hook is
 * spoken as the very first sentence, and the style that was used is recorded
 * with the reel so the metrics dashboard can compare variants (which style
 * holds attention and which dies at 3 seconds).
 */

export const HOOK_STYLES = ['question', 'shock', 'direct'] as const;
export type HookStyle = (typeof HOOK_STYLES)[number];

/** Label stored with a reel. `fallback` marks reels that never went through
 *  the 3-variant LLM hook path (legacy model output or editorial fallback),
 *  so they are excluded from A/B comparisons instead of polluting a style. */
export type HookVariantLabel = HookStyle | 'fallback';

export interface HookVariant {
  style: HookStyle;
  text: string;
}

export function isHookStyle(value: unknown): value is HookStyle {
  return typeof value === 'string' && (HOOK_STYLES as readonly string[]).includes(value);
}

/**
 * Stable key for a story. The same story always maps to the same bucket so a
 * render retry never switches the hook variant mid-test.
 */
export function articleVariantKey(input: {
  headline: string;
  description?: string;
  category?: string;
}): string {
  const norm = (value: string) => (value || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return [
    norm(input.headline),
    norm(input.category || ''),
    norm((input.description || '').slice(0, 160)),
  ].join('|');
}

/**
 * Deterministic bucket assignment: sha1(key) mod N. Over a few dozen reels
 * this spreads variants evenly without needing shared state across
 * serverless invocations.
 */
export function pickHookStyle(key: string): HookStyle {
  const digest = createHash('sha1').update(key || 'empty').digest();
  return HOOK_STYLES[digest[0] % HOOK_STYLES.length];
}

/**
 * Pick the variant matching the article's bucket. Falls back to the first
 * available variant if the model skipped the requested style.
 */
export function pickHookVariant<T extends { style: string; text: string }>(
  key: string,
  variants: T[]
): T | null {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  const wanted = pickHookStyle(key);
  return variants.find((v) => v.style === wanted) || variants[0];
}

/**
 * Composes the spoken narration so the hook IS the first spoken sentence.
 * Keeps a single space between hook and body and guarantees terminal
 * punctuation on the hook so TTS pauses naturally before the body.
 */
export function composeSpokenScript(hook: string, body: string): string {
  const cleanHook = (hook || '').replace(/\s+/g, ' ').trim();
  const cleanBody = (body || '').replace(/\s+/g, ' ').trim();
  if (!cleanHook) return cleanBody;
  if (!cleanBody) return cleanHook;
  const terminatedHook = /[.!?।…]$/.test(cleanHook) ? cleanHook : `${cleanHook}.`;
  return `${terminatedHook} ${cleanBody}`;
}
