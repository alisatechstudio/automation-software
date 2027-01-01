// Shared validation and MongoDB predicates for dashboard scope queries.
export class FilterValidationError extends Error {}

export type ScopeQuery = Record<string, unknown>;
export interface TimeScope {
  since?: string;
  until?: string;
  allTime?: boolean;
  days?: number;
}

export function queryText(value: unknown, name: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new FilterValidationError(`${name} must be a string`);
  return value.trim();
}

export function queryInteger(value: unknown, name: string, fallback: number, max: number, min = 1): number {
  if (value === undefined || value === '') return fallback;
  const text = queryText(value, name);
  if (!/^\d+$/.test(text)) throw new FilterValidationError(`${name} must be an integer`);
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new FilterValidationError(`${name} must be between ${min} and ${max}`);
  }
  return n;
}

export function parseTimeScope(query: ScopeQuery, defaultDays?: number): TimeScope {
  const all = queryText(query.allTime, 'allTime');
  if (all && all !== '1' && all !== 'true' && all !== '0' && all !== 'false') {
    throw new FilterValidationError('allTime must be 1 or 0');
  }
  const since = queryText(query.since, 'since');
  const until = queryText(query.until, 'until');
  const allTime = all === '1' || all === 'true';
  if (allTime && (since || until)) throw new FilterValidationError('All time cannot be combined with date bounds');
  for (const [name, value] of Object.entries({ since, until })) {
    if (value && (!/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value)))) {
      throw new FilterValidationError(`${name} must be a valid ISO date`);
    }
  }
  if (since && until && Date.parse(since) >= Date.parse(until)) {
    throw new FilterValidationError('Start must be before end');
  }
  const days = query.days === undefined ? defaultDays : queryInteger(query.days, 'days', defaultDays ?? 30, 365);
  return { since: since || undefined, until: until || undefined, allTime, days };
}

export function timePredicate(scope: TimeScope, now = Date.now()): Record<string, Date> | undefined {
  if (scope.allTime) return undefined;
  const bounds: Record<string, Date> = {};
  if (scope.since) bounds.$gte = new Date(scope.since);
  else if (scope.days !== undefined) bounds.$gte = new Date(now - scope.days * 86_400_000);
  if (scope.until) bounds.$lt = new Date(scope.until);
  return Object.keys(bounds).length ? bounds : undefined;
}

export function literalSearch(query: ScopeQuery, fields: string[]): Record<string, unknown> | undefined {
  const search = queryText(query.search, 'search');
  if (!search) return undefined;
  if (search.length > 200) throw new FilterValidationError('Search must be at most 200 characters');
  const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { $or: fields.map(field => ({ [field]: { $regex: escaped, $options: 'i' } })) };
}

export function dashboardFilter(query: ScopeQuery, kind: 'articles' | 'logs'): Record<string, any> {
  const filter: Record<string, any> = {};
  const dates = timePredicate(parseTimeScope(query));
  if (dates) filter.createdAt = dates;
  for (const [name, field] of Object.entries(kind === 'articles'
    ? { status: 'status', sourceId: 'sourceId', folderId: 'gdriveFolderId' }
    : { status: 'status', pageId: 'pageId', folderId: 'folderId' })) {
    const value = queryText(query[name], name);
    if (value && value !== 'all') filter[field] = value;
  }
  const clauses: Record<string, unknown>[] = [];
  const search = literalSearch(query, kind === 'articles'
    ? ['headline', 'title', 'source', 'category', 'errorMessage']
    : ['articleTitle', 'videoTitle', 'pageName', 'pageId', 'channelTitle', 'channelId', 'channelName', 'chatId', 'groupName', 'errorMessage']);
  if (search) clauses.push(search);
  if (kind === 'logs') {
    const accountId = queryText(query.accountId, 'accountId');
    const accountName = queryText(query.accountName, 'accountName');
    // Account IDs are authoritative. Legacy rows without IDs can match by name.
    if (accountId || accountName) {
      const ids = ['pageId', 'channelId', 'chatId', 'groupId'];
      const names = ['pageName', 'channelTitle', 'channelName', 'groupName'];
      const matches: Record<string, unknown>[] = accountId ? ids.map(field => ({ [field]: accountId })) : [];
      if (accountName) matches.push(accountId
        ? { $and: [...ids.map(field => ({ [field]: { $in: [null, ''] } })), { $or: names.map(field => ({ [field]: accountName })) }] }
        : { $or: names.map(field => ({ [field]: accountName })) });
      clauses.push({ $or: matches });
    }
  }
  if (clauses.length) filter.$and = clauses;
  return filter;
}

export function metricFilter(scope: TimeScope & { pageId?: string; folderId?: string }): Record<string, any> {
  const filter: Record<string, any> = {};
  const dates = timePredicate(scope);
  if (dates) filter.$or = [{ publishedAt: dates }, { publishedAt: null, fetchedAt: dates }];
  if (scope.pageId) filter.pageId = scope.pageId;
  if (scope.folderId) filter.folderId = scope.folderId;
  return filter;
}
