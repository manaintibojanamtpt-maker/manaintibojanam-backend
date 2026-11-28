import type { Firestore, FieldValue as FieldValueType } from 'firebase-admin/firestore';
import { assertFulfillmentTransition } from '../paymentGate.js';
import {
  evaluateOrderTransition,
  normalizeOrderStatus,
  orderStatusEventType,
  resolveOrderStatus,
  type CanonicalOrderStatus,
} from './canonicalOrderLifecycle.js';

export interface CanonicalTransitionInput {
  orderId: string;
  requestedStatus: string;
  actorId?: string;
  actorRole?: string;
  source?: string;
  deliveryData?: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface CanonicalTransitionResult {
  orderId: string;
  fromStatus: CanonicalOrderStatus;
  toStatus: CanonicalOrderStatus;
  version: number;
  noop: boolean;
  mergedOrder: Record<string, unknown>;
}

const TIMESTAMP_FIELD_BY_STATUS: Readonly<Partial<Record<CanonicalOrderStatus, string>>> = {
  ACCEPTED: 'acceptedAt',
  PREPARING: 'preparingAt',
  READY: 'readyAt',
  OUT_FOR_DELIVERY: 'outForDeliveryAt',
  COMPLETED: 'completedAt',
  REJECTED: 'rejectedAt',
  CANCELLED: 'cancelledAt',
  EXPIRED: 'expiredAt',
};

/**
 * Resolves the authoritative canonical lifecycle status from an order document,
 * reconciling historical `status` and `orderStatus` fields without ever
 * regressing a terminal state.
 */
export function resolveCurrentCanonicalStatus(orderData: Record<string, unknown>): CanonicalOrderStatus {
  const fromStatus = normalizeOrderStatus(orderData.status);
  const fromOrderStatus = normalizeOrderStatus(orderData.orderStatus);

  if (fromStatus && ['COMPLETED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(fromStatus)) {
    return fromStatus;
  }
  if (fromOrderStatus && ['COMPLETED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(fromOrderStatus)) {
    return fromOrderStatus;
  }

  const orderOrder: readonly CanonicalOrderStatus[] = [
    'PLACED',
    'ACCEPTED',
    'PREPARING',
    'READY',
    'OUT_FOR_DELIVERY',
  ];
  if (fromStatus && fromOrderStatus) {
    return orderOrder.indexOf(fromOrderStatus) > orderOrder.indexOf(fromStatus)
      ? fromOrderStatus
      : fromStatus;
  }
  return fromOrderStatus ?? fromStatus ?? resolveOrderStatus(orderData.status ?? orderData.orderStatus, false) ?? 'PLACED';
}

/**
 * Single transactional writer for legacy/owner/workflow status transitions.
 * Enforces canonical lifecycle transitions, terminal-state immutability,
 * payment verification gates, monotonic versioning, and dual-field sync
 * (`status` + `orderStatus`).
 */
export async function transitionOrderLifecycleTransactionally(
  db: Firestore,
  fieldValue: typeof FieldValueType,
  input: CanonicalTransitionInput,
): Promise<CanonicalTransitionResult> {
  const targetStatus = normalizeOrderStatus(input.requestedStatus);
  if (!targetStatus) {
    throw Object.assign(
      new Error(`Invalid order status '${input.requestedStatus}'.`),
      { statusCode: 400, code: 'INVALID_STATUS_VALUE' },
    );
  }

  const orderRef = db.collection('orders').doc(input.orderId);
  const nowIso = new Date().toISOString();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) {
      throw Object.assign(new Error('Order not found'), {
        statusCode: 404,
        code: 'ORDER_NOT_FOUND',
      });
    }

    const orderData = (snap.data() ?? {}) as Record<string, unknown>;
    const currentStatus = resolveCurrentCanonicalStatus(orderData);
    const currentVersion = Math.max(1, Number(orderData.version ?? 1) || 1);

    const decision = evaluateOrderTransition(currentStatus, targetStatus);
    if (!decision.allowed) {
      const statusCode =
        decision.code === 'TERMINAL_ORDER' || decision.code === 'INVALID_TRANSITION'
          ? 409
          : 400;
      throw Object.assign(new Error(decision.message ?? 'Invalid order transition'), {
        statusCode,
        code: decision.code ?? 'INVALID_TRANSITION',
      });
    }

    if (decision.noop) {
      // Ensure both fields are aligned if one lagged behind during legacy writes
      const rawStatus = normalizeOrderStatus(orderData.status);
      const rawOrderStatus = normalizeOrderStatus(orderData.orderStatus);
      if (rawStatus !== targetStatus || rawOrderStatus !== targetStatus) {
        tx.update(orderRef, {
          status: targetStatus,
          orderStatus: targetStatus,
          updatedAt: fieldValue.serverTimestamp(),
        });
      }
      return {
        orderId: input.orderId,
        fromStatus: currentStatus,
        toStatus: targetStatus,
        version: currentVersion,
        noop: true,
        mergedOrder: {
          ...orderData,
          id: input.orderId,
          status: targetStatus,
          orderStatus: targetStatus,
          version: currentVersion,
        },
      };
    }

    const gate = assertFulfillmentTransition(orderData, targetStatus);
    if (!gate.allowed) {
      throw Object.assign(new Error(gate.error || 'Payment verification required.'), {
        statusCode: 402,
        code: gate.code || 'PAYMENT_NOT_VERIFIED',
      });
    }

    const nextVersion = currentVersion + 1;
    const existingTimestamps =
      orderData.timestamps && typeof orderData.timestamps === 'object'
        ? { ...(orderData.timestamps as Record<string, unknown>) }
        : {};
    const tsField = TIMESTAMP_FIELD_BY_STATUS[targetStatus];
    if (tsField && !existingTimestamps[tsField]) {
      existingTimestamps[tsField] = nowIso;
    }

    const historyEntry = {
      status: targetStatus,
      previousStatus: currentStatus,
      newStatus: targetStatus,
      timestamp: nowIso,
      occurredAt: nowIso,
      description: `Order moved from ${currentStatus} to ${targetStatus}`,
      source: input.source ?? 'api',
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...(input.deliveryData ? { metadata: input.deliveryData } : {}),
    };

    const existingHistory = Array.isArray(orderData.statusHistory)
      ? [...orderData.statusHistory, historyEntry]
      : [historyEntry];

    const updatePayload: Record<string, unknown> = {
      status: targetStatus,
      orderStatus: targetStatus,
      version: nextVersion,
      timestamps: existingTimestamps,
      statusHistory: existingHistory,
      updatedAt: fieldValue.serverTimestamp(),
    };

    if (input.deliveryData) {
      const dd = input.deliveryData;
      if (dd.deliveryPartner) updatePayload.deliveryPartner = dd.deliveryPartner;
      if (dd.trackingUrl) updatePayload.trackingUrl = dd.trackingUrl;
      if (dd.trackingLink) updatePayload.trackingLink = dd.trackingLink;
      if (dd.riderName) updatePayload.riderName = dd.riderName;
      if (dd.riderPhone) updatePayload.riderPhone = dd.riderPhone;
      if (dd.deliveryAssignedAt) updatePayload.deliveryAssignedAt = dd.deliveryAssignedAt;
    }

    tx.update(orderRef, updatePayload);

    const tenantId = String(orderData.tenantId ?? orderData.restaurantId ?? 'default');
    const eventId = input.idempotencyKey
      ? `${tenantId}__${input.idempotencyKey}`
      : `${tenantId}__status_${input.orderId}_v${nextVersion}`;
    const outboxRef = db.collection('outbox').doc(eventId);
    tx.set(outboxRef, {
      eventId,
      tenantId,
      aggregateType: 'order',
      aggregateId: input.orderId,
      type: orderStatusEventType(targetStatus),
      occurredAt: nowIso,
      status: 'PENDING',
      attempts: 0,
      payload: {
        orderId: input.orderId,
        orderStatus: targetStatus,
        paymentStatus: orderData.paymentStatus ?? 'pending',
        version: nextVersion,
        source: input.source ?? 'api',
      },
      createdAt: fieldValue.serverTimestamp(),
    });

    return {
      orderId: input.orderId,
      fromStatus: currentStatus,
      toStatus: targetStatus,
      version: nextVersion,
      noop: false,
      mergedOrder: {
        ...orderData,
        ...updatePayload,
        id: input.orderId,
      },
    };
  });
}

