import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { AccessToken, TrackSource } from 'livekit-server-sdk';

export interface LiveKitEnvConfig {
  url: string;
  apiKey: string;
  apiSecret: string;
}

export interface ResolvedTenantRecord {
  exists: boolean;
  tenantId?: string;
  status?: string;
  /** Transient backend (e.g. Firestore) unavailable — fail closed, never mint a token. */
  unavailable?: boolean;
}

export function readLiveKitConfig(env: NodeJS.ProcessEnv = process.env): LiveKitEnvConfig | null {
  const url = (env.LIVEKIT_URL || '').trim();
  const apiKey = (env.LIVEKIT_API_KEY || '').trim();
  const apiSecret = (env.LIVEKIT_API_SECRET || '').trim();

  if (!url || !apiKey || !apiSecret) {
    return null;
  }

  return { url, apiKey, apiSecret };
}

export function buildOpaqueIdentity(uid: string): string {
  const digest = createHash('sha256').update(`ob-voice-id:${uid}`).digest('hex').slice(0, 16);
  return `cust_${digest}`;
}

export function buildOpaqueRoomName(uid: string, secret: string, nonce?: string): string {
  const uidTag = createHmac('sha256', secret).update(uid).digest('hex').slice(0, 12);
  const rand = nonce || randomBytes(6).toString('hex');
  return `obv_${uidTag}_${rand}`;
}

const VALID_TENANT_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const ALLOWED_LANGUAGES = new Set(['te-IN', 'hi-IN', 'en-IN', 'unknown']);

export interface LiveKitTokenRouteOptions {
  verifyFirebaseToken: RequestHandler;
  resolveTenant?: (tenantIdOrSlug: string) => Promise<ResolvedTenantRecord>;
  getEnv?: () => NodeJS.ProcessEnv;
  tokenTtlSeconds?: number;
  rateLimitMax?: number;
}

export function createLiveKitTokenRoute(options: LiveKitTokenRouteOptions): Router {
  const router = Router();
  const getEnv = options.getEnv || (() => process.env);
  const ttlSeconds = Math.max(60, Math.min(options.tokenTtlSeconds ?? 300, 900));

  const tokenLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: options.rateLimitMax ?? 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => `${req.user?.uid || 'anon'}:${ipKeyGenerator(req.ip || '127.0.0.1')}`,
    message: {
      success: false,
      code: 'LIVEKIT_RATE_LIMITED',
      error: 'Too many voice session requests. Please wait a moment.',
    },
  });

  router.get('/livekit/health', (_req, res) => {
    const cfg = readLiveKitConfig(getEnv());
    res.json({
      success: true,
      configured: cfg !== null,
      provider: 'livekit',
      sttModel: 'saaras:v4',
      llmModel: 'sarvam-105b-conversations',
      ttsModel: 'bulbul:v4-flash',
    });
  });

  router.post('/livekit/token', options.verifyFirebaseToken, tokenLimiter, async (req: any, res) => {
    const uid = typeof req.user?.uid === 'string' ? req.user.uid.trim() : '';
    if (!uid) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Valid Firebase authentication is required.',
      });
    }

    const body = req.body || {};
    const bodyTenantId = typeof body.tenantId === 'string' ? body.tenantId.trim() : '';
    const headerTenantId =
      typeof req.headers?.['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'].trim() : '';
    const queryTenantId =
      typeof req.query?.tenantId === 'string' ? req.query.tenantId.trim() : '';

    if (!bodyTenantId) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_TENANT_CONTEXT',
        error: 'tenantId is required in request body.',
      });
    }

    if (!VALID_TENANT_RE.test(bodyTenantId)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_TENANT_CONTEXT',
        error: 'Invalid tenantId format.',
      });
    }

    // Reject mismatch between explicit body tenantId and header/query tenant context
    if ((headerTenantId && headerTenantId !== bodyTenantId) || (queryTenantId && queryTenantId !== bodyTenantId)) {
      return res.status(403).json({
        success: false,
        code: 'TENANT_MISMATCH',
        error: 'Tenant context mismatch.',
      });
    }

    // Reject mismatch against verified Firebase token tenant claim (never trust arbitrary headers)
    const tokenTenantClaim =
      typeof req.user?.tenantId === 'string'
        ? req.user.tenantId.trim()
        : typeof req.user?.tenant_id === 'string'
          ? req.user.tenant_id.trim()
          : '';
    const isPrivilegedAdmin = req.user?.admin === true || req.user?.superadmin === true;
    if (tokenTenantClaim && !isPrivilegedAdmin && tokenTenantClaim !== bodyTenantId) {
      return res.status(403).json({
        success: false,
        code: 'TENANT_MISMATCH',
        error: 'Authenticated user is not authorized for this tenant.',
      });
    }

    let resolvedTenantId = bodyTenantId;
    if (options.resolveTenant) {
      let tenantRecord: ResolvedTenantRecord;
      try {
        tenantRecord = await options.resolveTenant(bodyTenantId);
      } catch {
        tenantRecord = { exists: false, unavailable: true };
      }
      // Fail closed: a transient backend outage must not mint a token for an unknown tenant.
      if (!tenantRecord || tenantRecord.unavailable) {
        return res.status(503).json({
          success: false,
          code: 'TENANT_VALIDATION_UNAVAILABLE',
          error: 'Tenant validation is temporarily unavailable. Please try again shortly.',
        });
      }
      if (!tenantRecord.exists) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_TENANT_ID',
          error: 'Invalid Tenant ID.',
        });
      }
      if (tenantRecord.status === 'suspended') {
        return res.status(403).json({
          success: false,
          code: 'TENANT_SUSPENDED',
          error: 'Tenant account is suspended.',
        });
      }
      if (tenantRecord.tenantId) {
        resolvedTenantId = tenantRecord.tenantId;
      }
    }

    const cfg = readLiveKitConfig(getEnv());
    if (!cfg) {
      return res.status(503).json({
        success: false,
        code: 'LIVEKIT_NOT_CONFIGURED',
        error: 'LiveKit real-time voice is not configured on this server.',
      });
    }

    const rawLang = typeof body.preferredLanguage === 'string' ? body.preferredLanguage.trim() : 'unknown';
    const preferredLanguage = ALLOWED_LANGUAGES.has(rawLang) ? rawLang : 'unknown';

    const identity = buildOpaqueIdentity(uid);
    const roomName = buildOpaqueRoomName(uid, cfg.apiSecret);
    const expiresAtEpochSec = Math.floor(Date.now() / 1000) + ttlSeconds;

    const token = new AccessToken(cfg.apiKey, cfg.apiSecret, {
      identity,
      ttl: ttlSeconds,
      metadata: JSON.stringify({
        tenantId: resolvedTenantId,
        preferredLanguage,
        role: 'customer',
      }),
    });

    token.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canPublishSources: [TrackSource.MICROPHONE],
      canSubscribe: true,
      canPublishData: true,
      roomCreate: false,
      roomAdmin: false,
      roomList: false,
    });

    let jwt: string;
    try {
      jwt = await token.toJwt();
    } catch {
      // Malformed (but present) LiveKit credentials must never surface a stack or secret.
      return res.status(503).json({
        success: false,
        code: 'LIVEKIT_TOKEN_GENERATION_FAILED',
        error: 'LiveKit voice session could not be provisioned. Please try again shortly.',
      });
    }

    return res.json({
      success: true,
      url: cfg.url,
      token: jwt,
      roomName,
      identity,
      expiresAt: expiresAtEpochSec,
      ttlSeconds,
      preferredLanguage,
      tenantId: resolvedTenantId,
    });
  });

  return router;
}
