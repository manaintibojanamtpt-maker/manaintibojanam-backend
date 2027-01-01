import { collection, query, where, getDocs } from 'firebase/firestore';

export interface KitchenHealthMetrics {
  completionRate: number | null;
  avgPrepTimeMinutes: number | null;
  avgRating: number | null;
  repeatCustomerRate: number | null;
  cancellationRate: number | null;
  refundRate: number | null;
  sampleSizes?: {
    placedOrders: number;
    timedOrders: number;
    ratings: number;
    uniqueCustomers: number;
    paidOrders: number;
  };
  dataWindowDays?: number;
}

export interface KitchenHealthResult {
  score: number | null;
  trend: 'UP' | 'DOWN' | 'STABLE' | 'UNAVAILABLE';
  suggestions: string[];
  metrics: KitchenHealthMetrics;
  status: 'computed' | 'insufficient_data';
}

const getDbLazy = async () => {
  const { getDb } = await import('../lib/firebase-db');
  return getDb();
};

const toDateSafe = (val: any): Date | null => {
  if (!val) return null;
  const d = val?.toDate ? val.toDate() : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Computes real tenant-specific kitchen health metrics from verified orders.
 * Never substitutes hardcoded defaults when sample thresholds are not met.
 */
export const computeKitchenHealthMetricsFromOrders = (
  rawOrders: any[],
  now = new Date()
): KitchenHealthMetrics => {
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);

  const realOrders = (rawOrders || []).filter(
    (o) => !(typeof o?.userId === 'string' && o.userId.startsWith('mock_user_'))
  );

  const orders30d = realOrders.filter((o) => {
    const d = toDateSafe(o?.createdAt);
    return d !== null && d >= thirtyDaysAgo;
  });

  const placedOrders30d = orders30d.filter((o) => {
    const s = String(o?.status || '').toUpperCase();
    return s && s !== 'DRAFT';
  });

  const delivered30d = placedOrders30d.filter((o) => {
    const s = String(o?.status || '').toUpperCase();
    return s === 'DELIVERED' || s === 'COMPLETED';
  });

  const cancelled30d = placedOrders30d.filter((o) =>
    String(o?.status || '').toUpperCase().includes('CANCEL')
  );

  const completionRate =
    placedOrders30d.length >= 10
      ? Number(((delivered30d.length / placedOrders30d.length) * 100).toFixed(1))
      : null;

  const cancellationRate =
    placedOrders30d.length >= 10
      ? Number(((cancelled30d.length / placedOrders30d.length) * 100).toFixed(1))
      : null;

  const prepDurations: number[] = [];
  for (const o of orders30d) {
    const start = toDateSafe(o?.acceptedAt || o?.preparingAt);
    const end = toDateSafe(o?.readyAt);
    if (start && end && end > start) {
      const mins = (end.getTime() - start.getTime()) / 60000;
      if (mins > 0 && mins <= 240) prepDurations.push(mins);
    }
  }
  const avgPrepTimeMinutes =
    prepDurations.length >= 10
      ? Number((prepDurations.reduce((a, b) => a + b, 0) / prepDurations.length).toFixed(1))
      : null;

  const orders90d = realOrders.filter((o) => {
    const d = toDateSafe(o?.createdAt);
    return d !== null && d >= ninetyDaysAgo;
  });

  const ratings: number[] = [];
  for (const o of orders90d) {
    if (typeof o?.rating === 'number' && o.rating >= 1 && o.rating <= 5) {
      ratings.push(o.rating);
    }
  }
  const avgRating =
    ratings.length >= 5
      ? Number((ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(2))
      : null;

  const customerCounts = new Map<string, number>();
  for (const o of orders90d) {
    const s = String(o?.status || '').toUpperCase();
    if (s !== 'DELIVERED' && s !== 'COMPLETED') continue;
    const key =
      (typeof o?.userId === 'string' && o.userId.trim()) ||
      (typeof o?.customerPhone === 'string' && o.customerPhone.replace(/\D/g, '').slice(-10)) ||
      (typeof o?.customerDetails?.phone === 'string' &&
        o.customerDetails.phone.replace(/\D/g, '').slice(-10)) ||
      '';
    if (!key) continue;
    customerCounts.set(key, (customerCounts.get(key) || 0) + 1);
  }
  const uniqueCustomers = customerCounts.size;
  const repeatCustomers = Array.from(customerCounts.values()).filter((c) => c >= 2).length;
  const repeatCustomerRate =
    uniqueCustomers >= 10
      ? Number(((repeatCustomers / uniqueCustomers) * 100).toFixed(1))
      : null;

  const paidOrders30d = orders30d.filter(
    (o) =>
      String(o?.paymentStatus || '').toUpperCase() === 'PAID' ||
      String(o?.paymentStatus || '').toUpperCase() === 'REFUNDED' ||
      String(o?.refundStatus || '').toUpperCase() === 'REFUNDED'
  );
  const refundedOrders30d = paidOrders30d.filter(
    (o) =>
      String(o?.paymentStatus || '').toUpperCase() === 'REFUNDED' ||
      String(o?.refundStatus || '').toUpperCase() === 'REFUNDED'
  );
  const refundRate =
    paidOrders30d.length >= 10
      ? Number(((refundedOrders30d.length / paidOrders30d.length) * 100).toFixed(1))
      : null;

  return {
    completionRate,
    avgPrepTimeMinutes,
    avgRating,
    repeatCustomerRate,
    cancellationRate,
    refundRate,
    sampleSizes: {
      placedOrders: placedOrders30d.length,
      timedOrders: prepDurations.length,
      ratings: ratings.length,
      uniqueCustomers,
      paidOrders: paidOrders30d.length,
    },
    dataWindowDays: 30,
  };
};

export const calculateKitchenHealth = (metrics: KitchenHealthMetrics): KitchenHealthResult => {
  const suggestions: string[] = [];
  let weightedScore = 0;
  let availableWeight = 0;

  if (metrics.completionRate !== null) {
    availableWeight += 30;
    weightedScore += (metrics.completionRate / 100) * 30;
    if (metrics.completionRate < 95) suggestions.push('Improve order completion rate.');
  }

  if (metrics.avgPrepTimeMinutes !== null) {
    availableWeight += 20;
    let prepScore = 20;
    if (metrics.avgPrepTimeMinutes > 15) {
      prepScore = Math.max(0, 20 - (metrics.avgPrepTimeMinutes - 15) * 0.6);
    }
    weightedScore += prepScore;
    if (metrics.avgPrepTimeMinutes > 25) {
      suggestions.push(`Reduce prep time by ${Math.ceil(metrics.avgPrepTimeMinutes - 20)} minutes.`);
    }
  }

  if (metrics.avgRating !== null) {
    availableWeight += 20;
    weightedScore += (metrics.avgRating / 5) * 20;
    if (metrics.avgRating < 4.2) suggestions.push('Focus on food quality to improve ratings.');
  }

  if (metrics.repeatCustomerRate !== null) {
    availableWeight += 15;
    weightedScore += Math.min(15, (metrics.repeatCustomerRate / 50) * 15);
    if (metrics.repeatCustomerRate < 30) suggestions.push('Improve repeat customer retention.');
  }

  if (metrics.cancellationRate !== null) {
    availableWeight += 10;
    weightedScore += Math.max(0, 10 - metrics.cancellationRate * 2);
    if (metrics.cancellationRate > 3) suggestions.push('Investigate reasons for recent order cancellations.');
  }

  if (metrics.refundRate !== null) {
    availableWeight += 5;
    weightedScore += Math.max(0, 5 - metrics.refundRate * 2);
    if (metrics.refundRate > 2) suggestions.push('Address item accuracy to reduce refund requests.');
  }

  if (availableWeight === 0) {
    return {
      score: null,
      trend: 'UNAVAILABLE',
      suggestions: [],
      metrics,
      status: 'insufficient_data',
    };
  }

  const normalizedScore = Math.round((weightedScore / availableWeight) * 100);
  return {
    score: normalizedScore,
    trend: normalizedScore >= 85 ? 'UP' : normalizedScore >= 70 ? 'STABLE' : 'DOWN',
    suggestions,
    metrics,
    status: 'computed',
  };
};

export const getKitchenHealthScore = async (
  tenantId: string,
  injectedOrders?: any[]
): Promise<KitchenHealthResult | null> => {
  if (!tenantId) return null;
  try {
    let rawOrders: any[];
    if (Array.isArray(injectedOrders)) {
      rawOrders = injectedOrders;
    } else {
      const db = await getDbLazy();
      const q = query(collection(db, 'orders'), where('tenantId', '==', tenantId));
      const snap = await getDocs(q);
      rawOrders = snap.docs.map((d) => d.data());
    }

    const metrics = computeKitchenHealthMetricsFromOrders(rawOrders);
    const result = calculateKitchenHealth(metrics);
    return result.status === 'computed' ? result : null;
  } catch (error) {
    console.error('Error computing kitchen health score:', error);
    return null;
  }
};