/**
 * Transactionally expires a single genuinely unpaid order if and only if:
 * - It is NOT COD,
 * - Its paymentStatus is still pending/pending_verification,
 * - Its expiresAt timestamp has elapsed, and
 * - Its canonical order lifecycle allows transition to EXPIRED (never overwrites terminal/paid states).
 */
export async function expireUnpaidOrderTransactionally(
  db: Firestore,
  fieldValue: typeof FieldValueType,
  orderId: string,
  nowMs: number,
  expiresAtMs: number | null,
): Promise<{ expired: boolean; previousPaymentStatus?: string; tenantId?: string }> {
  if (expiresAtMs === null || expiresAtMs >= nowMs) {
    return { expired: false };
  }

  const orderRef = db.collection('orders').doc(orderId);
  const nowIso = new Date(nowMs).toISOString();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) return { expired: false };

    const orderData = (snap.data() ?? {}) as Record<string, unknown>;
    if (orderData.isCOD || String(orderData.paymentMethod || '').toLowerCase() === 'cod') {
      return { expired: false };
    }

    const paymentStatus = String(orderData.paymentStatus || 'pending').toLowerCase();
    if (!['pending', 'pending_verification'].includes(paymentStatus)) {
      return { expired: false };
    }

    const currentStatus = resolveCurrentCanonicalStatus(orderData);
    const decision = evaluateOrderTransition(currentStatus, 'EXPIRED');
    if (!decision.allowed || decision.noop) {
      return { expired: false };
    }

    const currentVersion = Math.max(1, Number(orderData.version ?? 1) || 1);
    const nextVersion = currentVersion + 1;
    const existingTimestamps =
      orderData.timestamps && typeof orderData.timestamps === 'object'
        ? { ...(orderData.timestamps as Record<string, unknown>) }
        : {};
    existingTimestamps.expiredAt = nowIso;

    tx.update(orderRef, {
      status: 'EXPIRED',
      orderStatus: 'EXPIRED',
      paymentStatus: 'expired',
      version: nextVersion,
      timestamps: existingTimestamps,
      updatedAt: fieldValue.serverTimestamp(),
    });

    return {
      expired: true,
      previousPaymentStatus: paymentStatus,
      tenantId: String(orderData.tenantId || 'mana-inti'),
    };
  });
}
