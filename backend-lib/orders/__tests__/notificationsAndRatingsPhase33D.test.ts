import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FEEDBACK_PUSH_TITLE,
  buildFeedbackPushNotification,
  shouldSendOrderStatusNotification,
  shouldSendPostDeliveryFeedbackNotification,
} from '../orderNotificationTriggers.js';
import {
  FeedbackValidationError,
  computePublicDishBadge,
  dismissOrderFeedbackPrompt,
  getOwnerDishRatingsSummary,
  recordCompletedOrderDishReorders,
  submitOrderAndDishFeedback,
} from '../../marketplace/dishRatingsService.js';

function createInMemoryFirestore(initial: {
  orders?: Record<string, Record<string, unknown>>;
  menuItems?: Record<string, Record<string, unknown>>;
} = {}) {
  const collections = new Map<string, Map<string, Record<string, unknown>>>([
    ['orders', new Map(Object.entries(initial.orders ?? {}).map(([k, v]) => [k, structuredClone(v)]))],
    ['menu_items', new Map(Object.entries(initial.menuItems ?? {}).map(([k, v]) => [k, structuredClone(v)]))],
    ['dish_rating_stats', new Map()],
    ['dish_ratings', new Map()],
  ]);

  const getCollection = (name: string) => {
    if (!collections.has(name)) {
      collections.set(name, new Map());
    }
    return collections.get(name)!;
  };

  const makeDocRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    collection(subColName: string) {
      return {
        doc(subDocId: string) {
          return makeDocRef(`${colName}/${docId}/${subColName}`, subDocId);
        },
        where(field: string, _op: string, value: unknown) {
          return {
            async get() {
              const col = getCollection(`${colName}/${docId}/${subColName}`);
              const docs = Array.from(col.entries())
                .filter(([, data]) => data[field] === value)
                .map(([id, data]) => ({
                  id,
                  exists: true,
                  data: () => structuredClone(data),
                }));
              return { docs };
            },
          };
        },
      };
    },
    async get() {
      const data = getCollection(colName).get(docId);
      return {
        exists: Boolean(data),
        id: docId,
        data: () => (data ? structuredClone(data) : undefined),
      };
    },
    async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
      const col = getCollection(colName);
      const existing = col.get(docId) ?? {};
      col.set(docId, opts?.merge ? { ...existing, ...structuredClone(data) } : structuredClone(data));
    },
    async update(patch: Record<string, unknown>) {
      const col = getCollection(colName);
      const existing = col.get(docId);
      if (!existing) throw new Error(`Document ${colName}/${docId} not found`);
      const next = { ...existing };
      for (const [key, val] of Object.entries(patch)) {
        if (key.includes('.')) {
          const [parent, child] = key.split('.');
          next[parent] = {
            ...(typeof next[parent] === 'object' && next[parent] !== null
              ? (next[parent] as Record<string, unknown>)
              : {}),
            [child]: val,
          };
        } else {
          next[key] = val;
        }
      }
      col.set(docId, next);
    },
  });

  const db = {
    collection(colName: string) {
      return {
        doc(docId: string) {
          return makeDocRef(colName, docId);
        },
        where(field: string, _op: string, value: unknown) {
          const runQuery = async (maxLimit?: number) => {
            const col = getCollection(colName);
            let docs = Array.from(col.entries())
              .filter(([, data]) => data[field] === value)
              .map(([id, data]) => ({
                id,
                exists: true,
                data: () => structuredClone(data),
              }));
            if (typeof maxLimit === 'number') {
              docs = docs.slice(0, maxLimit);
            }
            return { docs };
          };
          return {
            get: () => runQuery(),
            limit: (n: number) => ({
              get: () => runQuery(n),
            }),
          };
        },
      };
    },
    async runTransaction<T>(fn: (tx: {
      get: (ref: ReturnType<typeof makeDocRef>) => ReturnType<ReturnType<typeof makeDocRef>['get']>;
      set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => void;
    }) => Promise<T>): Promise<T> {
      const tx = {
        get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
        set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          void ref.set(data, opts);
        },
        update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => {
          void ref.update(patch);
        },
      };
      return fn(tx);
    },
    _collections: collections,
  };

  return db as unknown as Parameters<typeof submitOrderAndDishFeedback>[0] & {
    _collections: typeof collections;
  };
}

