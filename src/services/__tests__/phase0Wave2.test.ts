import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeKitchenHealthMetricsFromOrders,
  calculateKitchenHealth,
} from '../KitchenHealthService.js';
import { generateDailyGrowthSnapshot } from '../AIGrowthManager.js';
import { simulateScenario } from '../ForecastSimulationService.js';
import { generateCampaign } from '../customerSegmentLogic.js';
import { resolveMenuItemRecipe } from '../RecipeService.js';
import { computeInventoryForecastFromRecipes } from '../InventoryForecastService.js';
import { summarizeCustomerSegmentsFromOrders } from '../CustomerIntelligenceService.js';

describe('Phase 0 Wave 2: P0-2, P0-4, P1-1, P1-2 Regression Suite', () => {
  it('P0-2: KitchenHealthService returns null metrics when sample thresholds are not met (no 98/18/4.6/35/1.5/0.5)', () => {
    const metrics = computeKitchenHealthMetricsFromOrders([]);
    assert.equal(metrics.completionRate, null);
    assert.equal(metrics.avgPrepTimeMinutes, null);
    assert.equal(metrics.avgRating, null);
    assert.equal(metrics.repeatCustomerRate, null);
    assert.equal(metrics.cancellationRate, null);
    assert.equal(metrics.refundRate, null);

    const health = calculateKitchenHealth(metrics);
    assert.equal(health.status, 'insufficient_data');
    assert.equal(health.score, null);
  });

  it('P0-2: KitchenHealthService computes real metrics from >= 10 tenant orders', () => {
    const now = new Date();
    const orders = Array.from({ length: 12 }, (_, i) => ({
      userId: `cust-${i % 6}`,
      status: i < 10 ? 'DELIVERED' : 'CANCELLED',
      createdAt: now.toISOString(),
      acceptedAt: new Date(now.getTime() - 20 * 60000).toISOString(),
      readyAt: now.toISOString(),
      rating: 4,
      paymentStatus: 'PAID',
    }));

    const metrics = computeKitchenHealthMetricsFromOrders(orders, now);
    assert.equal(metrics.completionRate, 83.3);
    assert.equal(metrics.avgPrepTimeMinutes, 20);
    assert.equal(metrics.avgRating, 4);
    assert.equal(metrics.cancellationRate, 16.7);
    assert.equal(metrics.refundRate, 0);
  });

  it('P0-4: Disables unverified projections, confidence scores, and 600ms delay', async () => {
    const t0 = Date.now();
    const sim = await simulateScenario('tenant-a', 'vip_campaign');
    assert.ok(Date.now() - t0 < 200, 'Should not sleep 600ms');
    assert.equal(sim.status, 'disabled_unverified');
    assert.equal(sim.expectedOrderLift, null);
    assert.equal(sim.expectedRevenueLift, null);

    const campaign = generateCampaign('VIP Customers', 'Test Kitchen', 'https://orderbhojan.web.app/r/test', {
      total: 25,
      newCustomers: 5,
      repeatCustomers: 10,
      vipCustomers: 7,
      atRiskCustomers: 2,
      churnedCustomers: 1,
      trends: { vipGrowth: 0, atRiskGrowth: 0 },
    });
    assert.equal(campaign.expectedReach, 7);
    assert.equal(campaign.reachStatus, 'verified');
    assert.equal(campaign.expectedOrders, null);
    assert.equal(campaign.expectedRevenueLift, null);
    assert.equal(campaign.confidenceScore, null);

    const birthdayCampaign = generateCampaign('Birthday Campaign', 'Test Kitchen', 'https://orderbhojan.web.app/r/test', {
      total: 25,
      newCustomers: 5,
      repeatCustomers: 10,
      vipCustomers: 7,
      atRiskCustomers: 2,
      churnedCustomers: 1,
      trends: { vipGrowth: 0, atRiskGrowth: 0 },
    });
    assert.equal(birthdayCampaign.expectedReach, null, 'Birthday audience requires verified DOB data');
    assert.equal(birthdayCampaign.reachStatus, 'unavailable');

    const partialCampaign = generateCampaign('VIP / High Value', 'Test Kitchen', 'https://orderbhojan.web.app/r/test', {
      total: 25,
      newCustomers: 5,
      repeatCustomers: 10,
      vipCustomers: 7,
      atRiskCustomers: 2,
      churnedCustomers: 1,
      isPartial: true,
      sampledOrderCount: 5000,
      trends: { vipGrowth: 0, atRiskGrowth: 0 },
    });
    assert.equal(partialCampaign.expectedReach, null, 'A capped sample cannot be presented as full reach');
    assert.equal(partialCampaign.reachStatus, 'partial');

    const snapshot = generateDailyGrowthSnapshot({ id: 'tenant-a', name: 'Test Kitchen' } as any, null, null, []);
    assert.equal(snapshot.status, 'insufficient_data');
    assert.equal(snapshot.recommendations[0].potentialRecovery, null);
    assert.equal(snapshot.recommendations[0].confidenceScore, null);
  });

  it('P1-1: RecipeService returns unmapped_recipe without Rice/Chicken/Paneer guesses', () => {
    const res = resolveMenuItemRecipe({ id: 'dish-chicken-biryani', name: 'Chicken Biryani' }, []);
    assert.equal(res.status, 'unmapped_recipe');

    const inv = computeInventoryForecastFromRecipes(
      [
        { id: 'dish-1', name: 'Chicken Biryani', category: 'Rice', price: 250, isActive: true } as any,
        { id: 'dish-2', name: 'Dal Tadka', category: 'Curry', price: 180, isActive: true } as any,
      ],
      [
        {
          id: 'r-2',
          menuItemId: 'dish-2',
          ingredients: [{ ingredient: 'Toor Dal', quantity: 100, unit: 'grams' }],
        } as any,
      ],
      { expectedOrders: 10 }
    );

    assert.equal(inv.mappedDishCount, 1);
    assert.equal(inv.unmappedDishes.length, 1);
    assert.equal(inv.unmappedDishes[0].dishId, 'dish-1');
    assert.equal(inv.requirements.length, 1);
    assert.equal(inv.requirements[0].ingredient, 'Toor Dal');
  });

  it('P1-2: Excludes rejected orders from customer counts and spend', () => {
    const now = new Date();
    const summary = summarizeCustomerSegmentsFromOrders([
      {
        id: 'accepted-order',
        userId: 'customer-a',
        status: 'DELIVERED',
        totalAmount: 400,
        createdAt: now.toISOString(),
      },
      {
        id: 'rejected-order',
        userId: 'customer-a',
        status: 'REJECTED',
        totalAmount: 9000,
        createdAt: now.toISOString(),
      },
    ] as any, now);

    assert.equal(summary.total, 1);
    assert.equal(summary.newCustomers, 1);
    assert.equal(summary.vipCustomers, 0, 'Rejected spend must not promote a customer to VIP');
  });

  it('P1-2: Does not merge guest orders by display name; stable phone still links them', () => {
    const now = new Date();
    const unlinkedGuests = summarizeCustomerSegmentsFromOrders([
      {
        id: 'guest-order-1',
        customerDetails: { name: 'Rahul Sharma' },
        status: 'DELIVERED',
        totalAmount: 3000,
        createdAt: now.toISOString(),
      },
      {
        id: 'guest-order-2',
        customerDetails: { name: 'Rahul Sharma' },
        status: 'DELIVERED',
        totalAmount: 3000,
        createdAt: now.toISOString(),
      },
    ] as any, now);

    assert.equal(unlinkedGuests.total, 0, 'Same display name is not a customer identity');
    assert.equal(unlinkedGuests.vipCustomers, 0);
    assert.equal(unlinkedGuests.repeatCustomers, 0);

    const phoneLinkedGuests = summarizeCustomerSegmentsFromOrders([
      {
        id: 'phone-order-1',
        customerDetails: { name: 'Rahul Sharma', phone: '+91 98765 43210' },
        status: 'DELIVERED',
        totalAmount: 200,
        createdAt: now.toISOString(),
      },
      {
        id: 'phone-order-2',
        customerDetails: { name: 'Rahul Sharma', phone: '9876543210' },
        status: 'DELIVERED',
        totalAmount: 200,
        createdAt: now.toISOString(),
      },
    ] as any, now);

    assert.equal(phoneLinkedGuests.total, 1, 'A normalized stable phone identifier may link guest orders');
    assert.equal(phoneLinkedGuests.repeatCustomers, 1);
  });

  it('P1-2: CustomerIntelligenceService processes >80 orders without truncation and computes real growth', () => {
    const now = new Date();
    const fortyDaysAgo = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000);
    const orders: any[] = [];
    // 100 recent orders across 100 unique customers + 20 older VIP orders
    for (let i = 0; i < 100; i++) {
      orders.push({
        id: `new-${i}`,
        userId: `u-${i}`,
        status: 'DELIVERED',
        totalAmount: i < 10 ? 6000 : 200,
        createdAt: now.toISOString(),
      });
    }
    for (let i = 0; i < 20; i++) {
      orders.push({
        id: `old-${i}`,
        userId: `old-u-${i}`,
        status: 'DELIVERED',
        totalAmount: 5500,
        createdAt: fortyDaysAgo.toISOString(),
      });
    }

    const summary = summarizeCustomerSegmentsFromOrders(orders, now);
    assert.equal(summary.total, 120, 'Must not cap at 80 orders');
    assert.equal(summary.vipCustomers, 10);
    assert.notEqual(summary.trends.vipGrowth, 5);
  });
});
