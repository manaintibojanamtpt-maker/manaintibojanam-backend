/**
 * Shadowfax Orchestration, Durable Dispatch Idempotency & Webhook Reconciliation.
 *
 * Covers:
 *  - Hyperlocal Marketplace (prepared food delivery)
 *  - Forward Logistics (packaged goods / parcel shipping)
 *  - Reverse Logistics (eligible product returns / pickups)
 *
 * Invariants:
 *  - Never dispatches a rider on payment capture alone; kitchen handover (or
 *    explicit owner/POS dispatch) is required.
 *  - Durable Firestore transaction lock (`delivery_dispatch_attempts`) prevents
 *    duplicate bookings on double-clicks, retries, POS syncs, or restarts.
 *  - Never overwrites payment settlement or kitchen prep states from webhooks.
 *  - Never logs customer/rider phone numbers or platform secrets.
 */

import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import {
  ShadowfaxApiError,
  createShadowfaxClient,
  resolveShadowfaxRuntimeConfig,
  shadowfaxProductConfigured,
  type ShadowfaxForwardOrderRequest,
  type ShadowfaxHyperlocalMode,
  type ShadowfaxProduct,
  type ShadowfaxReverseOrderRequest,
} from './shadowfaxClient.js';
import { resolveShadowfaxHyperlocalModeForTenant } from './shadowfaxStoreRegistry.js';
import type { OrderLifecyclePhase } from './deliveryRuntimeEngine.js';
import { transitionOrderDeliveryLifecycle } from './deliveryLifecycleService.js';

export type ShadowfaxCanonicalLifecycleState =
  | 'ORDER_CONFIRMED'
  | 'KITCHEN_PREPARING'
  | 'READY_FOR_PICKUP'
  | 'DELIVERY_REQUESTED'
  | 'PROVIDER_BOOKING_PENDING'
  | 'RIDER_ASSIGNED'
  | 'RIDER_ARRIVED_AT_PICKUP'
  | 'PICKED_UP'
  | 'IN_TRANSIT'
  | 'RIDER_NEAR_CUSTOMER'
  | 'DELIVERED'
  | 'BOOKING_FAILED'
  | 'CANCELLED'
  | 'RETURNED_TO_SELLER';

export type DispatchAttemptStatus =
  | 'DELIVERY_REQUESTED'
  | 'PROVIDER_BOOKING_PENDING'
  | 'BOOKED'
  | 'BOOKING_FAILED'
  | 'CANCELLED';

