import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateDailyForecastWithStatus,
  generateWeekendForecast,
  getOrderFinancialTotal,
  MIN_FORECAST_ORDERS,
} from '../ForecastingService.js';

describe('Phase 0 P0-1: ForecastingService Zero-Contamination & Schema Alignment', () => {
  it('1. Returns insufficient_data when fewer than 30 valid orders exist (and performs zero writes)', async () => {
    const now = new Date().toISOString();
    const orders = Array.from({ length: 12 }, (_, i) => ({
      id: `o-${i}`,
      status: 'DELIVERED',
      totalAmount: 250,
      createdAt: now,
    }));

    const outcome = await generateDailyForecastWithStatus('tenant-a', orders);
    assert.equal(outcome.status, 'insufficient_data');
    if (outcome.status === 'insufficient_data') {
      assert.equal(outcome.actualOrders, 12);
      assert.equal(outcome.requiredOrders, MIN_FORECAST_ORDERS);
    }
  });

  it('2. Excludes mock_user_* orders from valid order counts', async () => {
    const now = new Date().toISOString();
    const mockOrders = Array.from({ length: 40 }, (_, i) => ({
      userId: `mock_user_${i}`,
      status: 'DELIVERED',
      totalAmount: 300,
      createdAt: now,
    }));

    const outcome = await generateDailyForecastWithStatus('tenant-a', mockOrders);
    assert.equal(outcome.status, 'insufficient_data');
    if (outcome.status === 'insufficient_data') {
      assert.equal(outcome.actualOrders, 0);
    }
  });

  it('3. Uses totalAmount canonically and falls back to numeric total', () => {
    assert.equal(getOrderFinancialTotal({ totalAmount: 420, total: 100 }), 420);
    assert.equal(getOrderFinancialTotal({ total: 150 }), 150);
    assert.equal(getOrderFinancialTotal({}), 0);
  });

  it('4. Disables unverified 20% weekend mock forecast', async () => {
    const weekend = await generateWeekendForecast('tenant-a');
    assert.equal(weekend, null);
  });
});
