import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { getDatabase } from '../../db/index.js';

/**
 * Database-backed app lock.
 *
 * The PIN is never stored in code or .env: only a salted scrypt hash lives in
 * MongoDB. Sessions are opaque random tokens; only their SHA-256 hashes are
 * stored, so a database read cannot be replayed as a bearer token.
 */

const PIN_COLLECTION = 'app_auth';
const SESSION_COLLECTION = 'app_sessions';
const PIN_DOC_KEY = 'app-pin';
export const DEFAULT_PIN = '1652';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

interface PinDoc {
  key: string;
  salt: string;
  hash: string;
  updatedAt: Date;
}

interface SessionDoc {
  tokenHash: string;
  createdAt: Date;
  expiresAt: Date;
}

interface AttemptState {
  count: number;
  windowStart: number;
}

// Per-process throttle. On serverless each instance has its own counter, but
// the database-backed PIN check itself is still enforced on every request.
const attemptStates = new Map<string, AttemptState>();

function hashPin(pin: string, salt: string): string {
  return scryptSync(pin, salt, 64).toString('hex');
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Accept 4-8 digits so the configured PIN can be changed later. */
export function normalizePin(value: unknown): string | null {
  const pin = String(value ?? '').trim();
  return /^\d{4,8}$/.test(pin) ? pin : null;
}

function newSalt(): string {
  return randomBytes(16).toString('hex');
}

/** Create the PIN record on first use. Existing records are never overwritten. */
export async function ensurePinRecord(): Promise<void> {
  const col = getDatabase().collection<PinDoc>(PIN_COLLECTION);
  if (await col.findOne({ key: PIN_DOC_KEY })) return;
  const salt = newSalt();
  await col.updateOne(
    { key: PIN_DOC_KEY },
    { $setOnInsert: { key: PIN_DOC_KEY, salt, hash: hashPin(DEFAULT_PIN, salt), updatedAt: new Date() } },
    { upsert: true }
  );
}

/** Force-set the stored PIN. Used at setup time; also safe to re-run. */
export async function setPin(pin: string): Promise<void> {
  const salt = newSalt();
  await getDatabase().collection<PinDoc>(PIN_COLLECTION).updateOne(
    { key: PIN_DOC_KEY },
    { $set: { salt, hash: hashPin(pin, salt), updatedAt: new Date() } },
    { upsert: true }
  );
}

export async function verifyPin(value: unknown): Promise<boolean> {
  const pin = normalizePin(value);
  if (!pin) return false;
  await ensurePinRecord();
  const doc = await getDatabase().collection<PinDoc>(PIN_COLLECTION).findOne({ key: PIN_DOC_KEY });
  if (!doc) return false;
  const actual = Buffer.from(hashPin(pin, doc.salt), 'hex');
  const expected = Buffer.from(doc.hash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function changePin(currentPin: unknown, nextPin: unknown): Promise<{ ok: boolean; error?: string }> {
  const next = normalizePin(nextPin);
  if (!next) return { ok: false, error: 'New PIN must be 4-8 digits' };
  if (!(await verifyPin(currentPin))) return { ok: false, error: 'Current PIN is incorrect' };
  await setPin(next);
  return { ok: true };
}

export async function createSession(): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await getDatabase().collection<SessionDoc>(SESSION_COLLECTION).insertOne({
    tokenHash: hashToken(token),
    createdAt: new Date(),
    expiresAt,
  });
  return { token, expiresAt };
}

export async function isValidSession(token: string | null | undefined): Promise<boolean> {
  if (!token || token.length < 32) return false;
  const session = await getDatabase().collection<SessionDoc>(SESSION_COLLECTION).findOne({
    tokenHash: hashToken(token),
    expiresAt: { $gt: new Date() },
  });
  return !!session;
}

export async function revokeSession(token: string | null | undefined): Promise<void> {
  if (!token) return;
  await getDatabase().collection<SessionDoc>(SESSION_COLLECTION).deleteOne({ tokenHash: hashToken(token) });
}

/** Invalidate every session, e.g. after the PIN is changed. */
export async function revokeAllSessions(): Promise<void> {
  await getDatabase().collection<SessionDoc>(SESSION_COLLECTION).deleteMany({});
}

export async function countActiveSessions(): Promise<number> {
  return getDatabase().collection<SessionDoc>(SESSION_COLLECTION).countDocuments({ expiresAt: { $gt: new Date() } });
}

export function getTokenFromHeader(header: string | undefined): string | null {
  if (!header) return null;
  const bearer = header.match(/^Bearer\s+(.+)$/i);
  return (bearer ? bearer[1] : header).trim() || null;
}

export function checkPinAttempts(key: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const state = attemptStates.get(key);
  if (!state || now - state.windowStart >= ATTEMPT_WINDOW_MS) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (state.count >= MAX_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.ceil((ATTEMPT_WINDOW_MS - (now - state.windowStart)) / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordFailedPinAttempt(key: string): void {
  const now = Date.now();
  const state = attemptStates.get(key);
  if (!state || now - state.windowStart >= ATTEMPT_WINDOW_MS) {
    attemptStates.set(key, { count: 1, windowStart: now });
  } else {
    state.count += 1;
  }
}

export function clearPinAttempts(key: string): void {
  attemptStates.delete(key);
}
