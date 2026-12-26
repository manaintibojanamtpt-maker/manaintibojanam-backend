/**
 * Shadowfax Hyperlocal Provider Adapter for BhojanOS.
 *
 * Platform-managed: credentials come exclusively from backend environment
 * variables (`SHADOWFAX_*`), never from per-tenant secrets.
 * Production mutations are gated by `SHADOWFAX_LIVE=1`.
 */

import type {
  DeliveryDispatchRequest,
  DeliveryDispatchResult,
  DeliveryProviderAdapter,
  DeliveryQuoteRequest,
} from './types.js';
import { isValidQuoteCoordinate } from './types.js';
import type { ProviderQuoteResult } from '../deliveryIntelligenceTypes.js';
import {
  ShadowfaxApiError,
  createShadowfaxClient,
  resolveShadowfaxRuntimeConfig,
  shadowfaxProductConfigured,
} from '../shadowfaxClient.js';

function unavailableQuote(
  nowIso: string,
  reasonCode: ProviderQuoteResult['reasonCode'],
  reasonMessage: string,
): ProviderQuoteResult {
  return {
    provider: 'shadowfax',
    available: false,
    isServiceable: false,
    feeInr: 0,
    estimatedMinutes: 0,
    currency: 'INR',
    isEstimated: false,
    expiresAt: null,
    quoteId: null,
    reasonCode,
    reasonMessage,
    rawTimestamp: nowIso,
  };
}

function normalizePhone10(raw: string | undefined): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

