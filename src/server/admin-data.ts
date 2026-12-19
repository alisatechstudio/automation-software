import type { Express, Request, Response } from 'express';
import { ObjectId } from 'mongodb';
import { getDatabase, isDbConnected } from '../db/index.js';

/**
 * Generic CRUD over every MongoDB collection used by the automation.
 *
 * Values are JSON-safe: ObjectIds become hex strings, Dates become ISO
 * strings, and credential-like fields are masked. Writes refuse operator
 * keys, protect the auth collections, and preserve masked values so opening
 * and saving a record never wipes a secret.
 */

export const MASKED_VALUE = '••••••••';
const SECRET_KEY = /(token|secret|password|pin|hash|salt|apikey|api_key|credential|authorization)/i;
const SAFE_COLLECTION = /^[a-z][a-z0-9_]*$/;
const SAFE_FIELD = /^[A-Za-z0-9_][A-Za-z0-9_ -]*$/;
const DATE_FIELDS = /(At$|Date$|_at$|_date$|^created|^updated|^expires|^pub|^shared|^lastPolled|^lastShared|^lastPosted)/i;
const WRITE_PROTECTED = new Set(['app_auth', 'app_sessions']);
const SEARCH_FIELDS = [
  '_id', 'name', 'title', 'url', 'link', 'status', 'category', 'articleTitle',
  'videoTitle', 'variable', 'key', 'pageName', 'channelName', 'groupName',
  'description', 'cleanTitle', 'folderId', 'sourceId',
];

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !(value instanceof ObjectId);
}

/** Convert BSON values to JSON-safe values while masking credential fields. */
export function serializeDoc(doc: any, collection?: string): any {
  const convert = (value: any, key: string = ''): any => {
    if (value === null || value === undefined) return null;
    if (value instanceof ObjectId) return value.toHexString();
    if (value instanceof Date) return value.toISOString();
    if (Buffer.isBuffer(value)) return '[binary]';
    if (Array.isArray(value)) return value.map((item) => convert(item, key));
    if (isPlainObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, convert(v, k)]));
    }
    if (SECRET_KEY.test(key) && value !== '') return MASKED_VALUE;
    return value;
  };

  const plain = convert(doc);
  if (collection === 'config_variables') {
    const variable = String(doc?.variable || doc?._id || '');
    if (SECRET_KEY.test(variable) && plain.value) plain.value = MASKED_VALUE;
  }
  return plain;
}

/** Reject operator/dot keys and convert ISO date strings back to Date. */
export function sanitizeWrite(input: any, existing?: any): Record<string, any> {
  if (!isPlainObject(input)) throw new Error('Record must be a JSON object.');

  const clean = (source: Record<string, any>, previous: any): Record<string, any> => {
    const out: Record<string, any> = {};
    for (const [key, value] of Object.entries(source)) {
      if (key === '_id' || key.startsWith('$') || key.includes('.') || !SAFE_FIELD.test(key)) continue;
      if (value === MASKED_VALUE && previous && previous[key]) continue;
      if (Array.isArray(value)) {
        out[key] = value.map((item) => (isPlainObject(item) ? clean(item, null) : item));
        continue;
      }
      if (isPlainObject(value)) {
        out[key] = clean(value, isPlainObject(previous?.[key]) ? previous[key] : null);
        continue;
      }
      if (
        typeof value === 'string' &&
        DATE_FIELDS.test(key) &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)
      ) {
        const parsed = new Date(value);
        if (!Number.isNaN(parsed.getTime())) {
          out[key] = parsed;
          continue;
        }
      }
      out[key] = value;
    }
    return out;
  };

  return clean(input, existing);
}

