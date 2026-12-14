import { config } from '../../config/env.js';
import { getDatabase, initDatabase, isDbConnected } from '../../db/index.js';
import { isDbManagedVariable } from '../../config/variables.js';

export interface GoogleOAuthCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface GoogleOAuthResult {
  accessToken: string | null;
  credentials: GoogleOAuthCredentials | null;
  error: string | null;
}

interface TokenCandidate extends GoogleOAuthCredentials {
  source: string;
}

/** Mongo keys that may hold a refresh token, in priority order. */
const REFRESH_TOKEN_KEYS = ['GDRIVE_REFRESH_TOKEN', 'GOOGLE_REFRESH_TOKEN', 'YOUTUBE_REFRESH_TOKEN'];

/** Last credential set that actually produced an access token. */
let cachedWorking: { key: string; credentials: TokenCandidate } | null = null;
let cachedAccessToken: string | null = null;
let cachedAccessTokenExpiresAt = 0;
let cachedScopes: string[] | null = null;

/** Any one of these grants read/write access to Drive files. */
const DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/drive.file',
];

/** Read the granted scopes from an access token. Returns null if introspection fails. */
async function readTokenScopes(accessToken: string): Promise<string[] | null> {
  try {
    const res = await fetch(
      `https://www.googleapis.com/oauth2/v1/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
      { signal: AbortSignal.timeout(10_000) }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { scope?: string };
    const scopes = String(data.scope || '').split(/\s+/).filter(Boolean);
    return scopes.length > 0 ? scopes : null;
  } catch {
    // Google's tokeninfo endpoint being down must not break Drive entirely.
    return null;
  }
}

export function clearGoogleOAuthCache(): void {
  cachedWorking = null;
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
  cachedScopes = null;
}

export function getLastGoogleOAuthError(): string | null {
  return lastAuthError;
}

let lastAuthError: string | null = null;

function credentialsKey(c: GoogleOAuthCredentials): string {
  return `${c.clientId}|${c.clientSecret}|${c.refreshToken.slice(-12)}`;
}

async function readSetting(key: string): Promise<string> {
  try {
    if (!isDbConnected()) return '';
    const db = getDatabase();
    // `config_variables` is the authoritative store; fall back to the legacy
    // `settings` documents written by older builds.
    const row: any = await db
      .collection('config_variables')
      .findOne({ $or: [{ _id: key as any }, { variable: key }] });
    const fromVariables = String(row?.value ?? '').trim();
    if (fromVariables) return fromVariables;

    const legacy: any = await db
      .collection('settings')
      .findOne({ $or: [{ _id: key as any }, { key }] });
    return String(legacy?.value || legacy?.refreshToken || '').trim();
  } catch {
    return '';
  }
}

/**
 * Collects every usable (clientId, clientSecret, refreshToken) combination.
 *
 * Env first, then the settings collection. Previously the DB copy was read
 * first and the *first* token found was used unconditionally — so a revoked
 * `GDRIVE_REFRESH_TOKEN` row in Mongo permanently shadowed a working env
 * token, and every Drive call failed with `invalid_grant`.
 */
async function collectCandidates(): Promise<TokenCandidate[]> {
  const candidates: TokenCandidate[] = [];
  const seen = new Set<string>();

  const push = (clientId: string, clientSecret: string, refreshToken: string, source: string) => {
    if (!clientId || !clientSecret || !refreshToken) return;
    if (!refreshToken.startsWith('1//') && !refreshToken.startsWith('ya29.')) return;
    const key = credentialsKey({ clientId, clientSecret, refreshToken });
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ clientId, clientSecret, refreshToken, source });
  };

  // The working credentials live in Mongo, so make sure the DB is actually up
  // before deciding which tokens exist. Without this, a call that races the
  // boot sequence sees only the env token — and if that one is revoked, Drive
  // looks permanently broken even though valid tokens are sitting in the DB.
  if (!isDbConnected()) {
    try {
      await initDatabase();
    } catch {
      /* fall through to env-only candidates */
    }
  }

  const envClientId = (config.GOOGLE_CLIENT_ID || '').trim();
  const envClientSecret = (config.GOOGLE_CLIENT_SECRET || '').trim();
  const envTokens = Array.from(
    new Set(
      [config.GOOGLE_REFRESH_TOKEN, process.env.GDRIVE_REFRESH_TOKEN, process.env.YOUTUBE_REFRESH_TOKEN]
        .map((t) => (t || '').trim())
        .filter(Boolean)
    )
  );
  // These values reach process.env via the config_variables loader, so label
  // them as database-sourced when that is where they actually came from.
  const envTokenSource = isDbManagedVariable('GOOGLE_REFRESH_TOKEN')
    ? 'database:GOOGLE_REFRESH_TOKEN'
    : 'env';
  for (const token of envTokens) push(envClientId, envClientSecret, token, envTokenSource);

  if (isDbConnected()) {
    const dbClientId =
      (await readSetting('GOOGLE_CLIENT_ID')) || (await readSetting('YOUTUBE_CLIENT_ID')) || envClientId;
    const dbClientSecret =
      (await readSetting('GOOGLE_CLIENT_SECRET')) ||
      (await readSetting('YOUTUBE_CLIENT_SECRET')) ||
      envClientSecret;

    for (const key of REFRESH_TOKEN_KEYS) {
      const value = await readSetting(key);
      if (value) push(dbClientId, dbClientSecret, value, `mongo:${key}`);
    }

    // Cross product fallback: a DB client id with an env refresh token is a
    // valid OAuth pair (same Google Cloud project, different storage).
    for (const token of envTokens) push(dbClientId, dbClientSecret, token, 'mongo-client+env-token');
  }

  return candidates;
}

async function exchangeRefreshToken(candidate: GoogleOAuthCredentials): Promise<GoogleOAuthResult> {
  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: candidate.clientId,
        client_secret: candidate.clientSecret,
        refresh_token: candidate.refreshToken,
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
      return {
        accessToken: null,
        credentials: candidate,
        error: `Google OAuth Token Error (${res.status}): ${body}`,
      };
    }

    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      return { accessToken: null, credentials: candidate, error: 'Google OAuth returned no access_token.' };
    }

    return {
      accessToken: data.access_token,
      credentials: candidate,
      error: null,
    };
  } catch (err: any) {
    return {
      accessToken: null,
      credentials: candidate,
      error: `Network error obtaining Google access token: ${err?.message || err}`,
    };
  }
}

/**
 * Returns a valid Google access token, walking every stored credential pair
 * until one refreshes successfully. Results are cached until expiry, and the
 * winning pair is reused first on the next call.
 */
export async function resolveGoogleAccessToken(
  forceRefresh = false,
  requiredScopes: string[] = DRIVE_SCOPES
): Promise<GoogleOAuthResult> {
  // A cached token is only reusable when it actually has the scopes this
  // caller needs. The YouTube token can refresh perfectly yet be useless for
  // Drive, so scope-warm caches must be re-walked.
  if (
    !forceRefresh &&
    cachedAccessToken &&
    Date.now() < cachedAccessTokenExpiresAt - 60_000 &&
    cachedWorking &&
    (!requiredScopes.length ||
      !cachedScopes ||
      requiredScopes.some((scope) => cachedScopes!.includes(scope)))
  ) {
    return { accessToken: cachedAccessToken, credentials: cachedWorking.credentials, error: null };
  }

  const candidates = await collectCandidates();
  if (candidates.length === 0) {
    lastAuthError =
      'Missing Google OAuth credentials (client ID, client secret, or refresh token). Set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN.';
    return { accessToken: null, credentials: null, error: lastAuthError };
  }

  // Retry the previously working pair first so steady-state runs cost one call.
  const ordered = cachedWorking
    ? [
        ...candidates.filter((c) => credentialsKey(c) === cachedWorking!.key),
        ...candidates.filter((c) => credentialsKey(c) !== cachedWorking!.key),
      ]
    : candidates;

  const errors: string[] = [];
  for (const candidate of ordered) {
    const result = await exchangeRefreshToken(candidate);
    if (result.accessToken) {
      let scopes: string[] | null = null;
      if (requiredScopes.length > 0) {
        scopes = await readTokenScopes(result.accessToken);
        if (scopes && !requiredScopes.some((scope) => scopes!.includes(scope))) {
          // Token refreshed but cannot perform the requested operation: try
          // the next credential instead of caching a token that 403s later.
          errors.push(
            `${candidate.source}: token lacks required scope (granted: ${scopes.join(' ').slice(0, 160)})`
          );
          continue;
        }
      }
      cachedWorking = { key: credentialsKey(candidate), credentials: candidate };
      cachedAccessToken = result.accessToken;
      cachedAccessTokenExpiresAt = Date.now() + 55 * 60 * 1000;
      cachedScopes = scopes;
      lastAuthError = null;
      return result;
    }
    errors.push(`${candidate.source}: ${result.error}`);
  }

  cachedAccessToken = null;
  cachedScopes = null;
  lastAuthError = requiredScopes.length
    ? `No Google credential has a usable scope (${requiredScopes.join(' | ')}) -> ${errors.join(' | ')}`
    : `All Google OAuth refresh tokens failed -> ${errors.join(' | ')}`;
  return { accessToken: null, credentials: null, error: lastAuthError };
}

/** Granted scopes of the currently cached token, for diagnostics. */
export function getGoogleOAuthScopes(): string[] {
  return cachedScopes ? [...cachedScopes] : [];
}

/** Which credential source is currently powering Drive/YouTube calls. */
export function getGoogleOAuthStatus(): {
  configured: boolean;
  source: string | null;
  cachedAccessToken: boolean;
  scopes: string[];
  lastError: string | null;
} {
  return {
    configured: Boolean(cachedWorking),
    scopes: getGoogleOAuthScopes(),
    // Report the credential origin that actually worked (env vs mongo:<key>)
    // rather than a constant, so diagnostics can tell which token is in use.
    source: cachedWorking?.credentials?.source ?? null,
    cachedAccessToken: Boolean(cachedAccessToken && Date.now() < cachedAccessTokenExpiresAt),
    lastError: lastAuthError,
  };
}
