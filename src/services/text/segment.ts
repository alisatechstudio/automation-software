/**
 * Pure text helpers shared by the script rewriter and the renderer.
 *
 * Kept dependency-free so they can be reasoned about (and tested) without
 * canvas, ffmpeg or the database.
 */

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Return the first grapheme cluster of `text`, or '' when empty.
 */
export function firstGrapheme(text: string): string {
  const clean = String(text ?? '').trim();
  if (!clean) return '';
  for (const { segment } of graphemeSegmenter.segment(clean)) {
    return segment;
  }
  return '';
}

/**
 * Truncate to at most `maxChars` UTF-16 units without ever splitting a
 * grapheme cluster. Bengali conjuncts (ক্ষ, ঞ্চ) and combining vowel signs are
 * multi-code-point, so a raw slice can leave an orphaned glyph on screen.
 */
export function truncateGraphemes(text: string, maxChars: number, ellipsis: string = '…'): string {
  const clean = String(text ?? '');
  if (maxChars <= 0) return '';
  if (clean.length <= maxChars) return clean;

  const budget = Math.max(1, maxChars - ellipsis.length);
  let cut = '';
  for (const { segment } of graphemeSegmenter.segment(clean)) {
    if ((cut + segment).length > budget) break;
    cut += segment;
  }

  // Prefer ending on a word boundary when one is reasonably close, so the
  // ellipsis does not land in the middle of a word.
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > budget * 0.6) cut = cut.slice(0, lastSpace);

  const trimmed = cut.replace(/[\s,;:।.\-–—]+$/u, '').trimEnd();
  return `${trimmed || cut.trimEnd()}${ellipsis}`;
}

/** Words that end in a period without ending the sentence. */
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'no', 'vs', 'inc', 'ltd', 'co', 'corp',
  'jr', 'sr', 'gen', 'col', 'capt', 'lt', 'sgt', 'rev', 'hon', 'gov', 'sen',
  'rep', 'pres', 'e.g', 'i.e', 'etc', 'u.s', 'u.k', 'u.n', 'a.m', 'p.m',
  'rs', 'approx', 'fig', 'vol', 'ed', 'eds', 'al',
]);

function isSentenceDot(text: string, index: number): boolean {
  const prev = text[index - 1] || '';
  const next = text[index + 1] || '';

  // Decimal or numeric grouping: 3.5, 1,200.50, ৩.৫ (Unicode digits, not just ASCII)
  if (/\p{Nd}/u.test(prev) && /\p{Nd}/u.test(next)) return false;

  // Token immediately before the dot
  let start = index - 1;
  while (start >= 0 && /[\p{L}\p{N}.]/u.test(text[start])) start--;
  const token = text.slice(start + 1, index).toLowerCase();

  if (ABBREVIATIONS.has(token)) return false;
  // Single-letter initials: "এ. কে. এম.", "J. K. Rowling"
  if (/^\p{L}$/u.test(token)) return false;

  // A dot followed by a lowercase word is usually an abbreviation or domain,
  // not a sentence end. Look ahead past spaces/quotes.
  let j = index + 1;
  while (j < text.length && /[\s"'“”‘’(\[]/.test(text[j])) j++;
  const after = text[j] || '';
  if (after && /\p{Ll}/u.test(after)) return false;

  return true;
}

/**
 * Split a script into sentences. Handles the Bengali danda, question marks,
 * exclamation marks and newlines, and only treats a period as a terminator
 * when it is not part of a decimal number, abbreviation or initial.
 */
export function splitSentences(text: string): string[] {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  const sentences: string[] = [];
  let current = '';

  const flush = () => {
    const trimmed = current.replace(/\s+/g, ' ').trim();
    if (trimmed) sentences.push(trimmed);
    current = '';
  };

  // Closing quotes/brackets stay with the sentence they close: '...হব।"' must
  // not leave a lone '"' as the next cue.
  const CLOSERS = new Set(['”', '’', '"', "'", ')', ']', '»']);

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];

    if (ch === '\n') {
      flush();
      continue;
    }

    if (ch === '।' || ch === '?' || ch === '!') {
      current += ch;
      while (i + 1 < source.length && CLOSERS.has(source[i + 1])) {
        current += source[++i];
      }
      flush();
      continue;
    }

    if (ch === '.' && isSentenceDot(source, i)) {
      current += ch;
      while (i + 1 < source.length && CLOSERS.has(source[i + 1])) {
        current += source[++i];
      }
      flush();
      continue;
    }

    current += ch;
  }
  flush();

  return sentences;
}
