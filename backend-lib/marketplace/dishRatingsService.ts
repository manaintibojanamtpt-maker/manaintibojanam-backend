import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import { normalizeOrderStatus } from '../orders/canonicalOrderLifecycle.js';

export const MIN_DISTINCT_RATINGS_FOR_PUBLIC = 5;
export const HIGHLY_REORDERED_MIN_DISTINCT_RATINGS = 5;
export const HIGHLY_REORDERED_MIN_REPEAT_CUSTOMERS = Math.max(
  1,
  Number(process.env.HIGHLY_REORDERED_MIN_REPEAT_CUSTOMERS || 3),
);
export const HIGHLY_REORDERED_MIN_COMPLETED_ORDERS = Math.max(
  1,
  Number(process.env.HIGHLY_REORDERED_MIN_COMPLETED_ORDERS || 6),
);

export interface DishRatingInput {
  readonly dishId: string;
  readonly rating: number;
  readonly reviewText?: string;
}

export interface SubmitFeedbackInput {
  readonly orderId: string;
  readonly actorUserId?: string;
  readonly guestOrderId?: string;
  readonly rating?: number;
  readonly feedback?: string;
  readonly dishRatings?: readonly DishRatingInput[];
}

export interface PublicDishRatingBadge {
  readonly averageRating?: number;
  readonly verifiedRatingCount?: number;
  readonly highlyReordered: boolean;
}

export class FeedbackValidationError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 400, code = 'INVALID') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function cleanText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/[<>]/.test(trimmed)) {
    throw new FeedbackValidationError('Review text must not contain HTML tags', 400, 'INVALID');
  }
  return trimmed.slice(0, maxLen);
}

function extractOrderDishIds(orderData: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  const items = Array.isArray(orderData.items) ? orderData.items : [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    for (const key of ['menuItemId', 'itemId', 'dishId', 'id']) {
      if (typeof item[key] === 'string' && item[key].trim()) {
        ids.add(item[key].trim());
      }
    }
  }
  return ids;
}

export function resolveDistinctRaterIdentity(
  orderData: Record<string, unknown>,
  actorUserId?: string,
  guestOrderId?: string,
): { customerKey: string; isGuest: boolean } {
  if (actorUserId && actorUserId.trim()) {
    return { customerKey: `uid:${actorUserId.trim()}`, isGuest: false };
  }
  const phone = String(orderData.phone ?? orderData.customerPhone ?? '').replace(/\D/g, '');
  if (phone.length >= 10) {
    return { customerKey: `guest_phone:${phone.slice(-10)}`, isGuest: true };
  }
  return { customerKey: `guest_order:${guestOrderId || String(orderData.id ?? '')}`, isGuest: true };
}

export function computePublicDishBadge(aggregate: Record<string, unknown> | undefined): PublicDishRatingBadge {
  if (!aggregate) {
    return { highlyReordered: false };
  }
  const distinctCount = Number(aggregate.distinctRaterCount ?? 0);
  const avg = Number(aggregate.averageRating ?? 0);
  const repeatCustomers = Number(aggregate.repeatCustomerCount ?? 0);
  const completedOrders = Number(aggregate.completedOrderCount ?? 0);

  if (!Number.isFinite(distinctCount) || distinctCount < MIN_DISTINCT_RATINGS_FOR_PUBLIC) {
    return { highlyReordered: false };
  }

  const highlyReordered =
    distinctCount >= HIGHLY_REORDERED_MIN_DISTINCT_RATINGS &&
    repeatCustomers >= HIGHLY_REORDERED_MIN_REPEAT_CUSTOMERS &&
    completedOrders >= HIGHLY_REORDERED_MIN_COMPLETED_ORDERS;

  return {
    averageRating: Number.isFinite(avg) && avg > 0 ? Math.round(avg * 10) / 10 : undefined,
    verifiedRatingCount: Math.floor(distinctCount),
    highlyReordered,
  };
}

