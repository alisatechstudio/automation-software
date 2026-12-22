import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatReelSourceCredit,
  resolveReelFrameRate,
} from '../src/services/renderer/reel.js';

describe('cross-platform reel metadata', () => {
  it('defaults to 30 fps and clamps requested rates to the supported range', () => {
    assert.equal(resolveReelFrameRate(), 30);
    assert.equal(resolveReelFrameRate(23), 24);
    assert.equal(resolveReelFrameRate(29.6), 30);
    assert.equal(resolveReelFrameRate(61), 60);
  });

  it('uses the article host as a clean source credit', () => {
    assert.equal(formatReelSourceCredit('https://www.example.com/story?id=1'), 'example.com');
    assert.equal(formatReelSourceCredit('not a URL'), undefined);
  });
});
