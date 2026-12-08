import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import { normalizeOrderStatus } from './canonicalOrderLifecycle.js';

export const FEEDBACK_PUSH_TITLE = 'How was your food? 🍽️';
export const FEEDBACK_PUSH_BODY =
  'Your OrderBhojan order has been delivered. Rate the dishes and share your experience!';

const NOTIFIABLE_STATUSES = new Set([
  'PLACED',
  'ACCEPTED',
  'CONFIRMED',
  'PREPARING',
  'READY',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'COMPLETED',
  'CANCELLED',
  'REJECTED',
]);

export function canonicalNotificationStatusKey(rawStatus: unknown): string {
  const upper = String(rawStatus ?? '').trim().toUpperCase();
  if (!upper) return '';
  const canonical = normalizeOrderStatus(upper);
  if (canonical === 'COMPLETED') return 'DELIVERED';
  if (canonical === 'ACCEPTED') return 'ACCEPTED';
  return upper;
}

export function shouldSendOrderStatusNotification(
  order: Record<string, unknown>,
  rawStatus: unknown,
): boolean {
  const key = canonicalNotificationStatusKey(rawStatus);
  if (!key || !NOTIFIABLE_STATUSES.has(key)) return false;

  const sent = Array.isArray(order.notificationSentStatuses)
    ? order.notificationSentStatuses.map((s) => String(s).trim().toUpperCase())
    : [];

  return !sent.includes(key);
}

export function shouldSendPostDeliveryFeedbackNotification(
  order: Record<string, unknown>,
  rawStatus: unknown,
): boolean {
  const upper = String(rawStatus ?? '').trim().toUpperCase();
  if (
    upper === 'OUT_FOR_DELIVERY' ||
    upper === 'CANCELLED' ||
    upper === 'REJECTED' ||
    upper === 'FAILED_DELIVERY' ||
    upper === 'EXPIRED'
  ) {
    return false;
  }

  const canonical = normalizeOrderStatus(upper);
  if (canonical !== 'COMPLETED') return false;
  if (order.reviewed === true || order.feedbackStatus === 'SUBMITTED') return false;
  if (order.feedbackNotificationSentAt) return false;

  return true;
}

export function buildFeedbackPushNotification(order: Record<string, unknown>): {
  title: string;
  body: string;
  data: Record<string, string>;
} {
  const orderId = String(order.id || order.orderId || '').trim();
  const path = orderId
    ? `/tracking/${encodeURIComponent(orderId)}?openFeedback=true`
    : '/orders';
  return {
    title: FEEDBACK_PUSH_TITLE,
    body: FEEDBACK_PUSH_BODY,
    data: {
      type: 'post_delivery_feedback',
      orderId,
      status: 'DELIVERED',
      path,
      openFeedback: 'true',
    },
  };
}

export async function recordOrderNotificationSent(
  db: Firestore,
  fieldValue: typeof FieldValue | undefined,
  orderId: string,
  statusKey: string,
  feedbackTriggered: boolean,
): Promise<void> {
  if (!orderId || !fieldValue) return;
  const update: Record<string, unknown> = {};
  if (statusKey) {
    update.notificationSentStatuses = fieldValue.arrayUnion(statusKey);
  }
  if (feedbackTriggered) {
    update.feedbackNotificationSentAt = new Date().toISOString();
    update.feedbackEligible = true;
  }
  if (Object.keys(update).length === 0) return;

  await db.collection('orders').doc(orderId).set(update, { merge: true }).catch(() => undefined);
}
