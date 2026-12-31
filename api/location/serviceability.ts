import type { Request, Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { loadTenantBySlug } from '../../backend-lib/marketplace/marketplaceTenantLoader.js';
import { enforceLocationRateLimit } from '../../backend-lib/location/locationSecurity.js';
import {
  checkLocationServiceabilityAuthoritative,
  toMarketplaceServiceabilityResult,
} from '../../backend-lib/location/serviceability.js';

export async function handleLocationServiceability(
  req: Request,
  res: Response,
  db?: Firestore,
): Promise<void> {
  if (!enforceLocationRateLimit(req, res, 'serviceability', 30, 60_000)) {
    return;
  }

  try {
    const body = (req.body ?? {}) as {
      lat: number;
      lng: number;
      restaurantId?: string;
      kitchenId?: string;
    };

    const tenantSlug = String(body.restaurantId ?? body.kitchenId ?? '').trim();
    if (!tenantSlug) {
      res.status(400).json({
        ok: false,
        error: { code: 'RESTAURANT_REQUIRED', message: 'restaurantId is required', retryable: false },
      });
      return;
    }

    if (!db) {
      res.status(503).json({
        ok: false,
        error: { code: 'TENANT_STORE_UNAVAILABLE', message: 'Tenant store unavailable', retryable: true },
      });
      return;
    }

    // Derive kitchen coordinates and delivery config EXCLUSIVELY from verified backend records.
    const loaded = await loadTenantBySlug(db, tenantSlug);
    if (!loaded) {
      res.status(404).json({
        ok: false,
        error: { code: 'RESTAURANT_NOT_FOUND', message: 'Restaurant not found', retryable: false },
      });
      return;
    }

    const kitchenId = loaded.tenant.slug;
    const kitchenLat = loaded.tenant.location?.lat;
    const kitchenLng = loaded.tenant.location?.lng;
    const deliveryConfig = (loaded.raw.deliveryConfig ?? {}) as {
      freeRadius?: number;
      paidRadius?: number;
      maxRadius?: number;
      baseFee?: number;
      perKmCharge?: number;
      prepTime?: number;
    };
    const prepTime = Number(deliveryConfig?.prepTime ?? 25);

    const serviceability = await checkLocationServiceabilityAuthoritative({
      lat: Number(body.lat),
      lng: Number(body.lng),
      kitchenId,
      kitchenLat,
      kitchenLng,
      deliveryConfig,
    });

    if (serviceability.reason === 'QUOTE_UNAVAILABLE') {
      res.status(503).json({
        ok: false,
        error: {
          code: 'QUOTE_UNAVAILABLE',
          message: 'Delivery quote temporarily unavailable. Please retry.',
          retryable: true,
        },
      });
      return;
    }

    res.json({
      ok: true,
      value: {
        ...toMarketplaceServiceabilityResult(serviceability, prepTime),
        serviceability,
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Serviceability check failed';
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
  }
}
