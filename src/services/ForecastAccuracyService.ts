import { collection, query, where, getDocs, doc, getDoc } from 'firebase/firestore';
import { ForecastAccuracy, Forecast } from '../types';

const getDbLazy = async () => {
  const { getDb } = await import('../lib/firebase-db');
  return getDb();
};

/**
 * Compares predicted vs actuals to track accuracy (read-only on client).
 * Persistence to `tenant_forecast_accuracy` and `tenant_forecasts` is backend-controlled via Admin SDK.
 */
export const calculateDailyAccuracy = async (tenantId: string, dateStr: string): Promise<ForecastAccuracy | null> => {
  if (!tenantId || !dateStr) return null;

  try {
    const db = await getDbLazy();

    const forecastRef = doc(db, 'tenant_forecasts', `${tenantId}_daily_${dateStr}`);
    const forecastSnap = await getDoc(forecastRef);

    if (!forecastSnap.exists()) return null;

    const forecast = forecastSnap.data() as Forecast;

    const targetDateObj = new Date(dateStr);
    const nextDay = new Date(targetDateObj);
    nextDay.setDate(nextDay.getDate() + 1);

    const ordersQuery = query(
      collection(db, 'orders'),
      where('tenantId', '==', tenantId)
    );

    const ordersSnap = await getDocs(ordersQuery);
    const actualOrders = ordersSnap.docs
      .map((d) => d.data())
      .filter((o) => {
        const status = typeof o?.status === 'string' ? o.status.toUpperCase() : '';
        if (status !== 'DELIVERED' && status !== 'COMPLETED') return false;
        if (typeof o?.userId === 'string' && o.userId.startsWith('mock_user_')) return false;
        const created = o?.createdAt?.toDate ? o.createdAt.toDate() : new Date(o?.createdAt);
        return !Number.isNaN(created.getTime()) && created >= targetDateObj && created < nextDay;
      }).length;

    const expected = forecast.expectedOrders || 1;
    const errorAbs = Math.abs(actualOrders - expected);
    const variancePercent = Math.round(((actualOrders - expected) / expected) * 100);
    const errorPercent = Math.round((errorAbs / expected) * 100);

    let accuracyPercent = 100 - errorPercent;
    if (accuracyPercent < 0) accuracyPercent = 0;

    return {
      date: dateStr,
      accuracyPercent,
      variancePercent,
      predictionError: errorAbs,
    };
  } catch (error) {
    console.error('Error calculating forecast accuracy:', error);
    return null;
  }
};

/**
 * Returns a learning dampener multiplier based on historical tenant-scoped accuracy.
 */
export const getLearningDampener = async (tenantId: string): Promise<number> => {
  if (!tenantId) return 1.0;
  try {
    const db = await getDbLazy();

    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const dateStr = sevenDaysAgo.toISOString().split('T')[0];

    const q = query(
      collection(db, 'tenant_forecast_accuracy'),
      where('tenantId', '==', tenantId)
    );

    const snap = await getDocs(q);
    if (snap.empty) return 1.0;

    const records = snap.docs
      .map((d) => d.data() as ForecastAccuracy)
      .filter((r) => typeof r.date === 'string' && r.date >= dateStr);

    if (records.length === 0) return 1.0;

    const totalVariance = records.reduce((sum, r) => sum + r.variancePercent, 0);
    const avgVariance = totalVariance / records.length;

    let dampener = 1 + avgVariance / 100;
    if (dampener > 1.15) dampener = 1.15;
    if (dampener < 0.85) dampener = 0.85;

    return Number(dampener.toFixed(2));
  } catch {
    return 1.0;
  }
};
