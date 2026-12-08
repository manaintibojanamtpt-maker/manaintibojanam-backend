/**
 * Strips any `x-api-key` / `X-API-Key` header added internally by
 * `sarvam-conv-ai-sdk` when calling BhojanOS's allowlisted backend runtime proxy.
 * The real `SARVAM_VOICE_AGENTS_API_KEY` is injected exclusively on the backend.
 */
export function stripSarvamApiKeyHeader(headers: HeadersInit | undefined): HeadersInit | undefined {
  if (!headers) return headers;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    const next = new Headers(headers);
    next.delete('x-api-key');
    next.delete('X-API-Key');
    return next;
  }
  if (Array.isArray(headers)) {
    return headers.filter(([k]) => k.toLowerCase() !== 'x-api-key');
  }
  const nextObj: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== 'x-api-key') {
      nextObj[k] = v;
    }
  }
  return nextObj;
}

export async function runWithSarvamProxyFetch<T>(
  proxyBaseUrl: string,
  fn: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  if (typeof originalFetch !== 'function') {
    return fn();
  }

  const normalizedPrefix = proxyBaseUrl.replace(/\/+$/, '');
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (normalizedPrefix && urlStr.startsWith(normalizedPrefix)) {
      const sanitizedInit: RequestInit = {
        ...(init || {}),
        headers: stripSarvamApiKeyHeader(init?.headers),
      };
      return originalFetch(input, sanitizedInit);
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}
