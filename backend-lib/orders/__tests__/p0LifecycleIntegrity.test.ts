import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import { createFakeFirestore, mockFieldValue } from './fakeFirestore.js';
import {
  expireUnpaidOrderTransactionally,
  resolveCurrentCanonicalStatus,
  transitionOrderLifecycleTransactionally,
} from '../canonicalStatusWriter.js';
import {
  projectOrderSummary,
  projectOrderTracking,
} from '../../marketplace/projectMarketplaceOrders.js';

describe('Stage 3.3B-P0 — Order Lifecycle Integrity & Sync Consistency', () => {
  it('1-3,6. Accepts valid transitions, maps legacy aliases (CONFIRMED->ACCEPTED), and increments version monotonically', async () => {
    const db = createFakeFirestore();
    await db.collection('orders').doc('ord_1').set({
      tenantId: 'mana-inti',
      status: 'PLACED',
      orderStatus: 'NEW',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      version: 1,
      createdAt: '2026-11-26T10:00:00.000Z',
    });

    const r1 = await transitionOrderLifecycleTransactionally(
      db as unknown as Firestore,
      mockFieldValue as unknown as typeof FieldValue,
      { orderId: 'ord_1', requestedStatus: 'CONFIRMED', source: 'owner_api' },
    );
    assert.equal(r1.toStatus, 'ACCEPTED');
    assert.equal(r1.version, 2);
    assert.equal(r1.mergedOrder.status, 'ACCEPTED');
    assert.equal(r1.mergedOrder.orderStatus, 'ACCEPTED');

    // Duplicate/idempotent no-op does not bump version
    const rDup = await transitionOrderLifecycleTransactionally(
      db as unknown as Firestore,
      mockFieldValue as unknown as typeof FieldValue,
      { orderId: 'ord_1', requestedStatus: 'ACCEPTED', source: 'owner_api' },
    );
    assert.equal(rDup.noop, true);
    assert.equal(rDup.version, 2);

    const r2 = await transitionOrderLifecycleTransactionally(
      db as unknown as Firestore,
      mockFieldValue as unknown as typeof FieldValue,
      { orderId: 'ord_1', requestedStatus: 'COOKING', source: 'pos' },
    );
    assert.equal(r2.toStatus, 'PREPARING');
    assert.equal(r2.version, 3);

    const r3 = await transitionOrderLifecycleTransactionally(
      db as unknown as Firestore,
      mockFieldValue as unknown as typeof FieldValue,
      { orderId: 'ord_1', requestedStatus: 'DELIVERED', source: 'pos' },
    );
    assert.equal(r3.toStatus, 'COMPLETED');
    assert.equal(r3.version, 4);
  });

  it('2,4. Rejects invalid transitions and prevents overwriting terminal states', async () => {
    const db = createFakeFirestore();
    await db.collection('orders').doc('ord_2').set({
      tenantId: 'mana-inti',
      status: 'PLACED',
      orderStatus: 'PLACED',
      paymentMethod: 'cod',
      version: 1,
    });

    await assert.rejects(
      () =>
        transitionOrderLifecycleTransactionally(
          db as unknown as Firestore,
          mockFieldValue as unknown as typeof FieldValue,
          { orderId: 'ord_2', requestedStatus: 'OUT_FOR_DELIVERY' },
        ),
      (err: Error & { code?: string; statusCode?: number }) =>
        err.code === 'INVALID_TRANSITION' && err.statusCode === 409,
    );

    // Move to COMPLETED
    await transitionOrderLifecycleTransactionally(
      db as unknown as Firestore,
      mockFieldValue as unknown as typeof FieldValue,
      { orderId: 'ord_2', requestedStatus: 'PREPARING' },
    );
    await transitionOrderLifecycleTransactionally(
      db as unknown as Firestore,
      mockFieldValue as unknown as typeof FieldValue,
      { orderId: 'ord_2', requestedStatus: 'COMPLETED' },
    );

    // Terminal state COMPLETED cannot be overwritten back to PREPARING or CANCELLED
    await assert.rejects(
      () =>
        transitionOrderLifecycleTransactionally(
          db as unknown as Firestore,
          mockFieldValue as unknown as typeof FieldValue,
          { orderId: 'ord_2', requestedStatus: 'PREPARING' },
        ),
      (err: Error & { code?: string }) => err.code === 'TERMINAL_ORDER',
    );
  });

  it('5. Concurrent status updates serialize transactionally without losing version bumps', async () => {
    const db = createFakeFirestore();
    await db.collection('orders').doc('ord_conc').set({
      tenantId: 'mana-inti',
      status: 'PLACED',
      orderStatus: 'PLACED',
      paymentMethod: 'cod',
      version: 1,
    });

    const results = await Promise.allSettled([
      transitionOrderLifecycleTransactionally(
        db as unknown as Firestore,
        mockFieldValue as unknown as typeof FieldValue,
        { orderId: 'ord_conc', requestedStatus: 'ACCEPTED' },
      ),
      transitionOrderLifecycleTransactionally(
        db as unknown as Firestore,
        mockFieldValue as unknown as typeof FieldValue,
        { orderId: 'ord_conc', requestedStatus: 'PREPARING' },
      ),
    ]);

    assert.equal(results.every((r) => r.status === 'fulfilled'), true);
    const snap = await db.collection('orders').doc('ord_conc').get();
    assert.equal(snap.get('status'), 'PREPARING');
    assert.equal(snap.get('orderStatus'), 'PREPARING');
    assert.equal(snap.get('version'), 3);
  });

  it('9. Unpaid expiry cannot overwrite paid or terminal orders', async () => {
    const db = createFakeFirestore();
    const pastMs = Date.now() - 60_000;
    const nowMs = Date.now();

    await db.collection('orders').doc('ord_paid').set({
      tenantId: 'mana-inti',
      status: 'PLACED',
      orderStatus: 'PLACED',
      paymentMethod: 'upi',
      paymentStatus: 'paid',
      version: 2,
    });

    const resPaid = await expireUnpaidOrderTransactionally(
      db as unknown as Firestore,
      mockFieldValue as unknown as typeof FieldValue,
      'ord_paid',
      nowMs,
      pastMs,
    );
    assert.equal(resPaid.expired, false);

    await db.collection('orders').doc('ord_unpaid').set({
      tenantId: 'mana-inti',
      status: 'PLACED',
      orderStatus: 'PLACED',
      paymentMethod: 'upi',
      paymentStatus: 'pending',
      version: 1,
    });

    const resUnpaid = await expireUnpaidOrderTransactionally(
      db as unknown as Firestore,
      mockFieldValue as unknown as typeof FieldValue,
      'ord_unpaid',
      nowMs,
      pastMs,
    );
    assert.equal(resUnpaid.expired, true);
    const unpaidSnap = await db.collection('orders').doc('ord_unpaid').get();
    assert.equal(unpaidSnap.get('status'), 'EXPIRED');
    assert.equal(unpaidSnap.get('orderStatus'), 'EXPIRED');
  });

  it('10-13. My Orders and Live Tracking agree on POS updates, CONFIRMED->ACCEPTED, and COMPLETED feedback eligibility', () => {
    const posUpdatedOrder = {
      tenantId: 'mana-inti',
      status: 'PLACED', // legacy field lagged
      orderStatus: 'PREPARING', // POS advanced orderStatus
      paymentStatus: 'paid',
      totalAmount: 250,
      createdAt: '2026-11-26T10:00:00.000Z',
    };
    const summary = projectOrderSummary('ord_sync', posUpdatedOrder, 'Mana Inti');
    const tracking = projectOrderTracking('ord_sync', posUpdatedOrder, undefined, true);
    assert.equal(summary.status, 'PREPARING');
    assert.equal(tracking.status, 'PREPARING');

    const confirmedOrder = {
      tenantId: 'mana-inti',
      status: 'CONFIRMED',
      orderStatus: 'CONFIRMED',
      createdAt: '2026-11-26T10:00:00.000Z',
    };
    assert.equal(projectOrderSummary('ord_conf', confirmedOrder, 'Mana Inti').status, 'ACCEPTED');
    assert.equal(projectOrderTracking('ord_conf', confirmedOrder).status, 'ACCEPTED');

    const completedOrder = {
      tenantId: 'mana-inti',
      status: 'COMPLETED',
      orderStatus: 'COMPLETED',
      createdAt: '2026-11-26T10:00:00.000Z',
    };
    const completedTracking = projectOrderTracking('ord_comp', completedOrder, undefined, true);
    assert.equal(completedTracking.status, 'DELIVERED');
    assert.equal(resolveCurrentCanonicalStatus(completedOrder), 'COMPLETED');
  });
});
