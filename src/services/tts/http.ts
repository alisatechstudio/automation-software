export interface TtsHttpRequest {
  providerName: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  timeoutMs?: number;
  successDetail?: string;
}

/**
 * HTTP statuses that mean the provider itself is unusable (bad/absent key,
 * endpoint missing, quota exhausted) rather than a transient glitch. These
 * get quarantined for the rest of the process so the fallback chain stops
 * paying for a doomed round-trip on every single reel.
 */
const FATAL_STATUSES = new Set([401, 402, 403, 404, 405, 501]);

const quarantined = new Map<string, { reason: string; at: number }>();

export function isTtsProviderQuarantined(providerName: string): boolean {
  return quarantined.has(providerName);
}

export function getTtsProviderQuarantine(): Record<string, string> {
  return Object.fromEntries(Array.from(quarantined.entries()).map(([k, v]) => [k, v.reason]));
}

export function resetTtsProviderQuarantine(): void {
  quarantined.clear();
}

/** Mark a provider unusable for the rest of the process (async multi-step providers). */
export function quarantineTtsProvider(providerName: string, reason: string): void {
  quarantined.set(providerName, { reason: reason.slice(0, 240), at: Date.now() });
}

/**
 * Executes a JSON-to-audio POST request with timeout handling and minimum buffer validation.
 */
export async function postTtsAudioRequest(req: TtsHttpRequest): Promise<Buffer | null> {
  if (isTtsProviderQuarantined(req.providerName)) {
    return null;
  }

  try {
    const response = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(req.timeoutMs ?? 15000),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const snippet = errText.replace(/\s+/g, ' ').slice(0, 240) || response.statusText;
      console.warn(`[${req.providerName}] ⚠️ HTTP ${response.status}: ${snippet}`);
      // OpenAI reports exhausted credits with 429, not 402. Rate limits are
      // normally transient, but an insufficient_quota body is just as fatal as
      // a bad key and must not be retried on every reel.
      const quotaExhausted =
        response.status === 429 &&
        /insufficient_quota|no credits remaining|billing hard limit/i.test(errText);
      if (FATAL_STATUSES.has(response.status) || quotaExhausted) {
        quarantined.set(req.providerName, { reason: `HTTP ${response.status}: ${snippet}`, at: Date.now() });
        console.warn(
          `[${req.providerName}] ⛔ Disabled for this process after HTTP ${response.status} — falling through to the next TTS provider.`
        );
      }
      return null;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > 500) {
      const detail = req.successDetail ? `, ${req.successDetail}` : '';
      console.log(`[${req.providerName}] ✅ Voiceover generated successfully (${buffer.length} bytes${detail})`);
      return buffer;
    }

    console.warn(`[${req.providerName}] Returned buffer too small (${buffer.length} bytes)`);
    return null;
  } catch (err: any) {
    console.warn(`[${req.providerName}] ⚠️ Synthesis error: ${err?.message || err}`);
    return null;
  }
}
