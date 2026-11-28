import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  DeliveryValidationError,
  sanitizeHttpsUrlForRead,
  validateAndBuildDeliveryMetadata,
} from '../deliveryMetadata.js';
import {
  applyOwnerDeliveryMetadataUpdate,
  registerOwnerOrdersRoutes,
} from '../../marketplace/ownerOrdersRoutes.js';
import {
  getMarketplaceOrderForUser,
  getMarketplaceTrackingForGuest,
  projectOrderTracking,
} from '../../marketplace/projectMarketplaceOrders.js';

function createFakeFirestore(initialOrders: Record<string, Record<string, unknown>> = {}) {
  const store = new Map<string, Record<string, unknown>>(
    Object.entries(initialOrders).map(([id, data]) => [id, structuredClone(data)]),
  );
  const tenants = new Map<string, Record<string, unknown>>([
    ['tenant_a', { displayName: 'Mana Inti Kitchen', slug: 'mana-inti' }],
  ]);

  const makeDocRef = (collectionName: string, docId: string) => ({
    id: docId,
    async get() {
      if (collectionName === 'tenants') {
        const t = tenants.get(docId);
        return { exists: Boolean(t), id: docId, data: () => (t ? structuredClone(t) : undefined) };
      }
      const d = store.get(docId);
      return { exists: Boolean(d), id: docId, data: () => (d ? structuredClone(d) : undefined) };
    },
    async update(fields: Record<string, unknown>) {
      const current = store.get(docId);
      if (!current) throw new Error('Document does not exist');
      store.set(docId, { ...current, ...structuredClone(fields) });
    },
  });

  const db = {
    collection(name: string) {
      return {
        doc(id: string) {
          return makeDocRef(name, id);
        },
      };
    },
    _dump(orderId: string) {
      return store.get(orderId);
    },
  };

  return db as any;
}

