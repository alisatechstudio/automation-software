import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import {
  buildIdFilter,
  buildSearchQuery,
  MASKED_VALUE,
  sanitizeWrite,
  serializeDoc,
} from '../src/server/admin-data.js';

describe('serializeDoc', () => {
  it('makes ObjectIds and Dates JSON-safe', () => {
    const id = new ObjectId();
    const out = serializeDoc({ _id: id, createdAt: new Date('2026-01-02T03:04:05.000Z') });
    assert.equal(out._id, id.toHexString());
    assert.equal(out.createdAt, '2026-01-02T03:04:05.000Z');
  });

  it('masks credential-like fields but leaves ordinary fields alone', () => {
    const out = serializeDoc({ accessToken: 'secret-abc', botToken: 'x', title: 'News', keyPoints: ['a'] });
    assert.equal(out.accessToken, MASKED_VALUE);
    assert.equal(out.botToken, MASKED_VALUE);
    assert.equal(out.title, 'News');
    assert.deepEqual(out.keyPoints, ['a']);
  });

  it('masks config_variables values only for secret variable names', () => {
    assert.equal(serializeDoc({ _id: 'LLM_API_KEY', value: 'sk-123' }, 'config_variables').value, MASKED_VALUE);
    assert.equal(serializeDoc({ _id: 'REEL_DEFAULT_THEME', value: 'canva-studio-a' }, 'config_variables').value, 'canva-studio-a');
  });
});

describe('sanitizeWrite', () => {
  it('rejects operator keys, dot keys and _id changes', () => {
    const out = sanitizeWrite({ $set: { a: 1 }, 'a.b': 2, _id: 'evil', title: 'ok' });
    assert.deepEqual(out, { title: 'ok' });
  });

  it('keeps masked secrets untouched when an existing value is present', () => {
    const out = sanitizeWrite({ accessToken: MASKED_VALUE, title: 'New' }, { accessToken: 'real-token' });
    assert.deepEqual(out, { title: 'New' });
  });

  it('allows a new secret to be written', () => {
    const out = sanitizeWrite({ accessToken: 'new-token' }, { accessToken: 'old-token' });
    assert.equal(out.accessToken, 'new-token');
  });

  it('converts ISO dates on date-like fields', () => {
    const out = sanitizeWrite({ createdAt: '2026-02-03T04:05:06.000Z', title: 'Keep me' });
    assert.ok(out.createdAt instanceof Date);
    assert.equal(out.title, 'Keep me');
  });
});

describe('id and search helpers', () => {
  it('accepts both ObjectId and string ids', () => {
    const hex = '507f1f77bcf86cd799439011';
    const filter = buildIdFilter(hex);
    assert.equal(filter.$or.length, 2);
    assert.equal(filter.$or[1]._id, hex);
    assert.deepEqual(buildIdFilter('custom-id'), { _id: 'custom-id' });
  });

  it('escapes search metacharacters', () => {
    const query = buildSearchQuery('a.b*');
    const pattern = query.$or.find((clause: any) => clause.name)?.name as RegExp;
    assert.equal(pattern.test('a.b*'), true);
    assert.equal(pattern.test('axb'), false);
  });
});
