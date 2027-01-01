import type { Express, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import {
  getSarvamModelRouter,
  ProviderUnavailableError,
  ProviderUpstreamError,
  SarvamModelRouter,
  type ChatCompletionRequest,
} from './sarvamModelRouter.js';

export interface AuthenticatedTokenFactoryUser {
  uid: string;
  admin?: boolean;
}

export interface SarvamTokenFactoryRouteOptions {
  verifyFirebaseToken: (token: string) => Promise<AuthenticatedTokenFactoryUser>;
  getTenantMemberships: (uid: string) => Promise<Array<{ tenantId: string; role?: string }>>;
  router?: SarvamModelRouter;
}

interface AuthenticatedRequest extends Request {
  authUser?: AuthenticatedTokenFactoryUser;
  authMemberships?: Array<{ tenantId: string; role?: string }>;
}

const OWNER_OR_ADMIN_ROLES = new Set(['owner', 'admin', 'superadmin', 'manager']);

export function registerSarvamTokenFactoryRoutes(
  app: Express,
  options?: SarvamTokenFactoryRouteOptions
) {
  const router = options?.router ?? getSarvamModelRouter();

  const aiRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    message: { ok: false, error: 'Too many AI requests. Please slow down.' },
    standardHeaders: true,
    legacyHeaders: false,
  });

  const requireAuthenticatedUser = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ) => {
    if (!options?.verifyFirebaseToken) {
      return res.status(503).json({
        ok: false,
        code: 'AUTH_NOT_CONFIGURED',
        error: 'Authentication verifier is not configured.',
      });
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        ok: false,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: Bearer Firebase ID token required.',
      });
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      return res.status(401).json({
        ok: false,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: Empty Bearer token.',
      });
    }

    try {
      const user = await options.verifyFirebaseToken(token);
      req.authUser = user;
      req.authMemberships = user.admin
        ? []
        : await options.getTenantMemberships(user.uid);
      return next();
    } catch {
      return res.status(401).json({
        ok: false,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: Invalid or expired Firebase ID token.',
      });
    }
  };

  // 1. Chat Completions (Authenticated + Tenant-Scoped + Rate-Limited)
  app.post(
    '/api/ai/token-factory/chat',
    aiRateLimiter,
    requireAuthenticatedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const user = req.authUser!;
        const memberships = req.authMemberships || [];
        const { role, model, messages, temperature, maxTokens } = req.body || {};

        if (!messages || !Array.isArray(messages) || messages.length === 0) {
          return res.status(400).json({
            ok: false,
            error: 'Missing or invalid "messages" array in request body.',
          });
        }

        const requestedTenantId =
          (typeof req.body?.tenantId === 'string' && req.body.tenantId.trim()) ||
          (typeof req.headers['x-tenant-id'] === 'string' && req.headers['x-tenant-id'].trim()) ||
          undefined;

        let verifiedTenantId: string | undefined;
        if (requestedTenantId) {
          const hasAccess =
            user.admin === true ||
            memberships.some((m) => m.tenantId === requestedTenantId);
          if (!hasAccess) {
            return res.status(403).json({
              ok: false,
              code: 'FORBIDDEN_TENANT',
              error: 'Forbidden: Caller does not have access to requested tenant.',
            });
          }
          verifiedTenantId = requestedTenantId;
        } else if (memberships.length > 0) {
          verifiedTenantId = memberships[0].tenantId;
        }

        const request: ChatCompletionRequest = {
          role,
          model,
          messages,
          temperature,
          maxTokens,
          tenantId: verifiedTenantId,
          customerId: user.uid,
        };

        const result = await router.complete(request);
        return res.json({
          ok: true,
          data: result,
        });
      } catch (err: any) {
        if (err instanceof ProviderUnavailableError) {
          return res.status(err.statusCode).json({
            ok: false,
            code: err.code,
            error: err.message,
          });
        }
        if (err instanceof ProviderUpstreamError) {
          return res.status(err.statusCode).json({
            ok: false,
            code: err.code,
            retryable: err.retryable,
            error: err.message,
          });
        }
        return res.status(500).json({
          ok: false,
          error: err?.message || 'Internal AI router error',
        });
      }
    }
  );

  // 2. Discover Models (Authenticated + Rate-Limited)
  app.get(
    '/api/ai/token-factory/models',
    aiRateLimiter,
    requireAuthenticatedUser,
    (_req: AuthenticatedRequest, res: Response) => {
      try {
        const models = router.getRegisteredModels();
        return res.json({
          ok: true,
          count: models.length,
          models,
        });
      } catch (err: any) {
        return res.status(500).json({ ok: false, error: err?.message || 'Internal error' });
      }
    }
  );

  // 3. Usage & Token Budgets (Authenticated + Owner/Admin Restricted + Tenant-Scoped + Rate-Limited)
  app.get(
    '/api/ai/token-factory/usage',
    aiRateLimiter,
    requireAuthenticatedUser,
    (req: AuthenticatedRequest, res: Response) => {
      try {
        const user = req.authUser!;
        const memberships = req.authMemberships || [];
        const requestedTenantId =
          typeof req.query?.tenantId === 'string' && req.query.tenantId.trim()
            ? req.query.tenantId.trim()
            : typeof req.headers['x-tenant-id'] === 'string' && req.headers['x-tenant-id'].trim()
              ? req.headers['x-tenant-id'].trim()
              : undefined;

        if (user.admin === true) {
          const summary = router.getUsageSummary(requestedTenantId);
          return res.json({ ok: true, tenantId: requestedTenantId || null, summary });
        }

        const privilegedMemberships = memberships.filter((m) =>
          OWNER_OR_ADMIN_ROLES.has((m.role || '').toLowerCase())
        );

        if (privilegedMemberships.length === 0) {
          return res.status(403).json({
            ok: false,
            code: 'FORBIDDEN_ROLE',
            error: 'Forbidden: Owner or admin role required to view AI token usage.',
          });
        }

        const targetTenantId = requestedTenantId || privilegedMemberships[0].tenantId;
        const authorizedForTenant = privilegedMemberships.some(
          (m) => m.tenantId === targetTenantId
        );
        if (!authorizedForTenant) {
          return res.status(403).json({
            ok: false,
            code: 'FORBIDDEN_TENANT',
            error: 'Forbidden: Cross-tenant usage access denied.',
          });
        }

        const summary = router.getUsageSummary(targetTenantId);
        return res.json({
          ok: true,
          tenantId: targetTenantId,
          summary,
        });
      } catch (err: any) {
        return res.status(500).json({ ok: false, error: err?.message || 'Internal error' });
      }
    }
  );
}
