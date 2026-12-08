/**
 * Shared Firestore Quota Circuit-Breaker & Backoff Coordinator
 *
 * Tracks Firestore RESOURCE_EXHAUSTED / Quota exceeded state across routes
 * with rate-limited sanitized logging for backoff start and recovery.
 */

export interface QuotaLogFn {
  (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void;
}

export interface QuotaBackoffOptions {
  backoffMs?: number;
  warnIntervalMs?: number;
  now?: () => number;
  log?: QuotaLogFn;
}

export interface QuotaBackoffTracker {
  isBackedOff(): boolean;
  getBackoffUntil(): number;
  noteQuotaExceeded(source: string, correlationId?: string): void;
  noteSuccess(source: string, correlationId?: string): void;
  resetForTesting(): void;
}

export function isFirestoreQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    const str = String(err ?? '').toLowerCase();
    return str.includes('quota exceeded') || str.includes('resource_exhausted');
  }
  const obj = err as { code?: unknown; message?: unknown };
  const msg = String(obj.message ?? obj.code ?? '').toLowerCase();
  return (
    obj.code === 8 ||
    obj.code === 'RESOURCE_EXHAUSTED' ||
    msg.includes('quota exceeded') ||
    msg.includes('resource_exhausted')
  );
}

export function createQuotaBackoffTracker(options: QuotaBackoffOptions = {}): QuotaBackoffTracker {
  const defaultBackoffMs = Number(process.env.FIRESTORE_QUOTA_BACKOFF_MS || 15 * 60 * 1000);
  const backoffMs = options.backoffMs ?? defaultBackoffMs;
  const warnIntervalMs = options.warnIntervalMs ?? 60_000;
  const nowFn = options.now ?? (() => Date.now());
  const log = options.log;

  let backoffUntil = 0;
  let lastWarnAt = 0;
  let wasBackedOff = false;

  return {
    isBackedOff(): boolean {
      return nowFn() < backoffUntil;
    },
    getBackoffUntil(): number {
      return backoffUntil;
    },
    noteQuotaExceeded(source: string, correlationId?: string): void {
      const now = nowFn();
      const newlyEntered = now >= backoffUntil;
      backoffUntil = now + backoffMs;
      wasBackedOff = true;

      if (newlyEntered || now - lastWarnAt > warnIntervalMs) {
        lastWarnAt = now;
        log?.('warn', 'Firestore quota exceeded — pausing non-critical Firestore traffic', {
          source,
          correlationId,
          backoffMinutes: Math.round(backoffMs / 60_000),
          backoffUntilIso: new Date(backoffUntil).toISOString(),
        });
      }
    },
    noteSuccess(source: string, correlationId?: string): void {
      if (wasBackedOff && nowFn() >= backoffUntil) {
        wasBackedOff = false;
        backoffUntil = 0;
        log?.('info', 'Firestore quota backoff recovered', {
          source,
          correlationId,
        });
      }
    },
    resetForTesting(): void {
      backoffUntil = 0;
      lastWarnAt = 0;
      wasBackedOff = false;
    },
  };
}

export const sharedFirestoreQuotaTracker = createQuotaBackoffTracker();
