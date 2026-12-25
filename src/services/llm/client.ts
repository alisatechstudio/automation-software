const LOOPBACK_URL_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i;

export const NARAROUTER_BASE_URL = 'https://router.bynara.id/v1';
export const NARAROUTER_DEFAULT_CHAT_MODEL = 'gpt-5.6-luna';
export const NARAROUTER_FALLBACK_MODELS = ['gpt-5.6-luna', 'qwen3.8-flash', 'glm-5.3-flash', 'mimo-v2.6-flash', 'deepseek-v4.1-flash'] as const;

/** OmniRoute is a local-first OpenAI-compatible gateway (default port 20128). */
export const OMNIROUTE_BASE_URL = 'http://localhost:20128/v1';
export const OMNIROUTE_DEFAULT_CHAT_MODEL = 'auto';

function extractHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Detects 1M-context model IDs (e.g. `claude-sonnet-4-6[1m]`, `gpt-5.2[1m]`,
 * `gemini-2.5-pro-1m`). 1M-context models are only available through the
 * freeLMAPI router, so callers must route them exclusively there.
 */
export function is1mContextModel(model: string): boolean {
  const clean = (model || '').trim();
  if (!clean) return false;
  return /\[1m\]/i.test(clean) || /(?<!\d)1m(?!\d)/i.test(clean.replace(/-/g, ' '));
}

/**
 * Checks whether a base URL targets a local loopback address unreachable from Vercel.
 */
export function isLoopbackLlmUrl(baseUrl: string): boolean {
  return LOOPBACK_URL_RE.test((baseUrl || '').trim());
}

/**
 * Checks whether an API key or base URL targets the NaraRouter gateway (`router.bynara.id`).
 */
export function isNaraRouterEndpoint(apiKey: string, baseUrl: string): boolean {
  const cleanKey = (apiKey || '').trim();
  const host = extractHostname((baseUrl || '').trim());
  return cleanKey.startsWith('sk-nry-') || host === 'router.bynara.id' || host.endsWith('.bynara.id');
}

/**
 * Checks whether a base URL targets an OmniRoute gateway (default port 20128,
 * or a self-hosted/remote host whose name contains "omniroute"). Explicit
 * `OMNIROUTE_*` env vars take precedence in config resolution; this helper
 * also lets generic `LLM_API_KEY` / `LLM_BASE_URL` values be recognized.
 */
export function isOmniRouteEndpoint(apiKey: string, baseUrl: string): boolean {
  const cleanKey = (apiKey || '').trim();
  const cleanUrl = (baseUrl || '').trim();
  if (cleanKey && (process.env.OMNIROUTE_API_KEY || '').trim() === cleanKey) return true;
  if (!cleanUrl) return false;
  try {
    const url = new URL(cleanUrl);
    const host = url.hostname.toLowerCase();
    return url.port === '20128' || host.includes('omniroute');
  } catch {
    return false;
  }
}

/**
 * Checks whether an OpenAI-compatible router endpoint has credentials and is reachable from the current runtime.
 */
export function isLlmEndpointConfigured(apiKey: string, baseUrl: string): boolean {
  const cleanKey = (apiKey || '').trim();
  const cleanUrl = (baseUrl || '').trim();
  if (!cleanKey || !cleanUrl) return false;
  // Loopback URLs are unreachable from serverless platforms (Render/Vercel)
  if ((process.env.RENDER || process.env.VERCEL) && isLoopbackLlmUrl(cleanUrl)) {
    return false;
  }
  return true;
}

/**
 * Returns the ordered list of chat models to try for the active OpenAI-compatible router.
 */
export function resolveChatFallbackModels(
  primaryModel: string,
  apiKey: string,
  baseUrl: string
): string[] {
  // 1M-context models are only served by the freeLMAPI router — never swap in
  // router fallbacks for them.
  if (is1mContextModel(primaryModel)) {
    return [primaryModel].filter(Boolean);
  }
  // On serverless (Render/Vercel), limit to primary model only for faster cold starts
  if (process.env.RENDER || process.env.VERCEL) {
    return [primaryModel].filter(Boolean);
  }
  // `free-router` is a model alias that only the local freeLMAPI router serves.
  // Sending it to any other OpenAI-compatible endpoint just burns a round trip on
  // a guaranteed 404 before the real model is retried.
  // OmniRoute handles quota-aware fallback across its connected free providers
  // inside the gateway (`auto`, `auto/cheap`, ...), so do not append router-specific
  // model aliases or NaraRouter fallbacks.
  if (isOmniRouteEndpoint(apiKey, baseUrl)) {
    return [primaryModel].filter(Boolean);
  }
  const fallbacks = isNaraRouterEndpoint(apiKey, baseUrl)
    ? NARAROUTER_FALLBACK_MODELS
    : isLoopbackLlmUrl(baseUrl)
    ? ['free-router']
    : [];
  return Array.from(new Set([primaryModel, ...fallbacks].filter(Boolean)));
}

/**
 * Normalizes an OpenAI-compatible base URL (with or without `/v1`) and appends the target route.
 */
export function resolveLlmEndpoint(baseUrl: string, routePath: string): string {
  const normalized = (baseUrl || '').trim().replace(/\/+$/, '');
  const cleanRoute = routePath.startsWith('/') ? routePath : `/${routePath}`;
  return normalized.endsWith('/v1')
    ? `${normalized}${cleanRoute}`
    : `${normalized}/v1${cleanRoute}`;
}
