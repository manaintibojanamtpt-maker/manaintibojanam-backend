import { SimulationResult } from '../types';

/**
 * Scenario Simulation Service (Phase 0 P0-4).
 * Unverified what-if lift projections and artificial 600ms delays are disabled
 * until validated prediction models exist.
 */
export const simulateScenario = async (
  _tenantId: string,
  actionType: 'discount' | 'ad_spend' | 'vip_campaign' | 'promo',
  _value?: number
): Promise<SimulationResult> => {
  const actionLabels: Record<typeof actionType, string> = {
    discount: 'Discount Campaign',
    ad_spend: 'Ad Spend Increase',
    vip_campaign: 'VIP Reactivation',
    promo: 'Best Seller Promotion',
  };

  return {
    action: actionLabels[actionType] || 'Scenario Simulation',
    status: 'disabled_unverified',
    reason: 'Scenario projections are disabled until validated historical elasticity models exist.',
    expectedOrderLift: null,
    expectedRevenueLift: null,
    expectedRepeatLift: null,
  };
};
