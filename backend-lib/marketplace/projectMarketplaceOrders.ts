import { normalizeOrderStatus, isTerminalOrderStatus } from '../orders/canonicalOrderLifecycle.js';
import { sanitizeHttpsUrlForRead } from '../orders/deliveryMetadata.js';
import type { Firestore } from 'firebase-admin/firestore';
import type { FieldValue } from 'firebase-admin/firestore';
import {
  ensureOrderNumberOnRecord,
  formatOrderNumberLabel,
  readOrderNumber,
} from './orderNumberAllocator.js';
import { resolveOrderAddressText } from './deliveryAddressFields.js';

type OrderRecord = Record<string, unknown>;

type TrackingTimelineEntry = {
  status: string;
  at: string;
  message?: string;
};

const CANONICAL_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;

function readTimestamp(value: unknown): string {
  if (!value) return new Date().toISOString();
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null && 'toDate' in value) {
    try {
      return (value as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return new Date().toISOString();
    }
  }
  return new Date().toISOString();
}

function normalizeTrackingStatus(status: string): string {
  const upper = status.trim().toUpperCase();
  if (upper === 'PAYMENT_VERIFICATION') return 'PAYMENT_VERIFICATION';
  if (['PENDING', 'CREATED', 'PLACED', 'PENDING_PAYMENT', 'NEW', 'RECEIVED', 'ORDER_PLACED', 'ORDER_RECEIVED'].includes(upper)) return 'PLACED';
  if (['ACCEPTED', 'CONFIRMED', 'ORDER_ACCEPTED'].includes(upper)) return 'ACCEPTED';
  if (['PREPARING', 'READY', 'IN_KITCHEN', 'COOKING', 'ORDER_PREPARING', 'ORDER_READY'].includes(upper)) return 'PREPARING';
  if (['OUT_FOR_DELIVERY', 'DISPATCHED', 'PICKED_UP', 'COURIER_BOOKED', 'IN_TRANSIT'].includes(upper)) {
    return 'OUT_FOR_DELIVERY';
  }
  if (['DELIVERED', 'COMPLETED', 'ORDER_COMPLETED'].includes(upper)) return 'DELIVERED';
  if (['CANCELLED', 'REJECTED', 'EXPIRED', 'FAILED_DELIVERY', 'ORDER_CANCELLED', 'ORDER_REJECTED', 'ORDER_EXPIRED'].includes(upper)) return 'CANCELLED';
  return upper;
}

function buildTrackingTimeline(data: OrderRecord): TrackingTimelineEntry[] {
  const events: TrackingTimelineEntry[] = [];

  if (Array.isArray(data.statusHistory)) {
    for (const entry of data.statusHistory as Array<Record<string, unknown>>) {
      const status = normalizeTrackingStatus(String(entry.status ?? entry.newStatus ?? ''));
      if (!status || status === 'CANCELLED') continue;
      events.push({
        status,
        at: readTimestamp(entry.timestamp ?? entry.at),
        message: typeof entry.description === 'string' ? entry.description : undefined,
      });
    }
  }

  if (events.length === 0 && Array.isArray(data.timeline)) {
    for (const entry of data.timeline as Array<Record<string, unknown>>) {
      const rawStatus = String(entry.newStatus ?? entry.status ?? '');
      if (!rawStatus || rawStatus.includes('status_change') || rawStatus.includes('payment_verified')) {
        continue;
      }
      const status = normalizeTrackingStatus(rawStatus);
      events.push({
        status,
        at: readTimestamp(entry.timestamp ?? entry.at),
        message: typeof entry.description === 'string' ? entry.description : undefined,
      });
    }
  }

  if (events.length === 0) {
    events.push({
      status: normalizeTrackingStatus(String(data.status ?? 'PLACED')),
      at: readTimestamp(data.createdAt),
      message: 'Order received',
    });
  }

  const placedAt = readTimestamp(data.createdAt);
  if (!events.some((event) => event.status === 'PLACED')) {
    events.unshift({ status: 'PLACED', at: placedAt, message: 'Order received' });
  }

  events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

  const deduped: TrackingTimelineEntry[] = [];
  for (const event of events) {
    const last = deduped[deduped.length - 1];
    if (!last || last.status !== event.status) {
      deduped.push(event);
    }
  }

  const currentStatus = normalizeTrackingStatus(String(data.status ?? deduped[deduped.length - 1]?.status ?? 'PLACED'));
  const currentIndex = CANONICAL_STEPS.indexOf(currentStatus as (typeof CANONICAL_STEPS)[number]);
  if (currentIndex >= 0) {
    for (let index = 0; index <= currentIndex; index += 1) {
      const step = CANONICAL_STEPS[index];
      if (!deduped.some((event) => event.status === step)) {
        deduped.push({
          status: step,
          at: deduped[deduped.length - 1]?.at ?? placedAt,
        });
      }
    }
    deduped.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  }

  return deduped;
}

