import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  dashboardFilter, FilterValidationError, literalSearch, metricFilter,
  parseTimeScope, queryInteger, timePredicate,
} from '../src/server/filters.js';

const since = '2027-01-01T00:00:00.000Z';
const until = '2027-01-02T00:00:00.000Z';

describe('dashboard filter predicates', () => {
  it('applies an inclusive start and exclusive end consistently', () => {
    const scope = parseTimeScope({ since, until }, 30);
    assert.deepEqual(timePredicate(scope), { $gte: new Date(since), $lt: new Date(until) });
    const articles = dashboardFilter({ since, until, folderId: 'folder', sourceId: 'rss', status: 'rendered' }, 'articles');
    assert.equal(articles.gdriveFolderId, 'folder');
    assert.equal(articles.sourceId, 'rss');
    assert.equal(articles.status, 'rendered');
    assert.deepEqual(articles.createdAt, timePredicate(scope));
    assert.deepEqual(dashboardFilter({ since, until }, 'logs').createdAt, articles.createdAt);
  });

  it('all time removes default bounds, while keeping folder scope', () => {
    const scope = parseTimeScope({ allTime: '1' }, 30);
    assert.equal(timePredicate(scope), undefined);
    assert.deepEqual(dashboardFilter({ allTime: '1', folderId: 'folder', status: 'all' }, 'logs'), { folderId: 'folder' });
    assert.deepEqual(metricFilter({ ...scope, folderId: 'folder' }), { folderId: 'folder' });
  });

  it('retains the 30-day default for API callers without explicit bounds', () => {
    const now = Date.parse(until);
    assert.deepEqual(timePredicate(parseTimeScope({}, 30), now), { $gte: new Date(now - 30 * 86_400_000) });
    assert.equal(timePredicate(parseTimeScope({})), undefined);
  });

  it('rejects invalid dates, reversed ranges, conflicting scopes and query objects', () => {
    for (const query of [
      { since: 'yesterday' }, { until: '2027-99-99T00:00:00Z' }, { since: until, until: since },
      { since, until: since }, { allTime: '1', since }, { allTime: 'maybe' }, { days: 'NaN' },
      { days: '0' }, { days: '366' }, { since: [since, until] },
    ]) assert.throws(() => parseTimeScope(query), FilterValidationError);
    assert.throws(() => dashboardFilter({ status: { $ne: 'failed' } }, 'logs'), FilterValidationError);
    assert.throws(() => literalSearch({ search: 'x'.repeat(201) }, ['title']), FilterValidationError);
  });

  it('uses literal case-insensitive text search instead of allowing regex patterns', () => {
    const query = literalSearch({ search: ' a+b (test).* ' }, ['title']) as any;
    const predicate = query.$or[0].title;
    const regex = new RegExp(predicate.$regex, predicate.$options);
    assert.equal(regex.test('A+B (test).*'), true);
    assert.equal(regex.test('aaab test whatever'), false);
    assert.equal(literalSearch({ search: '   ' }, ['title']), undefined);
  });

  it('ANDs account and search predicates without overwriting either', () => {
    const query = dashboardFilter({ accountId: 'UC123', accountName: 'News', search: 'election', status: 'failed' }, 'logs');
    assert.equal(query.status, 'failed');
    assert.equal(query.$and.length, 2);
    assert.ok(query.$and[0].$or.some((field: any) => field.errorMessage));
    assert.ok(query.$and[1].$or.some((field: any) => field.channelId === 'UC123'));
    const legacy = query.$and[1].$or.at(-1).$and;
    assert.ok(legacy.some((field: any) => field.pageId?.$in));
    assert.ok(legacy.at(-1).$or.some((field: any) => field.channelTitle === 'News'));
  });

  it('metrics share identical folder/page/date predicates with legacy fetch-time fallback', () => {
    const filter = metricFilter({ ...parseTimeScope({ since, until }, 30), folderId: 'folder', pageId: 'page' });
    assert.equal(filter.folderId, 'folder');
    assert.equal(filter.pageId, 'page');
    assert.deepEqual(filter.$or[0].publishedAt, { $gte: new Date(since), $lt: new Date(until) });
    assert.equal(filter.$or[1].publishedAt, null);
    assert.deepEqual(filter.$or[1].fetchedAt, filter.$or[0].publishedAt);
  });

  it('bounds pagination rather than allowing Mongo limit zero or invalid skips', () => {
    assert.equal(queryInteger(undefined, 'limit', 50, 200), 50);
    assert.equal(queryInteger('200', 'limit', 50, 200), 200);
    assert.equal(queryInteger('0', 'skip', 0, 1_000_000, 0), 0);
    for (const value of ['0', '-1', '201', '10oops', 'NaN', ['10']]) {
      assert.throws(() => queryInteger(value, 'limit', 50, 200), FilterValidationError);
    }
  });
});
