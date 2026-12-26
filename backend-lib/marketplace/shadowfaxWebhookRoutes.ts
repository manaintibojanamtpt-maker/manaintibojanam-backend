/**
 * Shadowfax Webhook Routes & Platform/Owner Dispatch Endpoints.
 *
 * Webhooks:
 *  - POST /api/public/shadowfax/hyperlocal/status-webhook
 *  - POST /api/public/shadowfax/hyperlocal/location-webhook
 *  - POST /api/public/shadowfax/dedicated-store/status-webhook
 *  - POST /api/public/shadowfax/dedicated-store/location-webhook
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
  type ShadowfaxHyperlocalMode,
  type ShadowfaxProduct,
} from '../delivery/shadowfaxClient.js';
import {
  dispatchShadowfaxHyperlocalIdempotent,
  processShadowfaxLocationWebhook,
  processShadowfaxStatusWebhook,
} from '../delivery/shadowfaxDispatchService.js';
import {
  SHADOWFAX_STORE_REGISTRY_COLLECTION,
  resolveShadowfaxHyperlocalModeForTenant,
  upsertShadowfaxStoreMapping,
  type ShadowfaxStoreRegistrationStatus,
} from '../delivery/shadowfaxStoreRegistry.js';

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

  const handleLocationWebhook = (product: ShadowfaxProduct) => async (req: Request, res: Response) => {
    try {
      const authHeader = req.headers.authorization as string | undefined;
      if (!verifyShadowfaxWebhookAuthorization(product, authHeader)) {
        return res.status(401).json({ success: false, error: 'Unauthorized Shadowfax location webhook' });
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const result = await processShadowfaxLocationWebhook(db, fieldValue, body, product);
      return res.json({ success: true, ...result });
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const message = error instanceof Error ? error.message : 'Failed to process Shadowfax location webhook';
      return res.status(status).json({ success: false, error: message });
    }
  };

  app.post('/api/public/shadowfax/hyperlocal/status-webhook', handleStatusWebhook('hyperlocal'));
  app.post('/api/public/shadowfax/dedicated-store/status-webhook', handleStatusWebhook('dedicated_store'));
  app.post('/api/public/shadowfax/forward/webhook', handleStatusWebhook('forward'));
  app.post('/api/public/shadowfax/reverse/webhook', handleStatusWebhook('reverse'));

  app.post('/api/public/shadowfax/hyperlocal/location-webhook', handleLocationWebhook('hyperlocal'));
  app.post('/api/public/shadowfax/dedicated-store/location-webhook', handleLocationWebhook('dedicated_store'));

  // Owner read-only Shadowfax mode & store registration status (zero secrets exposed).
  app.get('/api/owner/delivery/shadowfax/status/:tenantId', verifyFirebaseToken, async (req: any, res: Response) => {
    try {
      const tenantId = String(req.params.tenantId || '').trim();
      const outletId = String(req.query?.outletId || 'default').trim() || 'default';
      if (!tenantId) {
        return res.status(400).json({ success: false, error: 'tenantId is required' });
      }
      const resolvedTenantId = await assertOwnerTenantAccess(req.user.uid, tenantId, req.user.email);
      const config = resolveShadowfaxRuntimeConfig();
      const hybrid = await resolveShadowfaxHyperlocalModeForTenant(db, resolvedTenantId, outletId, config);
      return res.json({
        success: true,
        tenantId: resolvedTenantId,
        outletId,
        hyperlocalMode: hybrid.mode,
        storeCode: hybrid.storeCode,
        eligible: hybrid.eligible,
        reason: hybrid.reason,
        storeRegistrationStatus: hybrid.registry?.registrationStatus ?? 'UNREGISTERED',
        environment: config.environment,
        liveEnabled: config.liveEnabled,
        dedicatedStoreConfigured: shadowfaxProductConfigured('dedicated_store', config),
        marketplaceConfigured: shadowfaxProductConfigured('hyperlocal', config) && Boolean(config.clientCode),
      });
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const message = error instanceof Error ? error.message : 'Failed to load Shadowfax status';
      return res.status(status).json({ success: false, error: message });
    }
  });

  // Super Admin store-code & hybrid mode registry management (zero secrets exposed).
  app.put('/api/admin/shadowfax/stores/:tenantId', verifySuperAdmin, async (req: any, res: Response) => {
    try {
      const tenantId = String(req.params.tenantId || '').trim();
      const outletId = String(req.body?.outletId || 'default').trim() || 'default';
      const storeCode = String(req.body?.shadowfaxStoreCode ?? req.body?.storeCode ?? '').trim();
      const rawMode = String(req.body?.integrationMode ?? req.body?.hyperlocalMode ?? 'dedicated_store').trim().toLowerCase();
      const rawStatus = String(req.body?.registrationStatus || 'registered').trim().toLowerCase();
      const rawEnv = String(req.body?.environment || resolveShadowfaxRuntimeConfig().environment).trim().toLowerCase();
      if (!tenantId || !storeCode) {
        return res.status(400).json({ success: false, error: 'tenantId and storeCode are required' });
      }
      if (rawMode !== 'marketplace' && rawMode !== 'dedicated_store') {
        return res.status(400).json({ success: false, error: 'integrationMode must be marketplace or dedicated_store' });
      }
      if (!['unregistered', 'pending_verification', 'registered', 'disabled'].includes(rawStatus)) {
        return res.status(400).json({ success: false, error: 'Invalid registrationStatus' });
      }
      if (rawEnv !== 'staging' && rawEnv !== 'production') {
        return res.status(400).json({ success: false, error: 'environment must be staging or production' });
      }
      const record = await upsertShadowfaxStoreMapping(db, fieldValue, {
        tenantId,
        outletId,
        shadowfaxStoreCode: storeCode,
        environment: rawEnv,
        integrationMode: rawMode as ShadowfaxHyperlocalMode,
        registrationStatus: rawStatus as ShadowfaxStoreRegistrationStatus,
        enabled: req.body?.enabled !== false,
      });
      return res.json({ success: true, storeMapping: record });
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const message = error instanceof Error ? error.message : 'Failed to save Shadowfax store mapping';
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
      const [attemptsSnap, webhooksSnap, storesSnap] = await Promise.all([
        db.collection('delivery_dispatch_attempts').where('provider', '==', 'shadowfax').limit(200).get(),
        db.collection('webhook_events').where('provider', '==', 'shadowfax').limit(100).get(),
        db.collection(SHADOWFAX_STORE_REGISTRY_COLLECTION).limit(100).get(),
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

      const storeMappings = storesSnap.docs.map((doc) => doc.data());

      return res.json({
        success: true,
        environment: config.environment,
        liveEnabled: config.liveEnabled,
        defaultHyperlocalMode: config.hyperlocalMode,
        clientCodeConfigured: Boolean(config.clientCode),
        products: {
          hyperlocal: {
            configured: shadowfaxProductConfigured('hyperlocal', config),
            webhookAuthConfigured: Boolean(process.env.SHADOWFAX_HYPERLOCAL_WEBHOOK_AUTHORIZATION?.trim()),
          },
          dedicated_store: {
            configured: shadowfaxProductConfigured('dedicated_store', config),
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
        storeMappings,
        metrics: {
          totalAttempts: attemptsSnap.size,
          bookedCount,
          failedCount,
          reconciliationBacklog: pendingCount,
          webhookReceipts: webhooksSnap.size,
          registeredStores: storeMappings.length,
        },
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load Shadowfax overview';
      return res.status(500).json({ success: false, error: message });
    }
  });
}
