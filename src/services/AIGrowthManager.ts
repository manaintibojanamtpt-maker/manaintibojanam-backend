import { Tenant, Order } from '../types';
import { TenantAnalytics } from './AnalyticsService';
import { CustomerSegmentSummary } from './CustomerIntelligenceService';

export interface GrowthRecommendation {
  id: string;
  type: 'Risk' | 'Recovery' | 'Opportunity';
  category: 'Customer' | 'Inventory' | 'Delivery' | 'Menu';
  message: string;
  actionTitle: string;
  actionLabel: string;
  actionRoute: string;
  actionPayload?: Record<string, unknown>;
  potentialRecovery: number | null;
  priority: 'high' | 'medium' | 'low';
  confidenceScore: number | null;
  source: 'historical_rule_based';
  dataWindowDays: number;
  evidenceCount: number;
}

export interface AIGrowthSnapshot {
  dailyFocus: string;
  projectedMonthlyRevenue: number | null;
  status: 'historical_only' | 'insufficient_data';
  recommendations: GrowthRecommendation[];
  generatedAt: string;
}

/**
 * Generates deterministic, evidence-backed operational recommendations from verified
 * historical tenant orders and customer segments.
 * Unverified recovery projections and arbitrary confidence scores are disabled (Phase 0 P0-4).
 */
export const generateDailyGrowthSnapshot = (
  tenant: Tenant | null,
  analytics: TenantAnalytics | null | undefined,
  segments: CustomerSegmentSummary | null,
  recentOrders: Order[]
): AIGrowthSnapshot => {
  const recommendations: GrowthRecommendation[] = [];

  if (!tenant) {
    return {
      dailyFocus: 'Complete store setup to enable historical reporting.',
      projectedMonthlyRevenue: null,
      status: 'insufficient_data',
      recommendations: [],
      generatedAt: new Date().toISOString(),
    };
  }

  const realOrders = (recentOrders || []).filter(
    (o: any) => !(typeof o?.userId === 'string' && o.userId.startsWith('mock_user_'))
  );

  let dailyFocus = 'Historical operational reporting active.';

  if (realOrders.length === 0) {
    dailyFocus = 'No verified order history yet. Share your storefront link to collect real order data.';
    recommendations.push({
      id: 'rec-first-orders',
      type: 'Opportunity',
      category: 'Customer',
      actionTitle: 'Open Marketing',
      message: 'No completed orders recorded yet. Once real orders arrive, historical retention and repeat-rate insights will appear here.',
      potentialRecovery: null,
      actionLabel: 'Open Marketing',
      actionRoute: '/owner/marketing',
      priority: 'high',
      confidenceScore: null,
      source: 'historical_rule_based',
      dataWindowDays: 30,
      evidenceCount: 0,
    });
  } else if (segments && segments.atRiskCustomers > 0) {
    dailyFocus = `${segments.atRiskCustomers} at-risk customer(s) have not ordered in 15-30 days.`;
    recommendations.push({
      id: 'rec-inactive',
      type: 'Recovery',
      category: 'Customer',
      actionTitle: 'Open Customer CRM',
      message: `Verified order history shows ${segments.atRiskCustomers} customer(s) inactive for 15-30 days.`,
      actionPayload: { campaignType: 'recovery_inactive' },
      potentialRecovery: null,
      actionLabel: 'Open Customer CRM',
      actionRoute: '/owner/customers',
      priority: 'high',
      confidenceScore: null,
      source: 'historical_rule_based',
      dataWindowDays: 30,
      evidenceCount: segments.atRiskCustomers,
    });
  }

  if (segments && segments.vipCustomers > 0) {
    recommendations.push({
      id: 'rec-vip',
      type: 'Opportunity',
      category: 'Customer',
      actionTitle: 'Create VIP Offer',
      message: `Verified history identifies ${segments.vipCustomers} VIP customer(s) meeting the ₹5,000 spend threshold.`,
      actionPayload: { campaignType: 'vip_high_value' },
      potentialRecovery: null,
      actionLabel: 'Create VIP Offer',
      actionRoute: '/owner/marketing',
      priority: 'medium',
      confidenceScore: null,
      source: 'historical_rule_based',
      dataWindowDays: 90,
      evidenceCount: segments.vipCustomers,
    });
  }

  const currentRevenue = analytics?.currentMonth?.revenue;
  return {
    dailyFocus,
    projectedMonthlyRevenue: typeof currentRevenue === 'number' ? currentRevenue : null,
    status: realOrders.length > 0 ? 'historical_only' : 'insufficient_data',
    recommendations: recommendations.slice(0, 3),
    generatedAt: new Date().toISOString(),
  };
};
