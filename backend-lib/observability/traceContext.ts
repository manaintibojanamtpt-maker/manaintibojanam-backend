import { randomBytes } from 'node:crypto';

export interface ParsedTraceparent {
  version: string;
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const ALL_ZERO_TRACE = '00000000000000000000000000000000';
const ALL_ZERO_SPAN = '0000000000000000';

export function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function generateSpanId(): string {
  return randomBytes(8).toString('hex');
}

/**
 * Parse a W3C traceparent header (`00-<traceId>-<parentSpanId>-<flags>`).
 * Returns null if missing or invalid per W3C Trace Context spec.
 */
export function parseTraceparent(header: unknown): ParsedTraceparent | null {
  if (typeof header !== 'string') return null;
  const trimmed = header.trim();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) return null;

  const [, version, traceId, parentSpanId, traceFlags] = match;
  if (version.toLowerCase() === 'ff') return null;
  if (traceId === ALL_ZERO_TRACE || parentSpanId === ALL_ZERO_SPAN) return null;

  return {
    version: version.toLowerCase(),
    traceId: traceId.toLowerCase(),
    parentSpanId: parentSpanId.toLowerCase(),
    traceFlags: traceFlags.toLowerCase(),
  };
}

export function formatTraceparent(traceId: string, spanId: string, sampled = true): string {
  return `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`;
}

/** Redact common PII & secret patterns from logs, errors, and stack traces. */
export function redactSensitiveText(input: unknown): string {
  if (typeof input !== 'string') return '';
  return input
    .replace(/(bearer\s+)[a-z0-9\-._~+/]+=*/gi, '$1[REDACTED]')
    .replace(/(x-api-key|x-bhojanos-lead-key|authorization|password|otp|pin|secret|token)["':=\s]+[^\s,"'}]+/gi, '$1=[REDACTED]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    .replace(/(?:\+91[\s-]?)?[6-9]\d{9}\b/g, '[REDACTED_PHONE]')
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, '[REDACTED_CARD]');
}

/** Normalize dynamic path segments (IDs, UUIDs, numbers) for low-cardinality route metrics. */
export function normalizeRoutePath(rawPath: string): string {
  const pathOnly = rawPath.split('?')[0] || '/';
  return pathOnly
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:uuid')
    .replace(/\/[0-9a-f]{20,}(?=\/|$)/gi, '/:id')
    .replace(/\/\d+(?=\/|$)/g, '/:num');
}