// Expose only recorded order events. Older mobile clients still consume the
// legacy timeline, which includes estimated intermediate milestones.
function recordedAt(value: unknown): string | undefined {
  const date = typeof value === 'string' ? new Date(value)
      : value instanceof Date ? value
      : value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function'
        ? value.toDate() : undefined;
  return date instanceof Date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function recordedTrackingEvents(data: OrderRecord): TrackingTimelineEntry[] {
  const events: TrackingTimelineEntry[] = [];
  const record = (status: unknown, value: unknown) => {
    const at = recordedAt(value);
    if (typeof status === 'string' && status.trim() && at) events.push({ status, at });
  };
  const times = (data.timestamps ?? {}) as OrderRecord;
  record('PLACED', data.createdAt ?? times.createdAt);
  for (const history of [data.statusHistory, data.timeline]) {
    if (!Array.isArray(history)) continue;
    for (const entry of history) {
      if (entry && (!entry.previousStatus || entry.newStatus !== entry.previousStatus)) record(entry.newStatus ?? entry.status, entry.occurredAt ?? entry.timestamp ?? entry.at);
    }
  }
  for (const [status, field] of Object.entries({
    ACCEPTED: 'acceptedAt', PREPARING: 'preparingAt', READY: 'readyAt',
    OUT_FOR_DELIVERY: 'outForDeliveryAt', COMPLETED: 'completedAt',
    DELIVERED: 'deliveredAt', REJECTED: 'rejectedAt', CANCELLED: 'cancelledAt',
  })) record(status, times[field] ?? data[field]);
  return events.sort((a, b) => a.at.localeCompare(b.at));
}

function trackingOrderType(data: OrderRecord) {
  const type = String(data.fulfillmentType ?? data.orderType ?? '').toLowerCase();
  if (type === 'pickup' || type === 'takeaway') return 'pickup';
  if (type === 'dine_in') return 'dine_in';
  if (type === 'delivery') return 'delivery';
  const snapshot = data.delivery as { route?: { provider?: string } } | undefined;
  if (snapshot?.route?.provider === 'pickup') return 'pickup';
  if (data.source === 'marketplace_checkout_v1' && snapshot?.route) return 'delivery';
  return undefined;
}

function tenantDisplayName(db: Firestore, tenantId: string): Promise<string> {
  return db
    .collection('tenants')
    .doc(tenantId)
    .get()
    .then((doc) => (doc.exists ? String(doc.data()?.name ?? tenantId) : tenantId));
}

async function tenantMeta(
  db: Firestore,
  tenantId: string,
): Promise<{ displayName: string; slug: string }> {
  const doc = await db.collection('tenants').doc(tenantId).get();
  if (!doc.exists) {
    return { displayName: tenantId, slug: tenantId };
  }
  const data = doc.data() as Record<string, unknown>;
  return {
    displayName: String(data.name ?? tenantId),
    slug: String(data.slug ?? tenantId),
  };
}

function safeText(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'object' && !Array.isArray(value)) {
    const record = value as { name?: unknown; label?: unknown };
    if (typeof record.name === 'string') return record.name.trim() || undefined;
    if (typeof record.label === 'string') return record.label.trim() || undefined;
  }
  return undefined;
}

