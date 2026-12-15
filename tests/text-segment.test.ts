import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { firstGrapheme, splitSentences, truncateGraphemes } from '../src/services/text/segment.js';

describe('firstGrapheme', () => {
  it('returns the full first Bengali conjunct/vowel cluster without splitting UTF-16 units', () => {
    assert.equal(firstGrapheme('ক্ষতিগ্রস্ত'), 'ক্ষ');
    assert.equal(firstGrapheme('  শ্রীলঙ্কা'), 'শ্রী');
    assert.equal(firstGrapheme(''), '');
  });

  it('returns the first ASCII character for English names', () => {
    assert.equal(firstGrapheme('Alice Smith'), 'A');
  });
});

describe('truncateGraphemes', () => {
  it('never cuts a multi-codepoint Bengali grapheme cluster in half', () => {
    // 'ক্ষতি' has 3 grapheme clusters ('ক্ষ', 'তি') spanning multiple UTF-16 code units.
    const text = 'ক্ষতিগ্রস্ত এলাকায় জরুরি ত্রাণ পাঠানো হয়েছে।';
    for (let limit = 4; limit <= text.length; limit++) {
      const out = truncateGraphemes(text, limit);
      assert.ok(out.length <= limit, `length ${out.length} exceeded limit ${limit}`);
      // Must not end with an orphan virama (\u09CD) before ellipsis.
      assert.ok(!/\u09CD…$/u.test(out), `orphan virama in "${out}" at limit ${limit}`);
    }
  });

  it('returns short strings unchanged', () => {
    assert.equal(truncateGraphemes('সংক্ষিপ্ত খবর।', 50), 'সংক্ষিপ্ত খবর।');
  });
});

describe('splitSentences', () => {
  it('does not split on Bengali or English decimal numbers', () => {
    const bn = 'মূল্যস্ফীতি ৩.৫ শতাংশ বেড়েছে। নতুন বাজেট আসছে।';
    assert.deepEqual(splitSentences(bn), [
      'মূল্যস্ফীতি ৩.৫ শতাংশ বেড়েছে।',
      'নতুন বাজেট আসছে।',
    ]);

    const en = 'Growth reached 3.5 percent in Q2. Exports also climbed.';
    assert.deepEqual(splitSentences(en), [
      'Growth reached 3.5 percent in Q2.',
      'Exports also climbed.',
    ]);
  });

  it('does not split on abbreviations or single-letter initials', () => {
    const text = 'Dr. A. K. Rahman met U.S. officials today. Talks went well.';
    assert.deepEqual(splitSentences(text), [
      'Dr. A. K. Rahman met U.S. officials today.',
      'Talks went well.',
    ]);
  });

  it('keeps closing quotation marks attached to the sentence', () => {
    const text = 'তিনি বলেন, “আমরা প্রস্তুত।” এরপর বৈঠক শেষ হয়।';
    assert.deepEqual(splitSentences(text), [
      'তিনি বলেন, “আমরা প্রস্তুত।”',
      'এরপর বৈঠক শেষ হয়।',
    ]);
  });
});
