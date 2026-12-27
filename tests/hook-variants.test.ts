import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  HOOK_STYLES,
  articleVariantKey,
  composeSpokenScript,
  isHookStyle,
  pickHookStyle,
  pickHookVariant,
} from '../src/services/llm/hook-variants.js';

describe('spoken-hook A/B variants', () => {
  it('assigns a stable style per article key', () => {
    const key = articleVariantKey({ headline: 'Storm hits the coast', description: 'Details here' });
    const first = pickHookStyle(key);
    assert.ok(isHookStyle(first));
    assert.equal(pickHookStyle(key), first);
    // Case / whitespace changes must not move the bucket.
    const sameKey = articleVariantKey({ headline: '  STORM hits   the coast ', description: 'details here' });
    assert.equal(pickHookStyle(sameKey), first);
  });

  it('spreads articles across all three styles', () => {
    const counts: Record<string, number> = { question: 0, shock: 0, direct: 0 };
    for (let i = 0; i < 300; i++) {
      counts[pickHookStyle(`headline-${i}`)]++;
    }
    for (const style of HOOK_STYLES) {
      assert.ok(counts[style] > 60, `expected ${style} to receive a fair share, got ${counts[style]}`);
    }
  });

  it('picks the variant matching the bucket and falls back when the style is missing', () => {
    const variants = [
      { style: 'question', text: 'Did the factory really hide the leak?' },
      { style: 'shock', text: 'Forty tons of waste vanished overnight.' },
      { style: 'direct', text: 'The plant leaked for six years.' },
    ];
    for (const key of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
      const wanted = pickHookStyle(key);
      const picked = pickHookVariant(key, variants);
      assert.ok(picked);
      assert.equal(picked!.style, wanted);
    }
    const onlyShock = variants.filter((v) => v.style === 'shock');
    assert.equal(pickHookVariant('alpha', onlyShock)?.style, 'shock');
    assert.equal(pickHookVariant('alpha', []), null);
  });

  it('composes the hook as the first spoken sentence', () => {
    const spoken = composeSpokenScript('Forty tons of waste vanished overnight', 'The plant leaked for six years. Residents want answers.');
    assert.equal(spoken, 'Forty tons of waste vanished overnight. The plant leaked for six years. Residents want answers.');
    assert.equal(composeSpokenScript('Why now?', 'Because the audit leaked.'), 'Why now? Because the audit leaked.');
    assert.equal(composeSpokenScript('', 'Body only.'), 'Body only.');
  });
});
