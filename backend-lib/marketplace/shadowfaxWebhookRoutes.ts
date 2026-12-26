/**
 * Shadowfax Webhook Routes & Platform/Owner Dispatch Endpoints.
 *
 * Webhooks:
 *  - POST /api/public/shadowfax/hyperlocal/status-webhook
 *  - POST /api/public/shadowfax/hyperlocal/location-webhook
 *  - POST /api/public/shadowfax/forward/webhook
 *  - POST /api/public/shadowfax/reverse/webhook
 *
 * Security:
 *  - Constant-time Authorization verification via `verifyShadowfaxWebhookAuthorization`.
 *  - Orders are resolved strictly by stored provider references (`shadowfaxOrderId` / `awbNumber`).
 *  - Never logs phone numbers or secrets.
 */

import type { Express, Request, Response } from 'express';
import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import {
  resolveShadowfaxRuntimeConfig,
  shadowfaxProductConfigured,
  verifyShadowfaxWebhookAuthorization,
  type ShadowfaxProduct,
} from '../delivery/shadowfaxClient.js';
import {
  dispatchShadowfaxHyperlocalIdempotent,
  processShadowfaxLocationWebhook,
  processShadowfaxStatusWebhook,
} from '../delivery/shadowfaxDispatchService.js';

type OwnerAccessFn = (
  userId: string,
  tenantId: string,
  email?: string,
) => Promise<string>;

export function registerShadowfaxRoutes(
  app: Express,
  db: Firestore,
  verifyFirebaseToken: (req: Request, res: Response, next: () => void) => void,
  assertOwnerTenantAccess: OwnerAccessFn,
  verifySuperAdmin: (req: Request, res: Response, next: () => void) => void,
  fieldValue: typeof FieldValue,
): void {
  const handleStatusWebhook = (product: ShadowfaxProduct) => async (req: Request, res: Response) => {
    try {
      const authHeader = req.headers.authorization as string | undefined;
      if (!verifyShadowfaxWebhookAuthorization(product, authHeader)) {
        return res.status(401).json({ success: false, error: 'Unauthorized Shadowfax webhook' });
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const result = await processShadowfaxStatusWebhook(db, fieldValue, product, body);
      return res.json({ success: true, ...result });
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const message = error instanceof Error ? error.message : 'Failed to process Shadowfax webhook';
      return res.status(status).json({ success: false, error: message });
    }
  };

  app.post('/api/public/shadowfax/hyperlocal/status-webhook', handleStatusWebhook('hyperlocal'));
  app.post('/api/public/shadowfax/forward/webhook', handleStatusWebhook('forward'));
  app.post('/api/public/shadowfax/reverse/webhook', handleStatusWebhook('reverse'));

  app.post('/api/public/shadowfax/hyperlocal/location-webhook', async (req: Request, res: Response) => {
    try {
      const authHeader = req.headers.authorization as string | undefined;
      if (!verifyShadowfaxWebhookAuthorization('hyperlocal', authHeader)) {
        return res.status(401).json({ success: false, error: 'Unauthorized Shadowfax location webhook' });
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const result = await processShadowfaxLocationWebhook(db, fieldValue, body);
      return res.json({ success: true, ...result });
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const message = error instanceof Error ? error.message : 'Failed to process Shadowfax location webhook';
      return res.status(status).json({ success: false, error: message });
    }
  });

  // Owner-initiated idempotent Shadowfax Hyperlocal dispatch after kitchen handover readiness.
  app.post('/api/owner/delivery/shadowfax/dispatch', verifyFirebaseToken, async (req: any, res: Response) => {
    try {
      const tenantId = String(req.body?.tenantId || '').trim();
      const orderId = String(req.body?.orderId || '').trim();
      if (!tenantId || !orderId) {
        return res.status(400).json({ success: false, error: 'tenantId and orderId are required' });
      }
      const resolvedTenantId = await assertOwnerTenantAccess(req.user.uid, tenantId, req.user.email);
      const result = await dispatchShadowfaxHyperlocalIdempotent(db, fieldValue, {
        tenantId: resolvedTenantId,
        orderId,
      });
      return res.json({ success: true, ...result });
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const code = (error as { code?: string }).code;
      const message = error instanceof Error ? error.message : 'Shadowfax dispatch failed';
      return res.status(status).json({ success: false, error: message, ...(code ? { code } : {}) });
    }
  });

  // Super Admin Command Center platform-level Shadowfax readiness (zero secrets exposed).
  app.get('/api/admin/shadowfax/overview', verifySuperAdmin, async (_req: Request, res: Response) => {
    try {
      const config = resolveShadowfaxRuntimeConfig();
      const [attemptsSnap, webhooksSnap] = await Promise.all([
        db.collection('delivery_dispatch_attempts').where('provider', '==', 'shadowfax').limit(200).get(),
        db.collection('webhook_events').where('provider', '==', 'shadowfax').limit(100).get(),
      ]);

      let bookedCount = 0;
      let failedCount = 0;
      let pendingCount = 0;
      for (const doc of attemptsSnap.docs) {
        const s = String(doc.data()?.dispatchStatus || '');
        if (s === 'BOOKED') bookedCount += 1;
        else if (s === 'BOOKING_FAILED') failedCount += 1;
        else if (s === 'PROVIDER_BOOKING_PENDING') pendingCount += 1;
      }

      return res.json({
        success: true,
        environment: config.environment,
        liveEnabled: config.liveEnabled,
        clientCodeConfigured: Boolean(config.clientCode),
        products: {
          hyperlocal: {
            configured: shadowfaxProductConfigured('hyperlocal', config),
            webhookAuthConfigured: Boolean(process.env.SHADOWFAX_HYPERLOCAL_WEBHOOK_AUTHORIZATION?.trim()),
          },
          forward: {
            configured: shadowfaxProductConfigured('forward', config),
            webhookAuthConfigured: Boolean(process.env.SHADOWFAX_FORWARD_WEBHOOK_AUTHORIZATION?.trim()),
          },
          reverse: {
            configured: shadowfaxProductConfigured('reverse', config),
            webhookAuthConfigured: Boolean(process.env.SHADOWFAX_REVERSE_WEBHOOK_AUTHORIZATION?.trim()),
          },
        },
        metrics: {
          totalAttempts: attemptsSnap.size,
          bookedCount,
          failedCount,
          reconciliationBacklog: pendingCount,
          webhookReceipts: webhooksSnap.size,
        },
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load Shadowfax overview';
      return res.status(500).json({ success: false, error: message });
    }
  });
}