function phoneDigits(value: unknown): string | undefined {
  const text = safeText(value);
  if (!text) return undefined;
  const digits = text.replace(/\D/g, '');
  return digits || undefined;
}

function deliveryPartnerLabel(value: unknown): string | undefined {
  return safeText(value);
}

function readTrackingUrl(data: OrderRecord): string | undefined {
  return safeText(data.trackingUrl) ?? safeText(data.trackingLink);
}

function readOrderItems(data: OrderRecord) {
  if (!Array.isArray(data.items)) return [];
  return data.items
    .map((raw) => {
      if (!raw || typeof raw !== 'object') return null;
      const item = raw as Record<string, unknown>;
      const itemId = safeText(item.menuItemId ?? item.itemId ?? item.id);
      const name = safeText(item.name) ?? 'Item';
      const quantity = Number(item.quantity ?? 1);
      const unitPrice = Number(item.unitPrice ?? item.price ?? 0);
      if (!Number.isFinite(quantity) || quantity <= 0) return null;
      return {
        itemId: itemId ?? name,
        name,
        quantity: Math.floor(quantity),
        unitPrice: Number.isFinite(unitPrice) ? unitPrice : 0,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
}

export interface OrderTrackingMeta {
  readonly displayName: string;
  readonly slug: string;
}

export function projectOrderSummary(orderId: string, data: OrderRecord, displayName: string) {
  const orderNumber = readOrderNumber(data);
  const expiresAtRaw = data.expiresAt;
  const expiresAt =
    expiresAtRaw == null
      ? undefined
      : typeof expiresAtRaw === 'string'
        ? expiresAtRaw
        : readTimestamp(expiresAtRaw);
  const lifecycleStatus = trackingLifecycle(data);
  const status = normalizeTrackingStatus(lifecycleStatus || String(data.status ?? 'PLACED')) || 'PLACED';
  return {
    orderId,
    orderNumber: formatOrderNumberLabel(orderNumber, orderId),
    restaurantId: String(data.tenantId ?? ''),
    displayName,
    status,
    lifecycleStatus: lifecycleStatus || status,
    paymentMethod: String(data.paymentMethod ?? ''),
    isCOD: String(data.paymentMethod ?? '').toLowerCase() === 'cod' || data.isCOD === true,
    paymentStatus: String(data.paymentStatus ?? 'pending'),
    grandTotal: Number(data.totalAmount ?? data.total ?? 0),
    createdAt: readTimestamp(data.createdAt),
    expiresAt,
  };
}

function resolveOrderTrackingEtaMinutes(
  data: OrderRecord,
  isTerminal: boolean,
  status: string,
  allowFallback = true,
): { min: number; max: number } | undefined {
  if (isTerminal) return undefined;

  const deliveryType =
    data.deliveryType === 'scheduled'
      ? 'scheduled'
      : data.deliveryType === 'asap'
        ? 'asap'
        : undefined;
  const scheduledFor =
    typeof data.scheduledFor === 'string' && data.scheduledFor.trim()
      ? data.scheduledFor.trim()
      : undefined;
  const isScheduled = deliveryType === 'scheduled' || Boolean(scheduledFor);
  const upperStatus = String(status || '').toUpperCase();
  const isDispatched = upperStatus === 'OUT_FOR_DELIVERY' || upperStatus === 'DISPATCHED';

  // Scheduled orders must NOT receive an ASAP ETA prior to actual dispatch,
  // even if stored ETA fields exist on the order document.
  if (isScheduled && !isDispatched) {
    return undefined;
  }

  // 1. Check data.etaMinutes if already an object with valid numbers
  if (data.etaMinutes && typeof data.etaMinutes === 'object' && !Array.isArray(data.etaMinutes)) {
    const rawEta = data.etaMinutes as Record<string, unknown>;
    const min = Number(rawEta.min);
    const max = Number(rawEta.max);
    if (Number.isFinite(min) && Number.isFinite(max) && min > 0 && max > 0) {
      return { min: Math.min(min, max), max: Math.max(min, max) };
    }
  }

  // 2. Check data.eta (could be a scalar number or object)
  if (data.eta != null) {
    if (typeof data.eta === 'object' && !Array.isArray(data.eta)) {
      const rawEta = data.eta as Record<string, unknown>;
      const min = Number(rawEta.min);
      const max = Number(rawEta.max);
      if (Number.isFinite(min) && Number.isFinite(max) && min > 0 && max > 0) {
        return { min: Math.min(min, max), max: Math.max(min, max) };
      }
    } else {
      const numericEta = Number(data.eta);
      if (Number.isFinite(numericEta) && numericEta > 0) {
        return {
          min: Math.max(10, Math.round(numericEta - 5)),
          max: Math.round(numericEta + 5),
        };
      }
    }
  }

  if (!allowFallback) return undefined;

  // 3. Fallback based on operational status: 20-min kitchen prep + travel
  if (isDispatched) {
    return { min: 10, max: 20 };
  }
  // Placed, Accepted, Preparing: 20 min kitchen prep + 5-15 min travel window
  return { min: 25, max: 35 };
}

// Checkout seeds orderStatus=NEW. Later, owner and legacy POS clients can
// advance either field alone; keep the furthest evidenced phase.
function trackingLifecycle(data: OrderRecord) {
  const status = String(data.status ?? '').trim().toUpperCase();
  const pos = String(data.orderStatus ?? '').trim().toUpperCase();
  const canonicalPos = normalizeOrderStatus(pos);
  if (!status) return pos;
  if (!canonicalPos || canonicalPos === 'PLACED') return status;
  const current = normalizeOrderStatus(status);
  if (status === 'FAILED_DELIVERY' || (current && isTerminalOrderStatus(current))) return status;
  if (isTerminalOrderStatus(canonicalPos)) return pos;
  const stages = ['PLACED', 'ACCEPTED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY'];
  const deliveryAliases: Record<string, string> = {
    IN_TRANSIT: 'OUT_FOR_DELIVERY', COURIER_BOOKED: 'OUT_FOR_DELIVERY',
    READY_FOR_PICKUP: 'READY', KITCHEN_PREPARING: 'PREPARING',
  };
  return stages.indexOf(canonicalPos) > stages.indexOf(current ?? deliveryAliases[status]) ? pos : status;
}

export function projectOrderTracking(
  orderId: string,
  data: OrderRecord,
  meta?: OrderTrackingMeta,
  signedInOwner = false,
) {
  const lifecycleStatus = trackingLifecycle(data);
  const timeline = buildTrackingTimeline({ ...data, status: lifecycleStatus || data.status });
  const status = normalizeTrackingStatus(lifecycleStatus || timeline[timeline.length - 1]?.status || 'PLACED');
  const items = readOrderItems(data);
  const grandTotal = Number(data.totalAmount ?? data.total ?? 0);
  const rawDeliveryMeta =
    data.deliveryMetadata && typeof data.deliveryMetadata === 'object'
      ? (data.deliveryMetadata as Record<string, unknown>)
      : undefined;
  const assignmentStatus = safeText(rawDeliveryMeta?.assignmentStatus);
  const isCleared = assignmentStatus === 'cleared';
  const deliveryPartner = isCleared
    ? undefined
    : (safeText(rawDeliveryMeta?.partnerName) ?? deliveryPartnerLabel(data.deliveryPartner));
  const partnerCode = isCleared ? undefined : safeText(rawDeliveryMeta?.partnerCode);
  const trackingUrl = isCleared
    ? undefined
    : sanitizeHttpsUrlForRead(rawDeliveryMeta?.trackingUrl ?? readTrackingUrl(data));
  const riderName = isCleared ? undefined : (safeText(rawDeliveryMeta?.riderName) ?? safeText(data.riderName));
  const riderPhone = isCleared
    ? undefined
    : (safeText(rawDeliveryMeta?.riderPhone) ?? phoneDigits(data.riderPhone));
  const estimatedDeliveryMinutes =
    !isCleared && typeof rawDeliveryMeta?.estimatedDeliveryMinutes === 'number'
      ? rawDeliveryMeta.estimatedDeliveryMinutes
      : undefined;
  const deliveryInstructions = isCleared ? undefined : safeText(rawDeliveryMeta?.deliveryInstructions);
  const deliveryLastUpdatedAt =
    safeText(rawDeliveryMeta?.lastUpdatedAt) ?? readTimestamp(data.deliveryAssignedAt);
  const reviewed = data.reviewed === true || data.feedbackStatus === 'SUBMITTED';
  const hasDeliveryDetails = Boolean(
    !isCleared && (deliveryPartner || trackingUrl || riderName || riderPhone),
  );
  const restaurantSlug = meta?.slug ?? safeText(data.tenantSlug) ?? safeText(data.tenantId);
  const restaurantName = meta?.displayName ?? safeText(data.tenantName) ?? restaurantSlug ?? 'Kitchen';
  const orderNumberValue = readOrderNumber(data);
  const orderNumber = formatOrderNumberLabel(orderNumberValue, orderId);
  const completed = status === 'DELIVERED' || status === 'COMPLETED';
  const isTerminal = completed || status === 'CANCELLED';
  const resolvedAddress = resolveOrderAddressText(data.address, data.deliveryAddress);
  const invoice =
    completed
      ? {
          orderNumber,
          createdAt: recordedAt(data.createdAt) ?? recordedAt((data.timestamps as OrderRecord | undefined)?.createdAt),
          kitchenName: restaurantName,
          customerName: safeText(data.customerName),
          phone: phoneDigits(data.phone ?? data.customerPhone),
          address: resolvedAddress,
          paymentMethod: safeText(data.paymentMethod),
          paymentStatus: safeText(data.paymentStatus),
          items,
          subtotal: Number(data.subtotal ?? grandTotal),
          gstAmount: Number(data.gstAmount ?? 0),
          gstPercent: Number(data.gst ?? 0),
          deliveryFee: Number(data.deliveryFee ?? 0),
          packingFee: Number(data.packingFee ?? data.packagingFee ?? 0),
          discountAmount: Number(data.discountAmount ?? 0),
          tipAmount: Number(data.tipAmount ?? (data.pricing as Record<string, unknown> | undefined)?.tip ?? 0),
          grandTotal,
        }
      : undefined;

  const expiresAtRaw = data.expiresAt;
  const expiresAt =
    expiresAtRaw == null
      ? undefined
      : typeof expiresAtRaw === 'string'
        ? expiresAtRaw
        : readTimestamp(expiresAtRaw);

  return {
    orderId,
    orderNumber,
    status,
    lifecycleStatus: lifecycleStatus || status,
    recordedTimeline: recordedTrackingEvents(data),
    recordedEtaMinutes: resolveOrderTrackingEtaMinutes(data, isTerminal, status, false),
    fulfillmentType: trackingOrderType(data),
    paymentStatus: String(data.paymentStatus ?? 'pending'),
    deliveryType:
      data.deliveryType === 'scheduled'
        ? 'scheduled'
        : data.deliveryType === 'asap'
          ? 'asap'
          : undefined,
    scheduledFor:
      typeof data.scheduledFor === 'string' && data.scheduledFor.trim()
        ? data.scheduledFor.trim()
        : undefined,
    expiresAt,
    timeline,
    etaMinutes: resolveOrderTrackingEtaMinutes(data, isTerminal, status),
    restaurant: {
      displayName: restaurantName,
      slug: restaurantSlug ?? 'kitchen',
      restaurantId: String(data.tenantId ?? ''),
    },
    delivery: hasDeliveryDetails
      ? {
          partner: deliveryPartner,
          partnerCode,
          partnerName: deliveryPartner,
          trackingUrl,
          riderName,
          riderPhone,
          estimatedDeliveryMinutes,
          deliveryInstructions,
          assignmentStatus:
            assignmentStatus ??
            (riderName || riderPhone ? 'rider_assigned' : 'partner_assigned'),
          lastUpdatedAt: deliveryLastUpdatedAt,
        }
      : undefined,
    invoice,
    feedback: {
      eligible:
        signedInOwner &&
        status === 'DELIVERED' &&
        safeText(data.paymentStatus) !== 'pending' &&
        !reviewed,
      submitted: reviewed,
      dismissed: Boolean(data.feedbackPromptDismissedAt),
      rating: typeof data.rating === 'number' ? data.rating : undefined,
      comment: safeText(data.feedback),
      dishRatings: Array.isArray(data.dishRatings) ? data.dishRatings : undefined,
    },
    reorder:
      items.length > 0 && restaurantSlug
        ? {
            restaurantSlug,
            restaurantId: String(data.tenantId ?? ''),
            items,
          }
        : undefined,
  };
}

export async function listMarketplaceOrdersForUser(db: Firestore, userId: string, limit = 20) {
  const snapshot = await db
    .collection('orders')
    .where('userId', '==', userId)
    .orderBy('createdAt', 'desc')
    .limit(limit)
    .get();

  const tenantNames = new Map<string, string>();
  const orders = [];
  for (const doc of snapshot.docs) {
    const data = doc.data() as OrderRecord;
    const tenantId = String(data.tenantId ?? '');
    if (!tenantNames.has(tenantId)) {
      tenantNames.set(tenantId, await tenantDisplayName(db, tenantId));
    }
    orders.push(projectOrderSummary(doc.id, data, tenantNames.get(tenantId)!));
  }
  return orders;
}

export async function getMarketplaceOrderForUser(
  db: Firestore,
  orderId: string,
  userId: string,
  fieldValue?: typeof FieldValue,
) {
  const doc = await db.collection('orders').doc(orderId).get();
  if (!doc.exists) return null;
  let data = doc.data() as OrderRecord;
  if (String(data.userId ?? '') !== userId) return null;
  if (fieldValue) {
    data = (await ensureOrderNumberOnRecord(db, fieldValue, orderId, data)) as OrderRecord;
  }
  const displayName = await tenantDisplayName(db, String(data.tenantId ?? ''));
  const meta = await tenantMeta(db, String(data.tenantId ?? ''));
  return {
    summary: projectOrderSummary(doc.id, data, displayName),
    tracking: projectOrderTracking(doc.id, data, meta, true),
  };
}

export async function getMarketplaceTrackingForGuest(
  db: Firestore,
  orderId: string,
  phone: string,
  fieldValue?: typeof FieldValue,
) {
  const doc = await db.collection('orders').doc(orderId).get();
  if (!doc.exists) return null;
  let data = doc.data() as OrderRecord;
  const orderPhone = String(data.phone ?? data.customerPhone ?? '').replace(/\D/g, '');
  const inputPhone = phone.replace(/\D/g, '');
  if (!orderPhone || !inputPhone) return null;
  if (orderPhone.slice(-4) !== inputPhone.slice(-4)) return null;
  if (fieldValue) {
    data = (await ensureOrderNumberOnRecord(db, fieldValue, orderId, data)) as OrderRecord;
  }
  const meta = await tenantMeta(db, String(data.tenantId ?? ''));
  return projectOrderTracking(doc.id, data, meta);
}
