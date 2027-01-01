import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { initializeTestEnvironment, assertFails, assertSucceeds, RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { resolve } from 'path';

describe('Phase 0 P0-1 & P2-2: Firestore Rules (Orders & Forecasts)', () => {
  let testEnv: RulesTestEnvironment;

  before(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: 'bhojanos-test-phase0-rules',
      firestore: {
        rules: readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8'),
      },
    });

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await db.collection('users').doc('staff-a').set({
        restaurantId: 'tenant-a',
        role: 'staff',
      });
      await db.collection('users').doc('staff-b').set({
        restaurantId: 'tenant-b',
        role: 'staff',
      });
      await db.collection('tenant_forecasts').doc('tenant-a_daily_2027-01-02').set({
        tenantId: 'tenant-a',
        expectedOrders: 42,
      });
      await db.collection('tenant_forecast_accuracy').doc('tenant-a_2027-01-01').set({
        tenantId: 'tenant-a',
        accuracyPercent: 92,
      });
    });
  });

  after(async () => {
    await testEnv.cleanup();
  });

  it('1. Blocks mock_user_* orders across every create branch, including POS', async () => {
    const staffDb = testEnv.authenticatedContext('staff-a').firestore();

    await assertFails(
      staffDb.collection('orders').doc('mock-pos-order-1').set({
        tenantId: 'tenant-a',
        userId: 'mock_user_pos',
        status: 'NEW',
        total: 250,
        totalAmount: 250,
      })
    );

    await assertFails(
      staffDb.collection('orders').doc('mock-order-1').set({
        tenantId: 'tenant-a',
        userId: 'mock_user_0',
        status: 'DELIVERED',
        totalAmount: 250,
      })
    );

    const mockCustomerDb = testEnv.authenticatedContext('mock_user_customer').firestore();
    await assertFails(
      mockCustomerDb.collection('orders').doc('mock-customer-order-1').set({
        tenantId: 'tenant-a',
        userId: 'mock_user_customer',
        status: 'PLACED',
        total: 100,
        totalAmount: 100,
      })
    );
  });

  it('2. Preserves legitimate staff/POS, customer, and guest order creation', async () => {
    const staffDb = testEnv.authenticatedContext('staff-a').firestore();
    await assertSucceeds(
      staffDb.collection('orders').doc('pos-order-1').set({
        tenantId: 'tenant-a',
        userId: null,
        status: 'NEW',
        total: 250,
        totalAmount: 250,
      })
    );

    const custDb = testEnv.authenticatedContext('cust-1').firestore();
    await assertSucceeds(
      custDb.collection('orders').doc('cust-order-1').set({
        tenantId: 'tenant-a',
        userId: 'cust-1',
        status: 'PLACED',
        total: 300,
        totalAmount: 300,
      })
    );

    const guestDb = testEnv.unauthenticatedContext().firestore();
    await assertSucceeds(
      guestDb.collection('orders').doc('guest-order-1').set({
        tenantId: 'tenant-a',
        userId: null,
        status: 'PLACED',
        total: 180,
        totalAmount: 180,
      })
    );
  });

  it('3. Enforces default-deny client writes and tenant-scoped reads on tenant_forecasts & tenant_forecast_accuracy', async () => {
    const staffADb = testEnv.authenticatedContext('staff-a').firestore();
    const staffBDb = testEnv.authenticatedContext('staff-b').firestore();

    await assertSucceeds(staffADb.collection('tenant_forecasts').doc('tenant-a_daily_2027-01-02').get());
    await assertSucceeds(staffADb.collection('tenant_forecast_accuracy').doc('tenant-a_2027-01-01').get());

    await assertFails(staffBDb.collection('tenant_forecasts').doc('tenant-a_daily_2027-01-02').get());
    await assertFails(staffBDb.collection('tenant_forecast_accuracy').doc('tenant-a_2027-01-01').get());

    await assertFails(
      staffADb.collection('tenant_forecasts').doc('tenant-a_daily_2027-01-03').set({
        tenantId: 'tenant-a',
        expectedOrders: 99,
      })
    );
    await assertFails(
      staffADb.collection('tenant_forecast_accuracy').doc('tenant-a_2027-01-02').set({
        tenantId: 'tenant-a',
        accuracyPercent: 99,
      })
    );
  });
});
