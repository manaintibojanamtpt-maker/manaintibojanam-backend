import { collection, query, where, getDocs } from 'firebase/firestore';
import { Forecast } from '../types';
import { ownerApiRequest } from '../lib/ownerProvisioning';
import { getLearningDampener } from './ForecastAccuracyService';

const getDbLazy = async () => {
  const { getDb } = await import('../lib/firebase-db');
  return getDb();
};

export const MIN_FORECAST_ORDERS = 30;

export type DailyForecastOutcome =
  | { status: 'ok'; forecast: Forecast; sampleSize: number; dataWindowDays: number }
  | { status: 'insufficient_data'; actualOrders: number; requiredOrders: number; dataWindowDays: number }
  | { status: 'error'; error: string };

/**
 * Canonical order financial total reader.
 * Prefers `totalAmount` (canonical schema) and falls back to legacy `total` only when numeric.
 */
export const getOrderFinancialTotal = (order: Record<string, any>): number => {
  if (typeof order?.totalAmount === 'number' && Number.isFinite(order.totalAmount)) {
    return order.totalAmount;
  }
  if (typeof order?.total === 'number' && Number.isFinite(order.total)) {
    return order.total;
  }
  return 0;
};

const isCompletedOrderStatus = (status: unknown): boolean => {
  if (typeof status !== 'string') return false;
  const upper = status.toUpperCase();
  return upper === 'DELIVERED' || upper === 'COMPLETED';
};

/**
 * Demand Forecasting Engine (Read-Only Client Computation)
 * Forecasts future orders and revenue strictly from verified historical orders.
 * Never writes synthetic orders to Firestore `orders` and never writes to `tenant_forecasts` from the client.
 */
export const generateDailyForecastWithStatus = async (
  tenantId: string,
  injectedOrders?: any[]
): Promise<DailyForecastOutcome> => {
  if (!tenantId) {
    return { status: 'error', error: 'Missing tenantId' };
  }

  const dataWindowDays = 30;

  try {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - dataWindowDays);

    let rawOrders: any[] = [];
    if (Array.isArray(injectedOrders)) {
      rawOrders = injectedOrders;
    } else {
      const db = await getDbLazy();
      const ordersQuery = query(
        collection(db, 'orders'),
        where('tenantId', '==', tenantId)
      );
      const snapshot = await getDocs(ordersQuery);
      rawOrders = snapshot.docs.map((d) => d.data());
    }

    const validOrders = rawOrders
      .filter((o) => isCompletedOrderStatus(o?.status))
      .filter((o) => !(typeof o?.userId === 'string' && o.userId.startsWith('mock_user_')))
      .filter((o) => {
        const d = o?.createdAt?.toDate ? o.createdAt.toDate() : new Date(o?.createdAt);
        return !Number.isNaN(d.getTime()) && d >= thirtyDaysAgo;
      });

    if (validOrders.length < MIN_FORECAST_ORDERS) {
      return {
        status: 'insufficient_data',
        actualOrders: validOrders.length,
        requiredOrders: MIN_FORECAST_ORDERS,
        dataWindowDays,
      };
    }

    const totalOrders = validOrders.length;
    const totalRevenue = validOrders.reduce((sum, o) => sum + getOrderFinancialTotal(o), 0);

    let confidenceScore: 'Low' | 'Medium' | 'High' = 'Low';
    if (totalOrders > 100) confidenceScore = 'High';
    else if (totalOrders >= MIN_FORECAST_ORDERS) confidenceScore = 'Medium';

    const dampener = await getLearningDampener(tenantId);
    const avgDailyOrders = Math.round((totalOrders / dataWindowDays) * dampener);
    const avgAOV = totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;
    const expectedRevenue = avgDailyOrders * avgAOV;

    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const targetDate = tomorrow.toISOString().split('T')[0];

    const forecast: Forecast = {
      tenantId,
      targetDate,
      type: 'daily',
      expectedOrders: avgDailyOrders,
      expectedRevenue,
      expectedAOV: avgAOV,
      confidenceScore,
      reasoning: `Deterministic 30-day historical moving average (${totalOrders} verified orders), adjusted by accuracy coefficient ${dampener}x.`,
      createdAt: new Date().toISOString(),
    };

    return {
      status: 'ok',
      forecast,
      sampleSize: totalOrders,
      dataWindowDays,
    };
  } catch (error: any) {
    console.error('Error generating daily forecast:', error);
    return {
      status: 'error',
      error: error?.message || 'Failed to query historical orders for forecast',
    };
  }
};

export const persistDailyForecastViaBackend = async (
  tenantId: string,
  forecast: Forecast
): Promise<boolean> => {
  if (!tenantId || !forecast) return false;
  try {
    await ownerApiRequest<{ ok: boolean; id: string }>(
      'POST',
      '/api/owner/forecasts/' + encodeURIComponent(tenantId) + '/daily',
      { forecast }
    );
    return true;
  } catch (error) {
    console.error('Failed to persist daily forecast through the owner API:', error);
    return false;
  }
};

export const generateDailyForecast = async (
  tenantId: string,
  injectedOrders?: any[]
): Promise<Forecast | null> => {
  const outcome = await generateDailyForecastWithStatus(tenantId, injectedOrders);
  if (outcome.status !== 'ok') return null;

  // Injected orders are used only by deterministic tests. Production forecasts
  // must be persisted through the authenticated backend Admin SDK route.
  if (Array.isArray(injectedOrders)) return outcome.forecast;

  const persisted = await persistDailyForecastViaBackend(tenantId, outcome.forecast);
  return persisted ? outcome.forecast : null;
};

/**
 * Weekend forecasting is disabled until a validated day-of-week statistical model
 * backed by sufficient weekend sample size is approved (Phase 0 P0-4).
 */
export const generateWeekendForecast = async (_tenantId: string): Promise<Forecast | null> => {
  return null;
};

export const persistDailyForecastViaBackend = async (
  tenantId: string,
  forecast: Forecast,
  idToken: string,
  apiBaseUrl = ''
): Promise<boolean> => {
  if (!tenantId || !forecast || !idToken) return false;
  try {
    const base = apiBaseUrl.replace(/\/$/, '');
    const res = await fetch(`${base}/api/owner/forecasts/${encodeURIComponent(tenantId)}/daily`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ forecast }),
    });
    return res.ok;
  } catch {
    return false;
  }
};

export const getLatestForecast = async (tenantId: string, targetDate: string): Promise<Forecast | null> => {
  if (!tenantId || !targetDate) return null;
  try {
    const response = await ownerApiRequest<{ ok: boolean; forecast: Forecast | null }>(
      'GET',
      '/api/owner/forecasts/' + encodeURIComponent(tenantId) + '/latest?targetDate=' + encodeURIComponent(targetDate)
    );
    return response.forecast ?? null;
  } catch (error) {
    console.error('Failed to load latest forecast through the owner API:', error);
    return null;
  }
};
