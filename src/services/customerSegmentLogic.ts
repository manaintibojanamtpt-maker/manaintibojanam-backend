import { differenceInDays } from 'date-fns';

export type CustomerSegment = 'New' | 'Repeat' | 'VIP' | 'At Risk' | 'Churned';

export interface CustomerSegmentSummary {
  total: number;
  newCustomers: number;
  repeatCustomers: number;
  vipCustomers: number;
  atRiskCustomers: number;
  churnedCustomers: number;
  inactive?: number;
  vip?: number;
  /** True when the query safety cap prevented reading every tenant order. */
  isPartial?: boolean;
  /** Number of order documents actually sampled for this summary. */
  sampledOrderCount?: number;
  trends: {
    vipGrowth: number;
    atRiskGrowth: number;
  };
}

const VIP_SPEND_THRESHOLD = 5000;

export const classifyCustomer = (
  ordersCount: number,
  lifetimeSpend: number,
  lastOrderDate: Date,
  referenceDate: Date = new Date()
): CustomerSegment => {
  const daysSinceLastOrder = differenceInDays(referenceDate, lastOrderDate);

  if (daysSinceLastOrder > 30) return 'Churned';
  if (daysSinceLastOrder > 14) return 'At Risk';
  if (lifetimeSpend >= VIP_SPEND_THRESHOLD) return 'VIP';
  if (ordersCount >= 2) return 'Repeat';
  return 'New';
};

type CampaignKey =
  | 'recovery_inactive'
  | 'win_back_lost'
  | 'loyalty_repeat'
  | 'vip_high_value'
  | 'birthday'
  | 'festival'
  | 'referral';

export const normalizeCampaignAudience = (audience: string): CampaignKey => {
  if (audience.includes('Inactive')) return 'recovery_inactive';
  if (audience.includes('Lost')) return 'win_back_lost';
  if (audience.includes('Repeat')) return 'loyalty_repeat';
  if (audience.includes('Birthday')) return 'birthday';
  if (audience.includes('Festival')) return 'festival';
  if (audience.includes('Referral')) return 'referral';
  if (audience.includes('VIP')) return 'vip_high_value';
  return 'vip_high_value';
};

/**
 * Generates deterministic campaign messaging templates paired strictly with
 * verified segment reach counts. Unverified ROI/confidence projections are disabled (Phase 0 P0-4).
 */
export const generateCampaign = (
  audience: string,
  tenantName: string,
  storeLink = '[STORE_LINK]',
  segments?: CustomerSegmentSummary | null
) => {
  const key = normalizeCampaignAudience(audience);
  const link = storeLink;

  const templates: Record<CampaignKey, {
    couponCode: string;
    whatsappCopy: string;
    smsCopy: string;
    instagramCaption: string;
  }> = {
    recovery_inactive: {
      couponCode: 'MISSYOU10',
      whatsappCopy: `Hi! We noticed you haven't ordered from ${tenantName} recently. We miss serving you!\n\nUse code *MISSYOU10* for 10% OFF your next order.\n\nOrder here: ${link}`,
      smsCopy: `${tenantName}: We miss you! Enjoy 10% OFF with code MISSYOU10. Order: ${link}`,
      instagramCaption: `Missing our regulars at ${tenantName}! Use code MISSYOU10 for 10% OFF today. Link in bio.`,
    },
    win_back_lost: {
      couponCode: 'COMEBACK15',
      whatsappCopy: `It's been a while since your last meal from ${tenantName}. Come back with 15% OFF!\n\nUse code *COMEBACK15* at checkout.\n\nOrder here: ${link}`,
      smsCopy: `${tenantName}: Come back with 15% OFF using COMEBACK15. Order: ${link}`,
      instagramCaption: `Been a while? ${tenantName} wants you back. 15% OFF with COMEBACK15. Link in bio.`,
    },
    loyalty_repeat: {
      couponCode: 'LOYALTY12',
      whatsappCopy: `Thank you for being a loyal ${tenantName} customer! Enjoy 12% OFF your next order as our appreciation.\n\nUse code *LOYALTY12*.\n\nOrder here: ${link}`,
      smsCopy: `${tenantName}: Loyalty reward — 12% OFF with LOYALTY12. Order: ${link}`,
      instagramCaption: `To our regulars at ${tenantName} — thank you! Use LOYALTY12 for 12% OFF. Link in bio.`,
    },
    vip_high_value: {
      couponCode: 'VIPREWARD',
      whatsappCopy: `Hi! You are one of ${tenantName}'s top customers. Enjoy a special reward: ₹100 OFF or a free dessert on us!\n\nUse code *VIPREWARD*.\n\nOrder here: ${link}`,
      smsCopy: `${tenantName} VIP reward: ₹100 OFF with VIPREWARD. Order: ${link}`,
      instagramCaption: `We love our VIPs at ${tenantName}! Use VIPREWARD for an exclusive treat. Link in bio.`,
    },
    birthday: {
      couponCode: 'BDAYTREAT',
      whatsappCopy: `Happy birthday from ${tenantName}! Celebrate with a complimentary dessert or 15% OFF your order.\n\nUse code *BDAYTREAT*.\n\nOrder here: ${link}`,
      smsCopy: `${tenantName}: Happy birthday! Use BDAYTREAT for a special treat. Order: ${link}`,
      instagramCaption: `Birthday month specials at ${tenantName}! Tag a friend and use BDAYTREAT. Link in bio.`,
    },
    festival: {
      couponCode: 'FESTIVAL20',
      whatsappCopy: `Celebrate the season with ${tenantName}! Enjoy 20% OFF our festive menu for 48 hours.\n\nUse code *FESTIVAL20*.\n\nOrder here: ${link}`,
      smsCopy: `${tenantName} Festive Special: 20% OFF with FESTIVAL20. Valid 48hrs! ${link}`,
      instagramCaption: `Festive specials at ${tenantName}! Use FESTIVAL20 for 20% OFF. Link in bio.`,
    },
    referral: {
      couponCode: 'SHARE50',
      whatsappCopy: `Love ${tenantName}? Share the love! Send this to a friend — you both get ₹50 OFF.\n\nShare code: *SHARE50*\n\nOrder here: ${link}`,
      smsCopy: `${tenantName}: Share SHARE50 with a friend. You both get ₹50 OFF! ${link}`,
      instagramCaption: `Share ${tenantName} with a friend! Code SHARE50 gives you both ₹50 OFF. Link in bio.`,
    },
  };

  const template = templates[key];
  const expectedReach: number | null = (() => {
    // A capped or unavailable customer sample cannot support a complete reach
    // figure. Birthday eligibility is not derivable because DOB is not part of
    // the customer segment summary.
    if (!segments || segments.isPartial) return null;
    switch (key) {
      case 'recovery_inactive': return segments.atRiskCustomers + segments.churnedCustomers;
      case 'win_back_lost': return segments.churnedCustomers;
      case 'loyalty_repeat': return segments.repeatCustomers;
      case 'vip_high_value': return segments.vipCustomers;
      case 'birthday': return null;
      default: return segments.total;
    }
  })();
  const reachStatus = segments?.isPartial
    ? 'partial' as const
    : expectedReach === null
      ? 'unavailable' as const
      : 'verified' as const;

  return {
    whatsappCopy: template.whatsappCopy,
    smsCopy: template.smsCopy,
    instagramCaption: template.instagramCaption,
    couponCode: template.couponCode,
    expectedReach,
    reachStatus,
    expectedOrders: null as number | null,
    expectedRevenueLift: null as number | null,
    confidenceScore: null as number | null,
    projectionStatus: 'disabled_unverified' as const,
  };
};