export const shadowfaxAdapter: DeliveryProviderAdapter = {
  provider: 'shadowfax',

  async validateCredentials() {
    const config = resolveShadowfaxRuntimeConfig();
    if (!shadowfaxProductConfigured('hyperlocal', config)) {
      return {
        ok: false,
        message:
          'Platform Shadowfax Hyperlocal credentials (SHADOWFAX_CLIENT_CODE and token or OAuth client) are not configured.',
      };
    }
    return {
      ok: true,
      message:
        config.environment === 'production' && !config.liveEnabled
          ? 'Platform Shadowfax Hyperlocal configured in production dry-gate mode (SHADOWFAX_LIVE!=1).'
          : `Platform Shadowfax Hyperlocal ready (${config.environment}).`,
      merchantAccountId: config.clientCode,
    };
  },

  async quote(_credentials, request: DeliveryQuoteRequest): Promise<ProviderQuoteResult> {
    const now = request.now ?? new Date();
    const nowIso = now.toISOString();

    if (!request.tenantId) {
      return unavailableQuote(nowIso, 'MISSING_TENANT', 'Tenant ID is required for Shadowfax quote.');
    }
    if (
      !isValidQuoteCoordinate(request.pickupLat, request.pickupLng) ||
      !isValidQuoteCoordinate(request.dropoffLat, request.dropoffLng)
    ) {
      return unavailableQuote(
        nowIso,
        'INVALID_COORDINATES',
        'Valid pickup and dropoff coordinates are required for Shadowfax serviceability.',
      );
    }

    const config = resolveShadowfaxRuntimeConfig();
    if (!shadowfaxProductConfigured('hyperlocal', config)) {
      return unavailableQuote(
        nowIso,
        'PROVIDER_NOT_CONFIGURED',
        'Shadowfax Hyperlocal platform credentials are not configured.',
      );
    }

    try {
      const client = createShadowfaxClient({ config });
      const res = await client.checkHyperlocalServiceability({
        pickup_latitude: request.pickupLat,
        pickup_longitude: request.pickupLng,
        drop_latitude: request.dropoffLat,
        drop_longitude: request.dropoffLng,
        paid: true,
        order_value: Math.max(1, Number(request.orderTotal ?? 100)),
        stage_of_check: 'pre_order',
        ...(request.orderId ? { COID: request.orderId } : {}),
      });

      const rawCost = Number(res.delivery_cost ?? res.estimated_cost ?? res.cost ?? 0);
      const feeInr = Number.isFinite(rawCost) && rawCost > 0 ? Math.round(rawCost) : 0;
      const rawEta = Number(res.eta ?? res.estimated_delivery_time ?? res.pickup_eta ?? 0);
      const estimatedMinutes = Number.isFinite(rawEta) && rawEta > 0 ? Math.round(rawEta) : 30;
      const expiresAt = new Date(now.getTime() + 5 * 60 * 1000).toISOString();

      return {
        provider: 'shadowfax',
        available: true,
        isServiceable: true,
        feeInr,
        estimatedMinutes,
        currency: 'INR',
        isEstimated: feeInr === 0,
        expiresAt,
        quoteId: `sfx_q_${request.tenantId}_${now.getTime()}`,
        rawTimestamp: nowIso,
      };
    } catch (error) {
      if (error instanceof ShadowfaxApiError) {
        return unavailableQuote(
          nowIso,
          error.code === 'SHADOWFAX_NOT_SERVICEABLE' ? 'OUT_OF_RANGE' : 'PROVIDER_UNAVAILABLE',
          error.message,
        );
      }
      return unavailableQuote(nowIso, 'PROVIDER_UNAVAILABLE', 'Shadowfax serviceability check failed.');
    }
  },

  async createDispatch(_credentials, request: DeliveryDispatchRequest): Promise<DeliveryDispatchResult> {
    const config = resolveShadowfaxRuntimeConfig();
    if (!shadowfaxProductConfigured('hyperlocal', config) || !config.clientCode) {
      return {
        provider: 'shadowfax',
        tripId: '',
        status: 'blocked',
        message: 'Shadowfax Hyperlocal platform credentials are not configured.',
      };
    }

    if (
      !isValidQuoteCoordinate(request.pickupLat, request.pickupLng) ||
      !isValidQuoteCoordinate(request.dropoffLat, request.dropoffLng)
    ) {
      return {
        provider: 'shadowfax',
        tripId: '',
        status: 'blocked',
        message: 'Valid kitchen pickup and customer dropoff coordinates are required for Shadowfax booking.',
      };
    }

    const client = createShadowfaxClient({ config });
    const clientOrderId = request.externalOrderId?.trim() || `bhojan_${request.orderId}`;

    try {
      await client.checkHyperlocalServiceability({
        pickup_latitude: request.pickupLat!,
        pickup_longitude: request.pickupLng!,
        drop_latitude: request.dropoffLat!,
        drop_longitude: request.dropoffLng!,
        paid: Boolean(request.orderPaid),
        order_value: Math.max(1, Number(request.orderTotal ?? 1)),
        COID: clientOrderId,
        stage_of_check: 'post_order',
      });

      const orderItems = (request.orderItems && request.orderItems.length > 0
        ? request.orderItems
        : [{ id: request.orderId, name: 'Food Order', price: Number(request.orderTotal ?? 1), quantity: 1 }]
      ).map((item) => ({
        id: item.id,
        name: item.name,
        price: item.price,
        quantity: item.quantity,
      }));

      const booked = await client.placeHyperlocalOrder({
        client_code: config.clientCode,
        order_details: {
          order_value: Math.max(1, Number(request.orderTotal ?? 1)),
          paid: Boolean(request.orderPaid),
          client_order_id: clientOrderId,
          ...(request.deliveryInstructions ? { delivery_instruction: request.deliveryInstructions } : {}),
        },
        pickup_details: {
          name: request.pickupName || 'Kitchen',
          contact_number: normalizePhone10(request.pickupPhone),
          address: request.pickupAddress,
          city: request.pickupCity || '',
          latitude: request.pickupLat,
          longitude: request.pickupLng,
        },
        drop_details: {
          name: request.customerName || 'Customer',
          contact_number: normalizePhone10(request.customerPhone),
          address: request.dropoffAddress,
          city: request.dropoffCity || '',
          latitude: request.dropoffLat,
          longitude: request.dropoffLng,
        },
        order_items: orderItems,
      });

      return {
        provider: 'shadowfax',
        tripId: booked.sfxOrderId,
        trackingUrl: booked.trackUrl,
        status: 'booked',
        message: 'Booked via BhojanOS-managed Shadowfax Hyperlocal.',
        raw: booked.raw,
      };
    } catch (error) {
      if (error instanceof ShadowfaxApiError) {
        return {
          provider: 'shadowfax',
          tripId: '',
          status: 'blocked',
          message: error.message,
          raw: { code: error.code, retryable: error.retryable },
        };
      }
      return {
        provider: 'shadowfax',
        tripId: '',
        status: 'blocked',
        message: 'Shadowfax Hyperlocal dispatch failed; use manual fallback.',
      };
    }
  },
};