export async function submitOrderAndDishFeedback(
  db: Firestore,
  fieldValue: typeof FieldValue | undefined,
  input: SubmitFeedbackInput,
): Promise<{
  submitted: true;
  orderId: string;
  dishRatingsCount: number;
}> {
  const orderRef = db.collection('orders').doc(input.orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) {
    throw new FeedbackValidationError('Order not found', 404, 'NOT_FOUND');
  }
  const orderData = orderSnap.data() as Record<string, unknown>;

  const isAuthOwner =
    Boolean(input.actorUserId) && String(orderData.userId ?? '') === input.actorUserId;
  const isGuestOwner =
    Boolean(input.guestOrderId) && input.guestOrderId === input.orderId;

  if (!isAuthOwner && !isGuestOwner) {
    throw new FeedbackValidationError('You do not own this order', 403, 'FORBIDDEN');
  }

  const canonicalStatus = normalizeOrderStatus(orderData.status ?? orderData.orderStatus);
  if (canonicalStatus !== 'COMPLETED') {
    throw new FeedbackValidationError('Feedback is only allowed after delivery', 400, 'INVALID');
  }

  if (orderData.reviewed === true || orderData.feedbackStatus === 'SUBMITTED') {
    throw new FeedbackValidationError(
      'Feedback already submitted for this order',
      409,
      'ALREADY_SUBMITTED',
    );
  }

  const sanitizedFeedback = cleanText(input.feedback, 500);
  const orderDishIds = extractOrderDishIds(orderData);
  const rawDishRatings = Array.isArray(input.dishRatings) ? input.dishRatings : [];
  const seenDishIds = new Set<string>();
  const validatedDishRatings: Array<{ dishId: string; rating: number; reviewText: string | null }> = [];

  for (const entry of rawDishRatings) {
    const dishId = typeof entry?.dishId === 'string' ? entry.dishId.trim() : '';
    if (!dishId) {
      throw new FeedbackValidationError('dishId is required for each dish rating', 400, 'INVALID');
    }
    if (seenDishIds.has(dishId)) {
      throw new FeedbackValidationError(`Duplicate rating for dish ${dishId} in same order`, 400, 'DUPLICATE_DISH');
    }
    if (orderDishIds.size > 0 && !orderDishIds.has(dishId)) {
      throw new FeedbackValidationError(`Dish ${dishId} is not part of this order`, 400, 'DISH_NOT_IN_ORDER');
    }
    const r = Number(entry.rating);
    if (!Number.isInteger(r) || r < 1 || r > 5) {
      throw new FeedbackValidationError('Dish rating must be an integer between 1 and 5', 400, 'INVALID');
    }
    seenDishIds.add(dishId);
    validatedDishRatings.push({
      dishId,
      rating: r,
      reviewText: cleanText(entry.reviewText, 300),
    });
  }

  let orderRating: number | null = null;
  if (input.rating !== undefined && input.rating !== null) {
    const r = Number(input.rating);
    if (!Number.isInteger(r) || r < 1 || r > 5) {
      throw new FeedbackValidationError('Rating must be an integer between 1 and 5', 400, 'INVALID');
    }
    orderRating = r;
  } else if (validatedDishRatings.length > 0) {
    const avg =
      validatedDishRatings.reduce((sum, item) => sum + item.rating, 0) /
      validatedDishRatings.length;
    orderRating = Math.round(avg);
  } else {
    throw new FeedbackValidationError('Rating or dishRatings is required', 400, 'INVALID');
  }

  const tenantId = String(orderData.tenantId ?? orderData.restaurantId ?? 'default');
  const { customerKey, isGuest } = resolveDistinctRaterIdentity(
    orderData,
    input.actorUserId,
    input.guestOrderId,
  );
  const nowIso = new Date().toISOString();

  await db.runTransaction(async (tx) => {
    const freshOrder = await tx.get(orderRef);
    const freshData = (freshOrder.data() ?? {}) as Record<string, unknown>;
    if (freshData.reviewed === true || freshData.feedbackStatus === 'SUBMITTED') {
      throw new FeedbackValidationError(
        'Feedback already submitted for this order',
        409,
        'ALREADY_SUBMITTED',
      );
    }

    const aggRefs = validatedDishRatings.map((dr) =>
      db.collection('dish_aggregates').doc(`${tenantId}__${dr.dishId}`),
    );
    const aggSnaps = await Promise.all(aggRefs.map((ref) => tx.get(ref)));

    for (let i = 0; i < validatedDishRatings.length; i++) {
      const dr = validatedDishRatings[i];
      const ratingDocRef = db.collection('dish_ratings').doc(`${input.orderId}__${dr.dishId}`);
      tx.set(ratingDocRef, {
        dishId: dr.dishId,
        tenantId,
        customerId: customerKey,
        isGuest,
        orderId: input.orderId,
        rating: dr.rating,
        reviewText: dr.reviewText,
        createdAt: nowIso,
        verified: true,
      });

      const aggData = (aggSnaps[i]?.data() ?? {}) as Record<string, unknown>;
      const prevSum = Number(aggData.verifiedRatingSum ?? 0);
      const prevCount = Number(aggData.verifiedRatingCount ?? 0);
      const prevDistinct = Array.isArray(aggData.distinctRaterIds)
        ? (aggData.distinctRaterIds as string[])
        : [];
      const distinctSet = new Set(prevDistinct);
      distinctSet.add(customerKey);

      const nextSum = prevSum + dr.rating;
      const nextCount = prevCount + 1;
      const nextDistinctCount = distinctSet.size;
      const nextAvg = Math.round((nextSum / nextCount) * 10) / 10;

      const dist =
        aggData.ratingDistribution && typeof aggData.ratingDistribution === 'object'
          ? { ...(aggData.ratingDistribution as Record<string, number>) }
          : { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
      const bucket = String(dr.rating);
      dist[bucket] = Number(dist[bucket] ?? 0) + 1;

      const repeatCustomerCount = Number(aggData.repeatCustomerCount ?? 0);
      const completedOrderCount = Number(aggData.completedOrderCount ?? 0);
      const badge = computePublicDishBadge({
        distinctRaterCount: nextDistinctCount,
        averageRating: nextAvg,
        repeatCustomerCount,
        completedOrderCount,
      });

      const aggPayload = {
        dishId: dr.dishId,
        tenantId,
        verifiedRatingSum: nextSum,
        verifiedRatingCount: nextCount,
        distinctRaterIds: Array.from(distinctSet),
        distinctRaterCount: nextDistinctCount,
        averageRating: nextAvg,
        ratingDistribution: dist,
        repeatCustomerCount,
        completedOrderCount,
        publicRatingVisible: nextDistinctCount >= MIN_DISTINCT_RATINGS_FOR_PUBLIC,
        highlyReordered: badge.highlyReordered,
        updatedAt: nowIso,
      };
      tx.set(aggRefs[i], aggPayload, { merge: true });

      const menuRef = db.collection('tenants').doc(tenantId).collection('menu').doc(dr.dishId);
      tx.set(
        menuRef,
        {
          ratingSummary: {
            verifiedRatingCount: nextCount,
            distinctRaterCount: nextDistinctCount,
            averageRating: nextAvg,
            publicRatingVisible: nextDistinctCount >= MIN_DISTINCT_RATINGS_FOR_PUBLIC,
            highlyReordered: badge.highlyReordered,
            updatedAt: nowIso,
          },
        },
        { merge: true },
      );
    }

    tx.set(
      orderRef,
      {
        reviewed: true,
        rating: orderRating,
        feedback: sanitizedFeedback,
        dishRatings: validatedDishRatings,
        feedbackStatus: 'SUBMITTED',
        feedbackSubmittedAt: fieldValue ? fieldValue.serverTimestamp() : nowIso,
      },
      { merge: true },
    );
  });

  return {
    submitted: true,
    orderId: input.orderId,
    dishRatingsCount: validatedDishRatings.length,
  };
}

export async function recordCompletedOrderDishReorders(
  db: Firestore,
  orderId: string,
  orderData: Record<string, unknown>,
): Promise<void> {
  if (orderData.reorderMetricsRecordedAt) return;
  const canonical = normalizeOrderStatus(orderData.status ?? orderData.orderStatus);
  if (canonical !== 'COMPLETED') return;

  const tenantId = String(orderData.tenantId ?? orderData.restaurantId ?? 'default');
  const dishIds = Array.from(extractOrderDishIds(orderData));
  if (dishIds.length === 0) return;

  const { customerKey } = resolveDistinctRaterIdentity(
    orderData,
    typeof orderData.userId === 'string' ? orderData.userId : undefined,
    orderId,
  );
  const nowIso = new Date().toISOString();

  await db.runTransaction(async (tx) => {
    const orderRef = db.collection('orders').doc(orderId);
    const freshOrder = await tx.get(orderRef);
    if (freshOrder.data()?.reorderMetricsRecordedAt) return;

    const aggRefs = dishIds.map((dishId) =>
      db.collection('dish_aggregates').doc(`${tenantId}__${dishId}`),
    );
    const aggSnaps = await Promise.all(aggRefs.map((r) => tx.get(r)));

    for (let i = 0; i < dishIds.length; i++) {
      const dishId = dishIds[i];
      const aggData = (aggSnaps[i]?.data() ?? {}) as Record<string, unknown>;
      const customerCounts =
        aggData.customerOrderCounts && typeof aggData.customerOrderCounts === 'object'
          ? { ...(aggData.customerOrderCounts as Record<string, number>) }
          : {};
      customerCounts[customerKey] = Number(customerCounts[customerKey] ?? 0) + 1;
      const repeatCustomerCount = Object.values(customerCounts).filter((c) => c >= 2).length;
      const completedOrderCount = Number(aggData.completedOrderCount ?? 0) + 1;
      const distinctRaterCount = Number(aggData.distinctRaterCount ?? 0);
      const averageRating = Number(aggData.averageRating ?? 0);

      const badge = computePublicDishBadge({
        distinctRaterCount,
        averageRating,
        repeatCustomerCount,
        completedOrderCount,
      });

      tx.set(
        aggRefs[i],
        {
          dishId,
          tenantId,
          customerOrderCounts: customerCounts,
          repeatCustomerCount,
          completedOrderCount,
          highlyReordered: badge.highlyReordered,
          updatedAt: nowIso,
        },
        { merge: true },
      );

      const menuRef = db.collection('tenants').doc(tenantId).collection('menu').doc(dishId);
      tx.set(
        menuRef,
        {
          ratingSummary: {
            repeatCustomerCount,
            completedOrderCount,
            highlyReordered: badge.highlyReordered,
            updatedAt: nowIso,
          },
        },
        { merge: true },
      );
    }

    tx.set(orderRef, { reorderMetricsRecordedAt: nowIso }, { merge: true });
  });
}

export async function dismissOrderFeedbackPrompt(
  db: Firestore,
  params: {
    orderId: string;
    actorUserId?: string;
    guestOrderId?: string;
  },
): Promise<{ dismissed: true }> {
  const orderRef = db.collection('orders').doc(params.orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    throw new FeedbackValidationError('Order not found', 404, 'NOT_FOUND');
  }
  const orderData = snap.data() as Record<string, unknown>;
  const isAuthOwner =
    Boolean(params.actorUserId) && String(orderData.userId ?? '') === params.actorUserId;
  const isGuestOwner =
    Boolean(params.guestOrderId) && params.guestOrderId === params.orderId;

  if (!isAuthOwner && !isGuestOwner) {
    throw new FeedbackValidationError('You do not own this order', 403, 'FORBIDDEN');
  }

  await orderRef.set(
    { feedbackPromptDismissedAt: new Date().toISOString() },
    { merge: true },
  );
  return { dismissed: true };
}

export async function getOwnerDishRatingsSummary(
  db: Firestore,
  tenantId: string,
): Promise<{
  dishes: Array<{
    dishId: string;
    averageRating: number;
    verifiedRatingCount: number;
    distinctRaterCount: number;
    publicRatingVisible: boolean;
    repeatCustomerCount: number;
    completedOrderCount: number;
    highlyReordered: boolean;
  }>;
  recentFeedback: Array<{
    dishId: string;
    orderId: string;
    rating: number;
    reviewText: string | null;
    createdAt: string;
  }>;
}> {
  const [aggSnap, ratingsSnap] = await Promise.all([
    db.collection('dish_aggregates').where('tenantId', '==', tenantId).get(),
    db.collection('dish_ratings').where('tenantId', '==', tenantId).limit(50).get(),
  ]);

  const dishes = aggSnap.docs.map((doc) => {
    const d = doc.data() as Record<string, unknown>;
    return {
      dishId: String(d.dishId ?? ''),
      averageRating: Number(d.averageRating ?? 0),
      verifiedRatingCount: Number(d.verifiedRatingCount ?? 0),
      distinctRaterCount: Number(d.distinctRaterCount ?? 0),
      publicRatingVisible: Number(d.distinctRaterCount ?? 0) >= MIN_DISTINCT_RATINGS_FOR_PUBLIC,
      repeatCustomerCount: Number(d.repeatCustomerCount ?? 0),
      completedOrderCount: Number(d.completedOrderCount ?? 0),
      highlyReordered: d.highlyReordered === true,
    };
  });

  const recentFeedback = ratingsSnap.docs
    .map((doc) => {
      const d = doc.data() as Record<string, unknown>;
      return {
        dishId: String(d.dishId ?? ''),
        orderId: String(d.orderId ?? ''),
        rating: Number(d.rating ?? 0),
        reviewText: typeof d.reviewText === 'string' ? d.reviewText : null,
        createdAt: String(d.createdAt ?? ''),
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { dishes, recentFeedback };
}