const fakeFieldValue = {
  serverTimestamp: () => ({ _serverTimestamp: true }),
  increment: (n: number) => ({ _increment: n }),
  arrayUnion: (...args: unknown[]) => ({ _arrayUnion: args }),
} as unknown as Parameters<typeof submitOrderAndDishFeedback>[1];

describe('Phase 3.3D — Push Notification Triggers & Post-Delivery Feedback', () => {
  it('deduplicates repeated status notifications for the same canonical status', () => {
    assert.equal(shouldSendOrderStatusNotification({}, 'PREPARING'), true);
    assert.equal(
      shouldSendOrderStatusNotification(
        { notificationSentStatuses: ['PREPARING'] },
        'PREPARING',
      ),
      false,
    );
    assert.equal(
      shouldSendOrderStatusNotification(
        { notificationSentStatuses: ['DELIVERED'] },
        'COMPLETED',
      ),
      false,
    );
  });

  it('triggers post-delivery feedback push ONLY for DELIVERED/COMPLETED and never twice', () => {
    assert.equal(
      shouldSendPostDeliveryFeedbackNotification({}, 'OUT_FOR_DELIVERY'),
      false,
    );
    assert.equal(
      shouldSendPostDeliveryFeedbackNotification({}, 'CANCELLED'),
      false,
    );
    assert.equal(
      shouldSendPostDeliveryFeedbackNotification({}, 'FAILED_DELIVERY'),
      false,
    );
    assert.equal(
      shouldSendPostDeliveryFeedbackNotification({}, 'DELIVERED'),
      true,
    );
    assert.equal(
      shouldSendPostDeliveryFeedbackNotification({}, 'COMPLETED'),
      true,
    );
    assert.equal(
      shouldSendPostDeliveryFeedbackNotification(
        { feedbackNotificationSentAt: '2026-11-28T10:00:00Z' },
        'DELIVERED',
      ),
      false,
    );
    assert.equal(
      shouldSendPostDeliveryFeedbackNotification(
        { reviewed: true, feedbackStatus: 'SUBMITTED' },
        'DELIVERED',
      ),
      false,
    );

    const payload = buildFeedbackPushNotification({
      id: 'ord_101',
      tenantName: 'Mana Inti',
    });
    assert.equal(payload.title, FEEDBACK_PUSH_TITLE);
    assert.equal(payload.data.type, 'post_delivery_feedback');
    assert.equal(payload.data.openFeedback, 'true');
    assert.equal(payload.data.orderId, 'ord_101');
  });

  it('rejects feedback on non-delivered orders, dishes not in the order, and unauthorized users', async () => {
    const db = createInMemoryFirestore({
      orders: {
        ord_cooking: {
          tenantId: 't1',
          userId: 'u1',
          orderStatus: 'PREPARING',
          items: [{ menuItemId: 'dish_1', name: 'Pulihora', quantity: 1 }],
        },
        ord_done: {
          tenantId: 't1',
          userId: 'u1',
          orderStatus: 'DELIVERED',
          items: [{ menuItemId: 'dish_1', name: 'Pulihora', quantity: 1 }],
        },
      },
    });

    await assert.rejects(
      () =>
        submitOrderAndDishFeedback(
          db,
          fakeFieldValue,
          { orderId: 'ord_cooking', actorUserId: 'u1', rating: 5 },
        ),
      (err: unknown) =>
        err instanceof FeedbackValidationError && err.code === 'INVALID',
    );

    await assert.rejects(
      () =>
        submitOrderAndDishFeedback(
          db,
          fakeFieldValue,
          { orderId: 'ord_done', actorUserId: 'u_other', rating: 5 },
        ),
      (err: unknown) =>
        err instanceof FeedbackValidationError && err.code === 'FORBIDDEN',
    );

    await assert.rejects(
      () =>
        submitOrderAndDishFeedback(
          db,
          fakeFieldValue,
          {
            orderId: 'ord_done',
            actorUserId: 'u1',
            dishRatings: [{ dishId: 'dish_not_in_order', rating: 5 }],
          },
        ),
      (err: unknown) =>
        err instanceof FeedbackValidationError &&
        err.message.includes('not part of this order'),
    );
  });

  it('prevents duplicate feedback submissions and supports guest JWT order scope', async () => {
    const db = createInMemoryFirestore({
      orders: {
        ord_guest: {
          tenantId: 't1',
          orderStatus: 'DELIVERED',
          items: [{ menuItemId: 'dish_1', name: 'Gongura Pachadi', quantity: 1 }],
        },
      },
      menuItems: {
        dish_1: { tenantId: 't1', name: 'Gongura Pachadi' },
      },
    });

    const first = await submitOrderAndDishFeedback(
      db,
      fakeFieldValue,
      {
        orderId: 'ord_guest',
        guestOrderId: 'ord_guest',
        rating: 5,
        dishRatings: [{ dishId: 'dish_1', rating: 5, reviewText: 'Authentic taste!' }],
      },
    );
    assert.equal(first.submitted, true);
    assert.equal(first.dishRatingsCount, 1);

    await assert.rejects(
      () =>
        submitOrderAndDishFeedback(
          db,
          fakeFieldValue,
          { orderId: 'ord_guest', guestOrderId: 'ord_guest', rating: 4 },
        ),
      (err: unknown) =>
        err instanceof FeedbackValidationError && err.code === 'ALREADY_SUBMITTED',
    );
  });

  it('enforces >= 5 distinct verified customers before public dish rating and requires repeat orders for Highly Reordered', async () => {
    assert.deepEqual(
      computePublicDishBadge({
        distinctRaterCount: 4,
        averageRating: 4.9,
        repeatCustomerCount: 10,
        completedOrderCount: 20,
      }),
      { highlyReordered: false },
    );

    assert.deepEqual(
      computePublicDishBadge({
        distinctRaterCount: 5,
        averageRating: 4.8,
        repeatCustomerCount: 1,
        completedOrderCount: 5,
      }),
      {
        averageRating: 4.8,
        verifiedRatingCount: 5,
        highlyReordered: false,
      },
    );

    assert.deepEqual(
      computePublicDishBadge({
        distinctRaterCount: 5,
        averageRating: 4.8,
        repeatCustomerCount: 3,
        completedOrderCount: 6,
      }),
      {
        averageRating: 4.8,
        verifiedRatingCount: 5,
        highlyReordered: true,
      },
    );

    // Same customer rating 5 different orders still counts as only 1 distinct rater
    const orders: Record<string, Record<string, unknown>> = {};
    for (let i = 1; i <= 5; i++) {
      orders[`ord_same_${i}`] = {
        tenantId: 't1',
        userId: 'same_user',
        orderStatus: 'DELIVERED',
        items: [{ menuItemId: 'dish_1', name: 'Pesarattu', quantity: 1 }],
      };
    }
    const db = createInMemoryFirestore({
      orders,
      menuItems: { dish_1: { tenantId: 't1', name: 'Pesarattu' } },
    });

    for (let i = 1; i <= 5; i++) {
      await submitOrderAndDishFeedback(
        db,
        fakeFieldValue,
        {
          orderId: `ord_same_${i}`,
          actorUserId: 'same_user',
          dishRatings: [{ dishId: 'dish_1', rating: 5 }],
        },
      );
      await recordCompletedOrderDishReorders(
        db,
        `ord_same_${i}`,
        orders[`ord_same_${i}`],
      );
    }

    const menuDoc = await db.collection('menu_items').doc('dish_1').get();
    assert.equal(menuDoc.data()?.averageRating, undefined);
    assert.equal(Boolean(menuDoc.data()?.highlyReordered), false);

    // Owner still sees internal verified count and rating without customer PII
    const ownerSummary = await getOwnerDishRatingsSummary(db, 't1');
    assert.equal(ownerSummary.dishes.length, 1);
    assert.equal(ownerSummary.dishes[0].distinctRaterCount, 1);
    assert.equal(ownerSummary.dishes[0].publicRatingVisible, false);
  });

  it('persists dismissal cleanly on order document', async () => {
    const db = createInMemoryFirestore({
      orders: {
        ord_1: { tenantId: 't1', userId: 'u1', orderStatus: 'DELIVERED', items: [] },
      },
    });
    const res = await dismissOrderFeedbackPrompt(
      db,
      { orderId: 'ord_1', actorUserId: 'u1' },
    );
    assert.equal(res.dismissed, true);
  });
});
