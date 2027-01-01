import { collection, query, where, getDocs } from 'firebase/firestore';
import { ForecastAccuracy } from '../types';
import { ownerApiRequest } from '../lib/ownerProvisioning';

const getDbLazy = async () => {
  const { getDb } = await import('../lib/firebase-db');
  return getDb();
};

/**
 * Calculates and persists accuracy on the backend. The Admin SDK loads both
 * forecast and actual order data; client input cannot forge the accuracy values.
 */
export const calculateDailyAccuracy = async (
  tenantId: string,
  dateStr: string
): Promise<ForecastAccuracy | null> => {
  if (!tenantId || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;

  try {
    const response = await ownerApiRequest<{ ok: boolean; accuracy: ForecastAccuracy | null }>(
      'POST',
      '/api/owner/forecasts/' + encodeURIComponent(tenantId) + '/accuracy/' + encodeURIComponent(dateStr),
      {}
    );
    return response.accuracy ?? null;
  } catch (error) {
    const status = error && typeof error === 'object' ? (error as { status?: number }).status : undefined;
    if (status !== 404) {
      console.error('Error calculating forecast accuracy through owner API:', error);
    }
    return null;
  }
};

/**
 * Reads recent tenant-scoped accuracy records written by the backend.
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