export interface DispatchAttemptRecord {
  readonly tenantId: string;
  readonly orderId: string;
  readonly provider: 'shadowfax';
  readonly providerProduct: ShadowfaxProduct;
  readonly hyperlocalMode?: ShadowfaxHyperlocalMode | null;
  readonly storeCode?: string | null;
  readonly serviceabilityCheckedAt?: string | null;
  readonly availableRiderCount?: number | null;
  readonly rainSurgeAmount?: number | null;
  readonly clientOrderId: string;
  readonly providerOrderId: string | null;
  readonly awbNumber: string | null;
  readonly sfxOrderId: string | null;
  readonly dispatchStatus: DispatchAttemptStatus;
  readonly attemptNumber: number;
  readonly trackingUrl: string | null;
  readonly deliveryCost: number | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ShadowfaxStatusMapping {
  readonly canonicalState: ShadowfaxCanonicalLifecycleState;
  readonly orderLifecyclePhase: OrderLifecyclePhase;
  readonly customerOrderStatus: string;
  readonly rawProviderStatus: string;
}

const DISPATCH_ATTEMPTS_COLLECTION = 'delivery_dispatch_attempts';
const DELIVERY_EVENTS_COLLECTION = 'delivery_events';
const WEBHOOK_EVENTS_COLLECTION = 'webhook_events';

const READY_FOR_DISPATCH_STATUSES = new Set([
  'ACCEPTED',
  'CONFIRMED',
  'PREPARING',
  'KITCHEN_PREPARING',
  'READY_FOR_PICKUP',
  'READY',
  'DISPATCHED',
  'OUT_FOR_DELIVERY',
]);

export function buildDispatchAttemptId(
  tenantId: string,
  orderId: string,
  product: ShadowfaxProduct,
): string {
  return `${tenantId}__${orderId}__shadowfax__${product}`;
}

export function buildStableClientOrderId(orderId: string, product: ShadowfaxProduct = 'hyperlocal'): string {
  const clean = orderId.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (product === 'hyperlocal' || product === 'dedicated_store') return `bhojan_${clean}`;
  if (product === 'forward') return `bhojan_fwd_${clean}`;
  return `bhojan_rev_${clean}`;
}

export function mapShadowfaxStatusToLifecycle(
  product: ShadowfaxProduct,
  rawStatus: string,
): ShadowfaxStatusMapping {
  const raw = String(rawStatus || '').trim();
  const upper = raw.toUpperCase().replace(/[\s-]+/g, '_');

  if (product === 'hyperlocal' || product === 'dedicated_store') {
    if (['CREATED', 'ACCEPTED', 'CONFIRMED', 'PENDING'].includes(upper)) {
      return {
        canonicalState: 'DELIVERY_REQUESTED',
        orderLifecyclePhase: 'READY_FOR_PICKUP',
        customerOrderStatus: 'READY_FOR_PICKUP',
        rawProviderStatus: raw || 'CREATED',
      };
    }
    if (['ALLOTTED', 'ALLOTED', 'RIDER_ASSIGNED', 'ASSIGNED', 'DRIVER_ASSIGNED'].includes(upper)) {
      return {
        canonicalState: 'RIDER_ASSIGNED',
        orderLifecyclePhase: 'DISPATCHED',
        customerOrderStatus: 'OUT_FOR_DELIVERY',
        rawProviderStatus: raw || 'RIDER_ASSIGNED',
      };
    }
    if (['ARRIVED', 'ARRIVED_AT_PICKUP', 'REACHED_PICKUP'].includes(upper)) {
      return {
        canonicalState: 'RIDER_ARRIVED_AT_PICKUP',
        orderLifecyclePhase: 'DISPATCHED',
        customerOrderStatus: 'OUT_FOR_DELIVERY',
        rawProviderStatus: raw || 'ARRIVED_AT_PICKUP',
      };
    }
    if (['COLLECTED', 'PICKED_UP', 'DISPATCHED'].includes(upper)) {
      return {
        canonicalState: 'PICKED_UP',
        orderLifecyclePhase: 'DISPATCHED',
        customerOrderStatus: 'OUT_FOR_DELIVERY',
        rawProviderStatus: raw || 'PICKED_UP',
      };
    }
    if (['ON_THE_WAY', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(upper)) {
      return {
        canonicalState: 'IN_TRANSIT',
        orderLifecyclePhase: 'DISPATCHED',
        customerOrderStatus: 'OUT_FOR_DELIVERY',
        rawProviderStatus: raw || 'IN_TRANSIT',
      };
    }
    if (['REACHED_DROP', 'NEAR_CUSTOMER', 'RIDER_NEAR_CUSTOMER', 'CUSTOMER_DOORSTEP', 'ARRIVED_CUSTOMER_DOORSTEP'].includes(upper)) {
      return {
        canonicalState: 'RIDER_NEAR_CUSTOMER',
        orderLifecyclePhase: 'DISPATCHED',
        customerOrderStatus: 'OUT_FOR_DELIVERY',
        rawProviderStatus: raw || 'RIDER_NEAR_CUSTOMER',
      };
    }
    if (upper === 'DELIVERED') {
      return {
        canonicalState: 'DELIVERED',
        orderLifecyclePhase: 'DELIVERED',
        customerOrderStatus: 'DELIVERED',
        rawProviderStatus: raw || 'DELIVERED',
      };
    }
    if (['RTO', 'RETURNED_TO_SELLER', 'RTS'].includes(upper)) {
      return {
        canonicalState: 'RETURNED_TO_SELLER',
        orderLifecyclePhase: 'CANCELLED',
        customerOrderStatus: 'CANCELLED',
        rawProviderStatus: raw || 'RETURNED_TO_SELLER',
      };
    }
    if (['CANCELLED', 'CANCELED', 'CANCELLED_BY_CUSTOMER'].includes(upper)) {
      return {
        canonicalState: 'CANCELLED',
        orderLifecyclePhase: 'CANCELLED',
        customerOrderStatus: 'CANCELLED',
        rawProviderStatus: raw || 'CANCELLED',
      };
    }
    if (['FAILED', 'BOOKING_FAILED', 'REJECTED', 'UNDELIVERED', 'UNASSIGNED'].includes(upper)) {
      return {
        canonicalState: 'BOOKING_FAILED',
        orderLifecyclePhase: 'READY_FOR_PICKUP',
        customerOrderStatus: 'READY_FOR_PICKUP',
        rawProviderStatus: raw || 'BOOKING_FAILED',
      };
    }
  }

  // Forward & Reverse use an open set of statuses: preserve unfamiliar statuses without crashing.
  if (upper.includes('DELIVERED')) {
    return {
      canonicalState: 'DELIVERED',
      orderLifecyclePhase: 'DELIVERED',
      customerOrderStatus: 'DELIVERED',
      rawProviderStatus: raw || 'DELIVERED',
    };
  }
  if (upper.includes('RTO') || upper.includes('RTS') || upper.includes('RETURNED')) {
    return {
      canonicalState: 'RETURNED_TO_SELLER',
      orderLifecyclePhase: 'CANCELLED',
      customerOrderStatus: 'CANCELLED',
      rawProviderStatus: raw || 'RETURNED_TO_SELLER',
    };
  }
  if (upper.includes('CANCEL')) {
    return {
      canonicalState: 'CANCELLED',
      orderLifecyclePhase: 'CANCELLED',
      customerOrderStatus: 'CANCELLED',
      rawProviderStatus: raw || 'CANCELLED',
    };
  }
  if (upper.includes('PICKED') || upper.includes('IN_TRANSIT') || upper.includes('OFD')) {
    return {
      canonicalState: 'IN_TRANSIT',
      orderLifecyclePhase: 'DISPATCHED',
      customerOrderStatus: 'OUT_FOR_DELIVERY',
      rawProviderStatus: raw,
    };
  }

  return {
    canonicalState: 'PROVIDER_BOOKING_PENDING',
    orderLifecyclePhase: 'DISPATCHED',
    customerOrderStatus: 'OUT_FOR_DELIVERY',
    rawProviderStatus: raw || 'UNKNOWN',
  };
}

async function recordDeliveryEvent(
  db: Firestore,
  fieldValue: typeof FieldValue,
  event: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly product: ShadowfaxProduct;
    readonly eventType: string;
    readonly canonicalState: string;
    readonly rawProviderStatus?: string;
    readonly providerOrderId?: string | null;
    readonly metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await db.collection(DELIVERY_EVENTS_COLLECTION).add({
    tenantId: event.tenantId,
    orderId: event.orderId,
    provider: 'shadowfax',
    product: event.product,
    eventType: event.eventType,
    canonicalState: event.canonicalState,
    rawProviderStatus: event.rawProviderStatus ?? null,
    providerOrderId: event.providerOrderId ?? null,
    metadata: event.metadata ?? {},
    createdAt: fieldValue.serverTimestamp(),
  });
}

function isOrderPrepaidAndUnpaid(orderData: Record<string, unknown>): boolean {
  const isCod = Boolean(orderData.isCOD) || String(orderData.paymentMethod || '').toLowerCase() === 'cod';
  if (isCod) return false;
  const paymentStatus = String(orderData.paymentStatus || '').toLowerCase();
  return paymentStatus !== 'success' && paymentStatus !== 'paid' && paymentStatus !== 'captured';
}

export async function dispatchShadowfaxHyperlocalIdempotent(
  db: Firestore,
  fieldValue: typeof FieldValue,
  params: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly outletId?: string;
    readonly clientOverride?: ReturnType<typeof createShadowfaxClient>;
  },
): Promise<{
  readonly deduplicated: boolean;
  readonly attempt: DispatchAttemptRecord;
}> {
  const orderRef = db.collection('orders').doc(params.orderId);
  const attemptId = buildDispatchAttemptId(params.tenantId, params.orderId, 'hyperlocal');
  const attemptRef = db.collection(DISPATCH_ATTEMPTS_COLLECTION).doc(attemptId);
  const clientOrderId = buildStableClientOrderId(params.orderId, 'hyperlocal');
  const nowIso = new Date().toISOString();
  const config = resolveShadowfaxRuntimeConfig();
  const resolvedHybrid = await resolveShadowfaxHyperlocalModeForTenant(
    db,
    params.tenantId,
    params.outletId ?? 'default',
    config,
  );

  let orderData: Record<string, unknown> = {};
  let existingAttempt: DispatchAttemptRecord | null = null;
  let activeProduct: 'hyperlocal' | 'dedicated_store' =
    resolvedHybrid.mode === 'dedicated_store' ? 'dedicated_store' : 'hyperlocal';
  let activeMode: ShadowfaxHyperlocalMode = resolvedHybrid.mode;
  let activeStoreCode: string | null = resolvedHybrid.storeCode;

  await db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw Object.assign(new Error('Order not found'), { statusCode: 404 });
    }
    orderData = (orderSnap.data() ?? {}) as Record<string, unknown>;
    if (String(orderData.tenantId || '') !== params.tenantId) {
      throw Object.assign(new Error('Cross-tenant order dispatch forbidden'), { statusCode: 403 });
    }
    if (isOrderPrepaidAndUnpaid(orderData)) {
      throw Object.assign(
        new Error('Prepaid order payment is not verified; rider dispatch blocked.'),
        { statusCode: 409, code: 'PAYMENT_NOT_VERIFIED' },
      );
    }
    const orderStatus = String(orderData.status || '').toUpperCase();
    if (!READY_FOR_DISPATCH_STATUSES.has(orderStatus)) {
      throw Object.assign(
        new Error(`Order status ${orderStatus || 'UNKNOWN'} is not ready for rider dispatch.`),
        { statusCode: 409, code: 'ORDER_NOT_READY_FOR_DISPATCH' },
      );
    }