describe('Phase 3.3C — Canonical Delivery Metadata & Tracking Integration', () => {
  it('supports Rapido, Uber, Porter, Dunzo, Shadowfax, and Other', () => {
    for (const [partner, expectedCode] of [
      ['Rapido', 'rapido'],
      ['Uber', 'uber'],
      ['Porter', 'porter'],
      ['Dunzo', 'dunzo'],
      ['Shadowfax', 'shadowfax'],
      ['Other', 'other'],
    ] as const) {
      const meta = validateAndBuildDeliveryMetadata(
        { deliveryPartner: partner, riderName: 'Raju', riderPhone: '9876543210' },
        'owner_1',
      );
      assert.equal(meta.partnerCode, expectedCode);
      assert.equal(meta.assignmentStatus, 'rider_assigned');
    }
  });

  it('rejects invalid rider phone numbers and non-https tracking URLs', () => {
    assert.throws(
      () => validateAndBuildDeliveryMetadata({ riderPhone: '12345' }, 'owner_1'),
      DeliveryValidationError,
    );
    assert.throws(
      () => validateAndBuildDeliveryMetadata({ riderPhone: 'abc' }, 'owner_1'),
      DeliveryValidationError,
    );
    assert.throws(
      () => validateAndBuildDeliveryMetadata({ trackingUrl: 'http://rapido.bike/track/1' }, 'owner_1'),
      DeliveryValidationError,
    );
    assert.throws(
      () => validateAndBuildDeliveryMetadata({ trackingUrl: 'javascript:alert(1)' }, 'owner_1'),
      DeliveryValidationError,
    );
    assert.throws(
      () => validateAndBuildDeliveryMetadata({ riderName: '<script>alert(1)</script>' }, 'owner_1'),
      DeliveryValidationError,
    );
    assert.throws(
      () => validateAndBuildDeliveryMetadata({ estimatedDeliveryMinutes: 0 }, 'owner_1'),
      DeliveryValidationError,
    );
    assert.equal(sanitizeHttpsUrlForRead('javascript:alert(1)'), undefined);
    assert.equal(sanitizeHttpsUrlForRead('https://rapido.bike/track/161850'), 'https://rapido.bike/track/161850');
  });

  it('updates and reassigns rider metadata without changing order status or unrelated fields', async () => {
    const db = createFakeFirestore({
      ord_161850: {
        tenantId: 'tenant_a',
        userId: 'cust_1',
        orderNumber: 161850,
        status: 'OUT_FOR_DELIVERY',
        orderStatus: 'OUT_FOR_DELIVERY',
        version: 4,
        totalAmount: 420,
        phone: '9988776655',
        items: [{ menuItemId: 'd1', name: 'Biryani', quantity: 1, unitPrice: 420 }],
      },
    });

    const first = await applyOwnerDeliveryMetadataUpdate(db, undefined, {
      orderId: 'ord_161850',
      tenantId: 'tenant_a',
      actorUid: 'owner_1',
      input: {
        deliveryPartner: 'Rapido',
        riderName: 'Raju',
        riderPhone: '+91 98765 43210',
        trackingUrl: 'https://rapido.bike/track/161850',
        estimatedDeliveryMinutes: 18,
      },
    });

    assert.equal(first.deliveryMetadata.partnerName, 'Rapido');
    assert.equal(first.deliveryMetadata.riderName, 'Raju');
    assert.equal(first.deliveryMetadata.riderPhone, '+919876543210');

    const storedAfterFirst = db._dump('ord_161850');
    assert.equal(storedAfterFirst.status, 'OUT_FOR_DELIVERY');
    assert.equal(storedAfterFirst.orderStatus, 'OUT_FOR_DELIVERY');
    assert.equal(storedAfterFirst.version, 4);
    assert.equal(storedAfterFirst.totalAmount, 420);

    // Reassign rider
    const second = await applyOwnerDeliveryMetadataUpdate(db, undefined, {
      orderId: 'ord_161850',
      tenantId: 'tenant_a',
      actorUid: 'owner_1',
      input: {
        deliveryPartner: 'Porter',
        riderName: 'Suresh',
        riderPhone: '9123456789',
        trackingUrl: 'https://porter.in/track/999',
      },
    });

    assert.equal(second.deliveryMetadata.partnerName, 'Porter');
    assert.equal(second.deliveryMetadata.riderName, 'Suresh');
    assert.equal(second.deliveryMetadata.riderPhone, '9123456789');
    assert.equal(db._dump('ord_161850').status, 'OUT_FOR_DELIVERY');
  });

  it('enforces owner tenant authorization on PATCH /api/owner/orders/:orderId/delivery', async () => {
    const db = createFakeFirestore({
      ord_161850: {
        tenantId: 'tenant_a',
        userId: 'cust_1',
        orderNumber: 161850,
        status: 'OUT_FOR_DELIVERY',
      },
    });

    const app = express();
    app.use(express.json());
    registerOwnerOrdersRoutes(
      app,
      db,
      (req: any, _res: any, next: () => void) => {
        const role = req.headers['x-test-role'] || 'customer';
        req.user = {
          uid: role === 'owner_a' ? 'owner_a' : role === 'owner_b' ? 'owner_b' : 'cust_1',
          email: 'test@bhojanos.in',
        };
        next();
      },
      async (uid, _tenantId) => {
        if (uid === 'owner_a') return 'tenant_a';
        if (uid === 'owner_b') return 'tenant_b';
        throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
      },
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Customer rejected
      const custRes = await fetch(`${baseUrl}/api/owner/orders/ord_161850/delivery`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'customer' },
        body: JSON.stringify({ deliveryPartner: 'Rapido', riderName: 'Raju' }),
      });
      assert.equal(custRes.status, 403);

      // Other tenant owner rejected
      const otherOwnerRes = await fetch(`${baseUrl}/api/owner/orders/ord_161850/delivery`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'owner_b' },
        body: JSON.stringify({ deliveryPartner: 'Rapido', riderName: 'Raju' }),
      });
      assert.equal(otherOwnerRes.status, 403);

      // Invalid phone rejected
      const badPhoneRes = await fetch(`${baseUrl}/api/owner/orders/ord_161850/delivery`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'owner_a' },
        body: JSON.stringify({ deliveryPartner: 'Rapido', riderPhone: '123' }),
      });
      assert.equal(badPhoneRes.status, 400);

      // Valid owner update succeeds
      const okRes = await fetch(`${baseUrl}/api/owner/orders/ord_161850/delivery`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'owner_a' },
        body: JSON.stringify({
          deliveryPartner: 'Rapido',
          riderName: 'Raju',
          riderPhone: '9876543210',
          trackingUrl: 'https://rapido.bike/track/161850',
        }),
      });
      const okBody = (await okRes.json()) as any;
      assert.equal(okRes.status, 200);
      assert.equal(okBody.success, true);
      assert.equal(okBody.deliveryMetadata.riderName, 'Raju');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('exposes delivery metadata to authenticated and guest tracking projections and hides when cleared', async () => {
    const db = createFakeFirestore({
      ord_161850: {
        tenantId: 'tenant_a',
        userId: 'cust_1',
        orderNumber: 161850,
        status: 'OUT_FOR_DELIVERY',
        phone: '9988776655',
        totalAmount: 300,
        items: [{ menuItemId: 'd1', name: 'Thali', quantity: 1, unitPrice: 300 }],
      },
    });

    await applyOwnerDeliveryMetadataUpdate(db, undefined, {
      orderId: 'ord_161850',
      tenantId: 'tenant_a',
      actorUid: 'owner_a',
      input: {
        deliveryPartner: 'Rapido',
        riderName: 'Raju',
        riderPhone: '9876543210',
        trackingUrl: 'https://rapido.bike/track/161850',
        estimatedDeliveryMinutes: 15,
      },
    });

    const authTracking = await getMarketplaceOrderForUser(db, 'ord_161850', 'cust_1');
    assert.ok(authTracking);
    assert.equal(authTracking.tracking.delivery?.partner, 'Rapido');
    assert.equal(authTracking.tracking.delivery?.partnerName, 'Rapido');
    assert.equal(authTracking.tracking.delivery?.riderName, 'Raju');
    assert.equal(authTracking.tracking.delivery?.riderPhone, '9876543210');
    assert.equal(authTracking.tracking.delivery?.trackingUrl, 'https://rapido.bike/track/161850');
    assert.equal(authTracking.tracking.delivery?.estimatedDeliveryMinutes, 15);

    const guestTracking = await getMarketplaceTrackingForGuest(db, 'ord_161850', '6655');
    assert.ok(guestTracking);
    assert.equal(guestTracking.delivery?.riderName, 'Raju');
    assert.equal(guestTracking.delivery?.trackingUrl, 'https://rapido.bike/track/161850');

    // Wrong guest phone rejected
    const badGuest = await getMarketplaceTrackingForGuest(db, 'ord_161850', '0000');
    assert.equal(badGuest, null);

    // Clearing delivery hides delivery object in tracking projection
    await applyOwnerDeliveryMetadataUpdate(db, undefined, {
      orderId: 'ord_161850',
      tenantId: 'tenant_a',
      actorUid: 'owner_a',
      input: { clear: true },
    });
    const clearedProjection = projectOrderTracking('ord_161850', db._dump('ord_161850'));
    assert.equal(clearedProjection.delivery, undefined);
  });
});
