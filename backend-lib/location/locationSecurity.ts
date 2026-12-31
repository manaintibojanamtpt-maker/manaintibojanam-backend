/**
 * Location API security helpers: sliding-window rate limiting and optional/required
 * Firebase ID token authentication for cost-bearing Google Maps endpoints.
 */
import type { Request, Response } from 'express';
import { getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const rateBuckets = new Map<string, number[]>();

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0]!.trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function checkLocationRateLimit(
  bucketKey: string,
  maxRequests: number,
  windowMs: number,
  nowMs: number = Date.now(),
): { allowed: boolean; retryAfterSeconds: number } {
  const cutoff = nowMs - windowMs;
  const existing = (rateBuckets.get(bucketKey) ?? []).filter((ts) => ts > cutoff);
  if (existing.length >= maxRequests) {
    rateBuckets.set(bucketKey, existing);
    const oldest = existing[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  existing.push(nowMs);
  rateBuckets.set(bucketKey, existing);
  if (rateBuckets.size > 5000) {
    rateBuckets.clear();
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

export function resetLocationRateLimits(): void {
  rateBuckets.clear();
}

export function enforceLocationRateLimit(
  req: Request,
  res: Response,
  scope: string,
  maxRequests: number,
  windowMs: number,
): boolean {
  const key = `${scope}:${getClientIp(req)}`;
  const check = checkLocationRateLimit(key, maxRequests, windowMs);
  if (!check.allowed) {
    res.setHeader('Retry-After', String(check.retryAfterSeconds));
    res.status(429).json({
      ok: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many location requests. Please retry shortly.',
        retryable: true,
      },
    });
    return false;
  }
  return true;
}

export async function resolveAuthenticatedUid(req: Request): Promise<string | null> {
  const authHeader = String(req.headers.authorization ?? '').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token || getApps().length === 0) {
    return null;
  }
  try {
    const decoded = await getAuth().verifyIdToken(token);
    return decoded.uid || null;
  } catch {
    return null;
  }
}

export async function requireAuthenticatedLocationCaller(
  req: Request,
  res: Response,
): Promise<string | null> {
  if (process.env.LOCATION_AUTH_ENFORCE === 'false') {
    return (await resolveAuthenticatedUid(req)) ?? 'bypass';
  }
  const uid = await resolveAuthenticatedUid(req);
  if (!uid) {
    res.status(401).json({
      ok: false,
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Authentication required for this location endpoint.',
        retryable: false,
      },
    });
    return null;
  }
  return uid;
}