/** Match both ObjectId and string ids: many collections use string _id values. */
export function buildIdFilter(id: string): any {
  if (/^[0-9a-fA-F]{24}$/.test(id)) {
    return { $or: [{ _id: new ObjectId(id) }, { _id: id }] };
  }
  return { _id: id };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildSearchQuery(search: string): any {
  const term = String(search || '').trim();
  if (!term) return {};
  const pattern = new RegExp(escapeRegExp(term), 'i');
  return { $or: SEARCH_FIELDS.map((field) => ({ [field]: pattern })) };
}

async function collectionNames(): Promise<string[]> {
  if (!isDbConnected()) throw new Error('Database is not connected.');
  const collections = await getDatabase().listCollections({}, { nameOnly: true }).toArray();
  return collections
    .map((c) => String(c.name))
    .filter((name) => SAFE_COLLECTION.test(name) && !name.startsWith('system.'))
    .sort();
}

async function requireCollection(name: string): Promise<string> {
  if (!SAFE_COLLECTION.test(name)) throw new Error('Invalid collection name.');
  const names = await collectionNames();
  if (!names.includes(name)) throw new Error(`Unknown collection: ${name}`);
  return name;
}

function fail(res: Response, error: any, status = 400): Response {
  const message = error instanceof Error ? error.message : String(error);
  if (/database is not connected/i.test(message)) return res.status(503).json({ error: message });
  if (/unknown collection|invalid collection/i.test(message)) return res.status(404).json({ error: message });
  return res.status(status).json({ error: message });
}

export function registerAdminDataRoutes(app: Express): void {
  app.get('/api/admin/collections', async (_req: Request, res: Response) => {
    try {
      const names = await collectionNames();
      const db = getDatabase();
      const collections = await Promise.all(
        names.map(async (name) => ({ name, count: await db.collection(name).countDocuments({}) }))
      );
      res.json({ collections, writeProtected: [...WRITE_PROTECTED] });
    } catch (err: any) {
      fail(res, err);
    }
  });

  app.get('/api/admin/data/:collection', async (req: Request, res: Response) => {
    try {
      const name = await requireCollection(req.params.collection);
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 25));
      const skip = Math.max(0, Number(req.query.skip) || 0);
      const sortBy = String(req.query.sortBy || 'createdAt');
      const sortField = SAFE_FIELD.test(sortBy) ? sortBy : 'createdAt';
      const sortDir = req.query.sortDir === 'asc' ? 1 : -1;
      const query = { ...buildSearchQuery(String(req.query.search || '')) };
      const collection = getDatabase().collection(name);
      const total = await collection.countDocuments(query);
      const docs = await collection
        .find(query)
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limit)
        .toArray();
      res.json({ docs: docs.map((doc: any) => serializeDoc(doc, name)), total, limit, skip });
    } catch (err: any) {
      fail(res, err);
    }
  });

  app.get('/api/admin/data/:collection/:id', async (req: Request, res: Response) => {
    try {
      const name = await requireCollection(req.params.collection);
      const doc = await getDatabase().collection(name).findOne(buildIdFilter(req.params.id));
      if (!doc) return res.status(404).json({ error: 'Record not found.' });
      res.json({ doc: serializeDoc(doc, name) });
    } catch (err: any) {
      fail(res, err);
    }
  });

  app.post('/api/admin/data/:collection', async (req: Request, res: Response) => {
    try {
      const name = await requireCollection(req.params.collection);
      if (WRITE_PROTECTED.has(name)) return res.status(403).json({ error: `${name} is write-protected.` });
      const payload = sanitizeWrite(req.body);
      const id = payload._id || new ObjectId();
      delete payload._id;
      const result = await getDatabase().collection(name).insertOne({
        ...payload,
        _id: id,
        ...(Object.prototype.hasOwnProperty.call(payload, 'createdAt') ? {} : { createdAt: new Date() }),
      });
      res.status(201).json({ id: result.insertedId instanceof ObjectId ? result.insertedId.toHexString() : String(result.insertedId) });
    } catch (err: any) {
      fail(res, err);
    }
  });

  app.patch('/api/admin/data/:collection/:id', async (req: Request, res: Response) => {
    try {
      const name = await requireCollection(req.params.collection);
      if (WRITE_PROTECTED.has(name)) return res.status(403).json({ error: `${name} is write-protected.` });
      const collection = getDatabase().collection(name);
      const filter = buildIdFilter(req.params.id);
      const existing = await collection.findOne(filter);
      if (!existing) return res.status(404).json({ error: 'Record not found.' });
      const payload = sanitizeWrite(req.body, existing);
      if (Object.keys(payload).length === 0) return res.json({ modifiedCount: 0, message: 'No changes to save.' });
      const result = await collection.updateOne(filter, { $set: payload });
      res.json({ modifiedCount: result.modifiedCount });
    } catch (err: any) {
      fail(res, err);
    }
  });

  app.delete('/api/admin/data/:collection/:id', async (req: Request, res: Response) => {
    try {
      const name = await requireCollection(req.params.collection);
      if (WRITE_PROTECTED.has(name)) return res.status(403).json({ error: `${name} is write-protected.` });
      const result = await getDatabase().collection(name).deleteOne(buildIdFilter(req.params.id));
      if (!result.deletedCount) return res.status(404).json({ error: 'Record not found.' });
      res.json({ deletedCount: result.deletedCount });
    } catch (err: any) {
      fail(res, err);
    }
  });
}
