import { collection, query, where, getDocs, limit, startAfter, type QueryDocumentSnapshot } from 'firebase/firestore';
import { Order } from '../types';
import {
  classifyCustomer,
  CustomerSegmentSummary,
} from './customerSegmentLogic';

export type { CustomerSegment, CustomerSegmentSummary } from './customerSegmentLogic';
export { classifyCustomer, generateCampaign } from './customerSegmentLogic';

const getDbLazy = async () => {
  const { getDb } = await import('../lib/firebase-db');
  return getDb();
};

const getOrderTotal = (order: any): number => {
  if (typeof order?.totalAmount === 'number' && Number.isFinite(order.totalAmount)) {
    return order.totalAmount;
  }
  if (typeof order?.total === 'number' && Number.isFinite(order.total)) {
    return order.total;
  }
  return 0;
};

const getOrderDate = (order: any): Date | null => {
  const raw = order?.createdAt;
  if (!raw) return null;
  const d = raw?.toDate ? raw.toDate() : new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
};

const resolveCustomerKey = (order: any): string | null => {
  if (typeof order?.userId === 'string' && order.userId.trim()) {
    if (order.userId.startsWith('mock_user_')) return null;
    return `uid:${order.userId.trim()}`;
  }
  const phoneRaw = order?.customerPhone || order?.customerDetails?.phone;
  if (typeof phoneRaw === 'string') {
    const digits = phoneRaw.replace(/\D/g, '').slice(-10);
    if (digits.length >= 10) return `phone:${digits}`;
  }
  // A display name is not a stable identifier: unrelated guest customers
  // may share it. Leave unlinked orders out of customer-level aggregation.
  return null;
};

const buildSegmentSnapshot = (orders: Order[], referenceDate: Date) => {
  const customerMap = new Map<string, { count: number; spend: number; lastOrder: Date }>();

  orders.forEach((order) => {
    const status = String(order?.status || '').toUpperCase();
    if (status.includes('CANCEL') || status.includes('REJECT') || status === 'DRAFT') return;
    const key = resolveCustomerKey(order);
    const createdAt = getOrderDate(order);
    if (!key || !createdAt || createdAt > referenceDate) return;

    const current = customerMap.get(key) || { count: 0, spend: 0, lastOrder: createdAt };
    current.count += 1;
    current.spend += getOrderTotal(order);
    if (createdAt > current.lastOrder) current.lastOrder = createdAt;
    customerMap.set(key, current);
  });

  const summary: CustomerSegmentSummary = {
    total: customerMap.size,
    newCustomers: 0,
    repeatCustomers: 0,
    vipCustomers: 0,
    atRiskCustomers: 0,
    churnedCustomers: 0,
    inactive: 0,
    vip: 0,
    trends: { vipGrowth: 0, atRiskGrowth: 0 },
  };

  customerMap.forEach((stats) => {
    const segment = classifyCustomer(stats.count, stats.spend, stats.lastOrder, referenceDate);
    if (segment === 'New') summary.newCustomers += 1;
    else if (segment === 'Repeat') summary.repeatCustomers += 1;
    else if (segment === 'VIP') summary.vipCustomers += 1;
    else if (segment === 'At Risk') summary.atRiskCustomers += 1;
    else if (segment === 'Churned') summary.churnedCustomers += 1;
  });

  summary.inactive = summary.atRiskCustomers + summary.churnedCustomers;
  summary.vip = summary.vipCustomers;
  return summary;
};

/**
 * Summarizes the supplied verified orders and computes real period-over-period
 * (30-day) VIP & At-Risk growth deltas. The Firestore loader attaches explicit
 * completeness metadata when its bounded pagination reaches the safety cap.
 */
export const summarizeCustomerSegmentsFromOrders = (
  orders: Order[],
  now = new Date()
): CustomerSegmentSummary => {
  const current = buildSegmentSnapshot(orders, now);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const previous = buildSegmentSnapshot(orders, thirtyDaysAgo);

  const calcGrowth = (curr: number, prev: number): number => {
    if (prev <= 0) return curr > 0 ? 100 : 0;
    return Math.round(((curr - prev) / prev) * 100);
  };

  current.trends = {
    vipGrowth: calcGrowth(current.vipCustomers, previous.vipCustomers),
    atRiskGrowth: calcGrowth(current.atRiskCustomers, previous.atRiskCustomers),
  };

  return current;
};

const CUSTOMER_SEGMENT_PAGE_SIZE = 500;
const CUSTOMER_SEGMENT_MAX_PAGES = 10;

export const getCustomerSegments = async (tenantId: string): Promise<CustomerSegmentSummary | null> => {
  if (!tenantId) return null;
  try {
    const db = await getDbLazy();
    const orders: Order[] = [];
    let lastDoc: QueryDocumentSnapshot | null = null;
    let hasMoreOrders = false;

    for (let page = 0; page < CUSTOMER_SEGMENT_MAX_PAGES; page++) {
      const q = lastDoc
        ? query(
            collection(db, 'orders'),
            where('tenantId', '==', tenantId),
            startAfter(lastDoc),
            limit(CUSTOMER_SEGMENT_PAGE_SIZE)
          )
        : query(
            collection(db, 'orders'),
            where('tenantId', '==', tenantId),
            limit(CUSTOMER_SEGMENT_PAGE_SIZE)
          );

      const snap = await getDocs(q);
      if (snap.empty) break;

      snap.docs.forEach((d) => {
        orders.push({ id: d.id, ...d.data() } as Order);
      });

      if (snap.docs.length < CUSTOMER_SEGMENT_PAGE_SIZE) break;
      lastDoc = snap.docs[snap.docs.length - 1];

      if (page === CUSTOMER_SEGMENT_MAX_PAGES - 1) {
        // One-document probe distinguishes an exactly-5,000-order tenant from
        // a truncated sample without performing another full page read.
        const nextPageProbe = await getDocs(query(
          collection(db, 'orders'),
          where('tenantId', '==', tenantId),
          startAfter(lastDoc),
          limit(1)
        ));
        hasMoreOrders = !nextPageProbe.empty;
      }
    }

    const summary = summarizeCustomerSegmentsFromOrders(orders);
    return {
      ...summary,
      isPartial: hasMoreOrders,
      sampledOrderCount: orders.length,
    };
  } catch (error) {
    console.error('Error fetching customer segments:', error);
    return null;
  }
};

export const getCustomerSegmentsSummary = getCustomerSegments;