    const attemptSnap = await tx.get(attemptRef);
    if (attemptSnap.exists) {
      existingAttempt = attemptSnap.data() as DispatchAttemptRecord;
      // Preserve the original locked mode/product on retries or pending reconciliation — never switch mid-order.
      if (existingAttempt.providerProduct === 'dedicated_store' || existingAttempt.providerProduct === 'hyperlocal') {
        activeProduct = existingAttempt.providerProduct;
        activeMode = existingAttempt.providerProduct === 'dedicated_store' ? 'dedicated_store' : 'marketplace';
      }
      if (existingAttempt.storeCode) {
        activeStoreCode = existingAttempt.storeCode;
      }
      if (
        existingAttempt.dispatchStatus === 'BOOKED' ||
        existingAttempt.dispatchStatus === 'PROVIDER_BOOKING_PENDING'
      ) {
        return;
      }
      const nextAttempt: DispatchAttemptRecord = {
        ...existingAttempt,
        providerProduct: activeProduct,
        hyperlocalMode: activeMode,
        storeCode: activeStoreCode,
        dispatchStatus: 'PROVIDER_BOOKING_PENDING',
        attemptNumber: existingAttempt.attemptNumber + 1,
        lastErrorCode: null,
        updatedAt: nowIso,
      };
      tx.set(attemptRef, nextAttempt, { merge: true });
      existingAttempt = null;
      return;
    }

    const initial: DispatchAttemptRecord = {
      tenantId: params.tenantId,
      orderId: params.orderId,
      provider: 'shadowfax',
      providerProduct: activeProduct,
      hyperlocalMode: activeMode,
      storeCode: activeStoreCode,
      serviceabilityCheckedAt: null,
      availableRiderCount: null,
      rainSurgeAmount: null,
      clientOrderId,
      providerOrderId: null,
      awbNumber: null,
      sfxOrderId: null,
      dispatchStatus: 'PROVIDER_BOOKING_PENDING',
      attemptNumber: 1,
      trackingUrl: null,
      deliveryCost: null,
      lastErrorCode: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    tx.set(attemptRef, initial);
  });

  if (existingAttempt) {
    const existing = existingAttempt as DispatchAttemptRecord;
    // If previous attempt timed out in PROVIDER_BOOKING_PENDING with an sfxOrderId, reconcile instead of rebooking.
    if (existing.dispatchStatus === 'PROVIDER_BOOKING_PENDING' && existing.sfxOrderId) {
      const client = params.clientOverride ?? createShadowfaxClient({ config });
      try {
        const statusRes =
          existing.providerProduct === 'dedicated_store'
            ? await client.getDedicatedStoreOrderStatus(existing.sfxOrderId)
            : await client.getHyperlocalOrderStatus(existing.sfxOrderId);
        const providerStatus = String(statusRes.status ?? '');
        const mapped = mapShadowfaxStatusToLifecycle(existing.providerProduct, providerStatus);
        const reconciled: DispatchAttemptRecord = {
          ...existing,
          dispatchStatus: 'BOOKED',
          updatedAt: new Date().toISOString(),
        };
        await attemptRef.set(reconciled, { merge: true });
        await orderRef.set({ shadowfaxStatus: mapped.canonicalState, updatedAt: fieldValue.serverTimestamp() }, { merge: true });
        return { deduplicated: true, attempt: reconciled };
      } catch {
        return { deduplicated: true, attempt: existing };
      }
    }
    return { deduplicated: true, attempt: existing };
  }

  const tenantSnap = await db.collection('tenants').doc(params.tenantId).get();
  const tenantData = (tenantSnap.data() ?? {}) as Record<string, unknown>;
  const tenantLoc = (tenantData.location ?? {}) as Record<string, unknown>;
  const deliveryAddr = (orderData.deliveryAddress ?? {}) as Record<string, unknown>;

  const pickupLat = Number(tenantLoc.lat ?? tenantData.lat);
  const pickupLng = Number(tenantLoc.lng ?? tenantData.lng);
  const dropLat = Number(deliveryAddr.lat ?? orderData.lat);
  const dropLng = Number(deliveryAddr.lng ?? orderData.lng);
  const client = params.clientOverride ?? createShadowfaxClient({ config });

  if (activeProduct === 'dedicated_store' && (!resolvedHybrid.eligible || !activeStoreCode)) {
    const failed: DispatchAttemptRecord = {
      tenantId: params.tenantId,
      orderId: params.orderId,
      provider: 'shadowfax',
      providerProduct: 'dedicated_store',
      hyperlocalMode: 'dedicated_store',
      storeCode: activeStoreCode,
      serviceabilityCheckedAt: null,
      availableRiderCount: null,
      rainSurgeAmount: null,
      clientOrderId,
      providerOrderId: null,
      awbNumber: null,
      sfxOrderId: null,
      dispatchStatus: 'BOOKING_FAILED',
      attemptNumber: 1,
      trackingUrl: null,
      deliveryCost: null,
      lastErrorCode: 'SHADOWFAX_STORE_NOT_REGISTERED',
      createdAt: nowIso,
      updatedAt: new Date().toISOString(),
    };
    await attemptRef.set(failed, { merge: true });
    throw Object.assign(
      new Error(`Shadowfax Dedicated Store mapping is not active (${resolvedHybrid.reason}).`),
      { statusCode: 409, code: 'SHADOWFAX_STORE_NOT_REGISTERED' },
    );
  }

  const credentialsConfigured =
    activeProduct === 'dedicated_store'
      ? shadowfaxProductConfigured('dedicated_store', config)
      : shadowfaxProductConfigured('hyperlocal', config) && Boolean(config.clientCode);

  if (!credentialsConfigured) {
    const failed: DispatchAttemptRecord = {
      tenantId: params.tenantId,
      orderId: params.orderId,
      provider: 'shadowfax',
      providerProduct: activeProduct,
      hyperlocalMode: activeMode,
      storeCode: activeStoreCode,
      serviceabilityCheckedAt: null,
      availableRiderCount: null,
      rainSurgeAmount: null,
      clientOrderId,
      providerOrderId: null,
      awbNumber: null,
      sfxOrderId: null,
      dispatchStatus: 'BOOKING_FAILED',
      attemptNumber: 1,
      trackingUrl: null,
      deliveryCost: null,
      lastErrorCode: 'SHADOWFAX_NOT_CONFIGURED',
      createdAt: nowIso,
      updatedAt: new Date().toISOString(),
    };
    await attemptRef.set(failed, { merge: true });
    throw Object.assign(
      new Error(
        activeProduct === 'dedicated_store'
          ? 'Shadowfax Dedicated Store token is not configured.'
          : 'Shadowfax Hyperlocal platform credentials are not configured.',
      ),
      {
        statusCode: 503,
        code: 'SHADOWFAX_NOT_CONFIGURED',
      },
    );
  }

  try {
    const orderTotal = Math.max(1, Number(orderData.totalAmount ?? orderData.total ?? 1));
    const isCod = Boolean(orderData.isCOD) || String(orderData.paymentMethod || '').toLowerCase() === 'cod';
    const rawItems = Array.isArray(orderData.items) ? orderData.items : [];
    const orderItems = (rawItems.length > 0
      ? rawItems
      : [{ id: params.orderId, name: 'Meal Order', price: orderTotal, quantity: 1 }]
    ).map((item: any) => ({
      id: String(item.menuItemId || item.id || params.orderId),
      name: String(item.name || 'Item'),
      price: Number(item.unitPrice ?? item.price ?? 0),
      quantity: Math.max(1, Number(item.quantity ?? item.qty ?? 1)),
    }));

    const pickupPhone = String((tenantData.contact as any)?.phone || tenantData.phone || '').replace(/\D/g, '').slice(-10);
    const customerPhone = String(orderData.phone || orderData.customerPhone || '').replace(/\D/g, '').slice(-10);

    let booked: {
      readonly sfxOrderId: string;
      readonly trackUrl?: string;
      readonly deliveryCost?: number;
      readonly providerStatus?: string;
    };
    let serviceabilityCheckedAt: string | null = null;
    let availableRiderCount: number | null = null;
    let rainSurgeAmount: number | null = null;

    if (activeProduct === 'dedicated_store') {
      const serviceability = await client.checkDedicatedStoreServiceability({
        store_code: activeStoreCode!,
        drop_latitude: dropLat,
        drop_longitude: dropLng,
        paid: !isCod,
        order_value: orderTotal,
      });
      serviceabilityCheckedAt = new Date().toISOString();
      availableRiderCount = serviceability.availableRiderCount;
      rainSurgeAmount = serviceability.rainSurgeAmount ?? null;

      booked = await client.placeDedicatedStoreOrder({
        store_code: activeStoreCode!,
        pickup_contact_number: pickupPhone,
        order_details: {
          order_value: orderTotal,
          paid: !isCod,
          client_order_id: clientOrderId,
          ...(orderData.instructions ? { delivery_instruction: String(orderData.instructions) } : {}),
          ...(isCod ? { cod_amount: orderTotal } : {}),
        },
        customer_details: {
          name: String(orderData.customerName || 'Customer'),
          contact_number: customerPhone,
          address: String(orderData.address || deliveryAddr.addressLine1 || ''),
          city: String(deliveryAddr.city || ''),
          latitude: dropLat,
          longitude: dropLng,
        },
        product_details: orderItems.map((item) => ({
          name: item.name,
          price: item.price,
          quantity: item.quantity,
          sku_id: item.id,
        })),
      });
      if (!booked.deliveryCost && serviceability.deliveryCost !== undefined) {
        booked = { ...booked, deliveryCost: serviceability.deliveryCost };
      }
    } else {
      await client.checkHyperlocalServiceability({
        pickup_latitude: pickupLat,
        pickup_longitude: pickupLng,
        drop_latitude: dropLat,
        drop_longitude: dropLng,
        paid: !isCod,
        order_value: orderTotal,
        COID: clientOrderId,
        stage_of_check: 'post_order',
      });
      serviceabilityCheckedAt = new Date().toISOString();

      booked = await client.placeHyperlocalOrder({
        client_code: config.clientCode!,
        order_details: {
          order_value: orderTotal,
          paid: !isCod,
          client_order_id: clientOrderId,
          ...(orderData.instructions ? { delivery_instruction: String(orderData.instructions) } : {}),
        },
        pickup_details: {
          name: String(tenantData.name || 'Kitchen'),
          contact_number: pickupPhone,
          address: String(tenantLoc.address || tenantData.address || ''),
          city: String(tenantLoc.city || ''),
          latitude: pickupLat,
          longitude: pickupLng,
        },
        drop_details: {
          name: String(orderData.customerName || 'Customer'),
          contact_number: customerPhone,
          address: String(orderData.address || deliveryAddr.addressLine1 || ''),
          city: String(deliveryAddr.city || ''),
          latitude: dropLat,
          longitude: dropLng,
        },
        order_items: orderItems,
      });
    }

    const updatedAt = new Date().toISOString();
    const attempt: DispatchAttemptRecord = {
      tenantId: params.tenantId,
      orderId: params.orderId,
      provider: 'shadowfax',
      providerProduct: activeProduct,
      hyperlocalMode: activeMode,
      storeCode: activeStoreCode,
      serviceabilityCheckedAt,
      availableRiderCount,
      rainSurgeAmount,
      clientOrderId,
      providerOrderId: booked.sfxOrderId,
      awbNumber: booked.sfxOrderId,
      sfxOrderId: booked.sfxOrderId,
      dispatchStatus: 'BOOKED',
      attemptNumber: 1,
      trackingUrl: booked.trackUrl ?? null,
      deliveryCost: booked.deliveryCost ?? null,
      lastErrorCode: null,
      createdAt: nowIso,
      updatedAt,
    };
    await attemptRef.set(attempt, { merge: true });

    await orderRef.set(
      {
        deliveryPartner: 'Shadowfax',
        courierProvider: 'shadowfax',
        courierTripId: booked.sfxOrderId,
        shadowfaxOrderId: booked.sfxOrderId,
        shadowfaxClientOrderId: clientOrderId,
        shadowfaxProduct: activeProduct,
        shadowfaxHyperlocalMode: activeMode,
        ...(activeStoreCode ? { shadowfaxStoreCode: activeStoreCode } : {}),
        shadowfaxStatus: 'DELIVERY_REQUESTED',
        trackingUrl: booked.trackUrl ?? orderData.trackingUrl ?? null,
        providerDeliveryCostInr: booked.deliveryCost ?? null,
        deliveryAssignedAt: fieldValue.serverTimestamp(),
        updatedAt: fieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    await recordDeliveryEvent(db, fieldValue, {
      tenantId: params.tenantId,
      orderId: params.orderId,
      product: activeProduct,
      eventType: 'SHADOWFAX_BOOKED',
      canonicalState: 'DELIVERY_REQUESTED',
      rawProviderStatus: booked.providerStatus ?? 'CREATED',
      providerOrderId: booked.sfxOrderId,
      metadata: {
        clientOrderId,
        hyperlocalMode: activeMode,
        storeCode: activeStoreCode,
        availableRiderCount,
        deliveryCostInr: booked.deliveryCost ?? null,
      },
    });

    return { deduplicated: false, attempt };
  } catch (error) {
    const errCode = error instanceof ShadowfaxApiError ? error.code : 'SHADOWFAX_DISPATCH_FAILED';
    const isTimeoutOrAmbiguous =
      error instanceof ShadowfaxApiError && (error.code === 'SHADOWFAX_NETWORK_ERROR' || error.statusCode >= 500);

    await attemptRef.set(
      {
        dispatchStatus: isTimeoutOrAmbiguous ? 'PROVIDER_BOOKING_PENDING' : 'BOOKING_FAILED',
        lastErrorCode: errCode,
        updatedAt: new Date().toISOString(),
      },
      { merge: true },
    );
    await recordDeliveryEvent(db, fieldValue, {
      tenantId: params.tenantId,
      orderId: params.orderId,
      product: activeProduct,
      eventType: 'SHADOWFAX_BOOKING_ERROR',
      canonicalState: isTimeoutOrAmbiguous ? 'PROVIDER_BOOKING_PENDING' : 'BOOKING_FAILED',
      metadata: { errorCode: errCode, hyperlocalMode: activeMode, storeCode: activeStoreCode },
    });
    throw error;
  }
}

export async function dispatchShadowfaxForwardShipment(
  db: Firestore,
  fieldValue: typeof FieldValue,
  params: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly itemCategory: 'packaged_goods' | 'prepared_food';
    readonly pickupPincode: string;
    readonly customerPincode: string;
    readonly request: ShadowfaxForwardOrderRequest;
    readonly clientOverride?: ReturnType<typeof createShadowfaxClient>;
  },
): Promise<{ awbNumber: string; clientOrderId: string }> {
  if (params.itemCategory === 'prepared_food') {
    throw Object.assign(
      new Error('Forward Logistics cannot be used for ordinary prepared food delivery.'),
      { statusCode: 400, code: 'SHADOWFAX_INVALID_PRODUCT_FOR_FOOD' },
    );
  }
  const client = params.clientOverride ?? createShadowfaxClient();
  const svc = await client.checkForwardServiceability({
    pickupPincode: params.pickupPincode,
    customerPincode: params.customerPincode,
  });
  if (!svc.serviceable) {
    throw Object.assign(new Error('Shadowfax Forward Logistics is not serviceable for this route.'), {
      statusCode: 422,
      code: 'SHADOWFAX_NOT_SERVICEABLE',
    });
  }
  const booked = await client.placeForwardOrder(params.request);
  const nowIso = new Date().toISOString();
  await db.collection(DISPATCH_ATTEMPTS_COLLECTION).doc(buildDispatchAttemptId(params.tenantId, params.orderId, 'forward')).set({
    tenantId: params.tenantId,
    orderId: params.orderId,
    provider: 'shadowfax',
    providerProduct: 'forward',
    clientOrderId: params.request.order_details.client_order_id,
    providerOrderId: booked.awbNumber,
    awbNumber: booked.awbNumber,
    sfxOrderId: null,
    dispatchStatus: 'BOOKED',
    attemptNumber: 1,
    trackingUrl: null,
    deliveryCost: null,
    lastErrorCode: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  await db.collection('orders').doc(params.orderId).set(
    {
      deliveryPartner: 'Shadowfax Forward',
      courierProvider: 'shadowfax',
      shadowfaxProduct: 'forward',
      shadowfaxAwbNumber: booked.awbNumber,
      shadowfaxClientOrderId: params.request.order_details.client_order_id,
      updatedAt: fieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  return { awbNumber: booked.awbNumber, clientOrderId: params.request.order_details.client_order_id };
}

export async function dispatchShadowfaxReversePickup(
  db: Firestore,
  fieldValue: typeof FieldValue,
  params: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly itemCategory: 'packaged_goods' | 'prepared_food';
    readonly customerPincode: string;
    readonly returnPincode: string;
    readonly returnType: 'seller' | 'origin';
    readonly request: ShadowfaxReverseOrderRequest;
    readonly clientOverride?: ReturnType<typeof createShadowfaxClient>;
  },
): Promise<{ awbNumber: string; clientOrderId: string }> {
  if (params.itemCategory === 'prepared_food') {
    throw Object.assign(
      new Error('Reverse Logistics pickup cannot be used for prepared food refunds or cancellations.'),
      { statusCode: 400, code: 'SHADOWFAX_REVERSE_FOOD_BLOCKED' },
    );
  }
  const client = params.clientOverride ?? createShadowfaxClient();
  const svc = await client.checkReverseServiceability({
    customerPincode: params.customerPincode,
    returnPincode: params.returnPincode,
    returnType: params.returnType,
  });
  if (!svc.serviceable) {
    throw Object.assign(new Error('Shadowfax Reverse Logistics is not serviceable for this return route.'), {
      statusCode: 422,
      code: 'SHADOWFAX_NOT_SERVICEABLE',
    });
  }
  const booked = await client.placeReversePickupOrder(params.request);
  const nowIso = new Date().toISOString();
  await db.collection(DISPATCH_ATTEMPTS_COLLECTION).doc(buildDispatchAttemptId(params.tenantId, params.orderId, 'reverse')).set({
    tenantId: params.tenantId,
    orderId: params.orderId,
    provider: 'shadowfax',
    providerProduct: 'reverse',
    clientOrderId: params.request.order_details.client_order_id,
    providerOrderId: booked.awbNumber,
    awbNumber: booked.awbNumber,
    sfxOrderId: null,
    dispatchStatus: 'BOOKED',
    attemptNumber: 1,
    trackingUrl: null,
    deliveryCost: null,
    lastErrorCode: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  await db.collection('orders').doc(params.orderId).set(
    {
      shadowfaxReverseAwbNumber: booked.awbNumber,
      shadowfaxReverseClientOrderId: params.request.order_details.client_order_id,
      updatedAt: fieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  return { awbNumber: booked.awbNumber, clientOrderId: params.request.order_details.client_order_id };
}

async function resolveTrustedOrderByShadowfaxRef(
  db: Firestore,
  refs: { readonly sfxOrderId?: string; readonly awbNumber?: string; readonly clientOrderId?: string },
) {
  if (refs.sfxOrderId) {
    const snap = await db.collection('orders').where('shadowfaxOrderId', '==', refs.sfxOrderId).limit(1).get();
    if (!snap.empty) return snap.docs[0];
  }
  if (refs.awbNumber) {
    const fwdSnap = await db.collection('orders').where('shadowfaxAwbNumber', '==', refs.awbNumber).limit(1).get();
    if (!fwdSnap.empty) return fwdSnap.docs[0];
    const revSnap = await db.collection('orders').where('shadowfaxReverseAwbNumber', '==', refs.awbNumber).limit(1).get();
    if (!revSnap.empty) return revSnap.docs[0];
  }
  if (refs.clientOrderId) {
    const snap = await db.collection('orders').where('shadowfaxClientOrderId', '==', refs.clientOrderId).limit(1).get();
    if (!snap.empty) return snap.docs[0];
  }
  return null;
}

export async function processShadowfaxStatusWebhook(
  db: Firestore,
  fieldValue: typeof FieldValue,
  product: ShadowfaxProduct,
  payload: Record<string, unknown>,
): Promise<{ processed: boolean; duplicate?: boolean; orderId?: string; canonicalState?: string }> {
  const sfxOrderId = String(payload.sfx_order_id ?? payload.order_id ?? '').trim() || undefined;
  const awbNumber = String(payload.awb_number ?? payload.awb ?? '').trim() || undefined;
  const clientOrderId = String(payload.client_order_id ?? payload.coid ?? '').trim() || undefined;
  const rawStatus = String(payload.status ?? payload.order_status ?? payload.current_status ?? '').trim();
  const callbackTs = String(payload.event_timestamp ?? payload.timestamp ?? payload.updated_at ?? '').trim();

  if (!rawStatus || (!sfxOrderId && !awbNumber && !clientOrderId)) {
    throw Object.assign(new Error('Invalid Shadowfax status webhook payload'), { statusCode: 400 });
  }

  const refKey = sfxOrderId || awbNumber || clientOrderId!;
  const dedupId = `sfx_status_${product}_${refKey}_${rawStatus.toUpperCase()}_${callbackTs || 'none'}`.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const dedupRef = db.collection(WEBHOOK_EVENTS_COLLECTION).doc(dedupId);

  const orderDoc = await resolveTrustedOrderByShadowfaxRef(db, { sfxOrderId, awbNumber, clientOrderId });
  if (!orderDoc) {
    throw Object.assign(new Error('Order reference not found for Shadowfax callback'), { statusCode: 404 });
  }

  const orderData = (orderDoc.data() ?? {}) as Record<string, unknown>;
  const tenantId = String(orderData.tenantId || '');
  const mapped = mapShadowfaxStatusToLifecycle(product, rawStatus);

  const isDuplicate = await db.runTransaction(async (tx) => {
    const existing = await tx.get(dedupRef);
    if (existing.exists) return true;
    tx.create(dedupRef, {
      provider: 'shadowfax',
      product,
      orderId: orderDoc.id,
      tenantId,
      rawStatus,
      canonicalState: mapped.canonicalState,
      createdAt: fieldValue.serverTimestamp(),
    });
    return false;
  });

  if (isDuplicate) {
    return { processed: true, duplicate: true, orderId: orderDoc.id, canonicalState: mapped.canonicalState };
  }

  const rider = (payload.rider_details ?? payload.rider ?? {}) as Record<string, unknown>;
  const riderName = typeof rider.name === 'string' ? rider.name.trim() : typeof payload.rider_name === 'string' ? payload.rider_name.trim() : undefined;
  const riderPhone = typeof rider.contact_number === 'string' ? rider.contact_number.trim() : typeof payload.rider_phone === 'string' ? payload.rider_phone.trim() : undefined;
  const trackUrl = typeof payload.track_url === 'string' && payload.track_url.trim() ? payload.track_url.trim() : undefined;

  await orderDoc.ref.set(
    {
      shadowfaxStatus: mapped.canonicalState,
      shadowfaxRawStatus: mapped.rawProviderStatus,
      ...(riderName ? { riderName } : {}),
      ...(riderPhone ? { riderPhone } : {}),
      ...(trackUrl ? { trackingUrl: trackUrl, trackingLink: trackUrl } : {}),
      updatedAt: fieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  // Transition deliveryRuntime & customer-visible order status through authoritative lifecycle service.
  await transitionOrderDeliveryLifecycle({
    db,
    tenantId,
    orderId: orderDoc.id,
    targetPhase: mapped.orderLifecyclePhase,
    providerInfo: {
      courierProvider: 'shadowfax',
      courierTripId: sfxOrderId || awbNumber || null,
      trackingUrl: trackUrl ?? (orderData.trackingUrl as string | null) ?? null,
      riderName: riderName ?? (orderData.riderName as string | null) ?? null,
    },
  }).catch(() => undefined);

  await recordDeliveryEvent(db, fieldValue, {
    tenantId,
    orderId: orderDoc.id,
    product,
    eventType: 'SHADOWFAX_STATUS_WEBHOOK',
    canonicalState: mapped.canonicalState,
    rawProviderStatus: mapped.rawProviderStatus,
    providerOrderId: sfxOrderId || awbNumber || null,
  });

  return { processed: true, duplicate: false, orderId: orderDoc.id, canonicalState: mapped.canonicalState };
}

export async function processShadowfaxLocationWebhook(
  db: Firestore,
  fieldValue: typeof FieldValue,
  payload: Record<string, unknown>,
  product: ShadowfaxProduct = 'hyperlocal',
): Promise<{ processed: boolean; duplicate?: boolean; orderId?: string }> {
  const sfxOrderId = String(payload.sfx_order_id ?? payload.order_id ?? '').trim() || undefined;
  const clientOrderId = String(payload.client_order_id ?? '').trim() || undefined;
  const lat = Number(payload.latitude ?? payload.lat);
  const lng = Number(payload.longitude ?? payload.lng ?? payload.lon);
  const callbackTs = String(payload.event_timestamp ?? payload.timestamp ?? new Date().toISOString()).trim();

  if ((!sfxOrderId && !clientOrderId) || !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw Object.assign(new Error('Invalid Shadowfax location webhook payload'), { statusCode: 400 });
  }

  const refKey = sfxOrderId || clientOrderId!;
  const dedupId = `sfx_loc_${refKey}_${lat.toFixed(5)}_${lng.toFixed(5)}_${callbackTs}`.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const dedupRef = db.collection(WEBHOOK_EVENTS_COLLECTION).doc(dedupId);

  const orderDoc = await resolveTrustedOrderByShadowfaxRef(db, { sfxOrderId, clientOrderId });
  if (!orderDoc) {
    throw Object.assign(new Error('Order reference not found for Shadowfax location callback'), { statusCode: 404 });
  }

  const orderData = (orderDoc.data() ?? {}) as Record<string, unknown>;
  const tenantId = String(orderData.tenantId || '');

  const isDuplicate = await db.runTransaction(async (tx) => {
    const existing = await tx.get(dedupRef);
    if (existing.exists) return true;
    tx.create(dedupRef, {
      provider: 'shadowfax',
      product,
      kind: 'rider_location',
      orderId: orderDoc.id,
      tenantId,
      createdAt: fieldValue.serverTimestamp(),
    });
    return false;
  });

  if (isDuplicate) {
    return { processed: true, duplicate: true, orderId: orderDoc.id };
  }

  await orderDoc.ref.set(
    {
      riderLocation: { lat, lng, updatedAt: callbackTs },
      lastLocationUpdatedAt: callbackTs,
      updatedAt: fieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  return { processed: true, duplicate: false, orderId: orderDoc.id };
}
