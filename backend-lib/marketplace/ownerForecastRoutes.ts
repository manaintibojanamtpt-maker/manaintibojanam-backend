import type { Express, Request, Response } from 'express';

export interface OwnerForecastRouteOptions {
  db: FirebaseFirestore.Firestore;
  verifyFirebaseToken: (token: string) => Promise<{ uid: string; admin?: boolean }>;
  getTenantMemberships: (uid: string) => Promise<Array<{ tenantId: string; role?: string }>>;
}

type ForecastAccess = 'read' | 'write';
const FORECAST_WRITER_ROLES = new Set(['owner', 'admin', 'superadmin', 'manager', 'tenant_owner', 'restaurant_owner']);

function isDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function resolveOrderDate(value: any): Date | null {
  if (!value) return null;
  const parsed = typeof value?.toDate === 'function' ? value.toDate() : new Date(value);
  return parsed instanceof Date && !Number.isNaN(parsed.getTime()) ? parsed : null;
}

function isCompletedOrder(order: Record<string, any>): boolean {
  const status = typeof order.status === 'string' ? order.status.toUpperCase() : '';
  return (status === 'DELIVERED' || status === 'COMPLETED') &&
    !(typeof order.userId === 'string' && order.userId.startsWith('mock_user_'));
}

/**
 * Backend-controlled persistence and authenticated tenant-scoped reads for
 * tenant forecasts and forecast accuracy. Writes require tenant owner/admin.
 */
export function registerOwnerForecastRoutes(app: Express, options: OwnerForecastRouteOptions) {
  const authorizeTenant = async (
    req: Request,
    res: Response,
    tenantId: string,
    access: ForecastAccess = 'read'
  ) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ ok: false, error: 'Unauthorized: Bearer token required' });
      return null;
    }

    try {
      const token = authHeader.slice('Bearer '.length).trim();
      const user = await options.verifyFirebaseToken(token);
      if (user.admin === true) return user;

      const memberships = await options.getTenantMemberships(user.uid);
      const membership = memberships.find((item) => item.tenantId === tenantId);
      if (!membership) {
        res.status(403).json({ ok: false, error: 'Forbidden: Tenant access denied' });
        return null;
      }

      if (access === 'write' && !FORECAST_WRITER_ROLES.has((membership.role || '').toLowerCase())) {
        res.status(403).json({ ok: false, error: 'Forbidden: Tenant owner or admin role required' });
        return null;
      }

      return user;
    } catch {
      res.status(401).json({ ok: false, error: 'Unauthorized: Invalid token' });
      return null;
    }
  };

  app.get('/api/owner/forecasts/:tenantId/latest', async (req: Request, res: Response) => {
    const tenantId = req.params.tenantId;
    const targetDate = typeof req.query.targetDate === 'string' ? req.query.targetDate : '';
    if (!tenantId || !isDateOnly(targetDate)) {
      return res.status(400).json({ ok: false, error: 'Valid tenantId and YYYY-MM-DD targetDate are required' });
    }

    const user = await authorizeTenant(req, res, tenantId, 'read');
    if (!user) return;

    try {
      const docId = tenantId + '_daily_' + targetDate;
      const snap = await options.db.collection('tenant_forecasts').doc(docId).get();
      if (!snap.exists) return res.json({ ok: true, forecast: null });
      return res.json({ ok: true, forecast: { id: snap.id, ...snap.data() } });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to read forecast' });
    }
  });

  app.post('/api/owner/forecasts/:tenantId/daily', async (req: Request, res: Response) => {
    const tenantId = req.params.tenantId;
    const forecast = req.body?.forecast;
    if (!tenantId || !forecast || !isDateOnly(forecast.targetDate) ||
        typeof forecast.expectedOrders !== 'number' || !Number.isFinite(forecast.expectedOrders) ||
        forecast.expectedOrders < 0) {
      return res.status(400).json({ ok: false, error: 'Valid tenantId, forecast.targetDate and non-negative forecast.expectedOrders are required' });
    }

    const user = await authorizeTenant(req, res, tenantId, 'write');
    if (!user) return;

    try {
      const docId = tenantId + '_daily_' + forecast.targetDate;
      const payload = {
        ...forecast,
        tenantId,
        type: 'daily',
        persistedByUid: user.uid,
        updatedAt: new Date().toISOString(),
      };
      await options.db.collection('tenant_forecasts').doc(docId).set(payload, { merge: true });
      return res.json({ ok: true, id: docId });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to persist forecast' });
    }
  });

  app.post('/api/owner/forecasts/:tenantId/accuracy/:date', async (req: Request, res: Response) => {
    const tenantId = req.params.tenantId;
    const date = req.params.date;
    if (!tenantId || !isDateOnly(date)) {
      return res.status(400).json({ ok: false, error: 'Valid tenantId and YYYY-MM-DD date are required' });
    }

    const user = await authorizeTenant(req, res, tenantId, 'write');
    if (!user) return;

    try {
      const forecastId = tenantId + '_daily_' + date;
      const forecastSnap = await options.db.collection('tenant_forecasts').doc(forecastId).get();
      if (!forecastSnap.exists) {
        return res.status(404).json({ ok: false, error: 'Forecast not found for the requested date' });
      }

      const forecast = forecastSnap.data() || {};
      const expectedOrders = forecast.expectedOrders;
      if (typeof expectedOrders !== 'number' || !Number.isFinite(expectedOrders) || expectedOrders < 0) {
        return res.status(422).json({ ok: false, error: 'Stored forecast has an invalid expectedOrders value' });
      }

      // Use a deterministic UTC calendar-day window for both the forecast and actual orders.
      const start = new Date(date + 'T00:00:00.000Z');
      const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      const ordersSnap = await options.db.collection('orders')
        .where('tenantId', '==', tenantId)
        .where('createdAt', '>=', start)
        .where('createdAt', '<', end)
        .get();
      const actualOrders = ordersSnap.docs.filter((document: any) => {
        const order = document.data() || {};
        if (!isCompletedOrder(order)) return false;
        const createdAt = resolveOrderDate(order.createdAt);
        return createdAt !== null && createdAt >= start && createdAt < end;
      }).length;

      const predictionError = Math.abs(actualOrders - expectedOrders);
      const variancePercent = expectedOrders > 0
        ? ((actualOrders - expectedOrders) / expectedOrders) * 100
        : actualOrders > 0 ? 100 : 0;
      const accuracyPercent = expectedOrders > 0
        ? Math.max(0, 100 - (predictionError / expectedOrders) * 100)
        : actualOrders === 0 ? 100 : 0;

      const accuracy = {
        tenantId,
        date,
        expectedOrders,
        actualOrders,
        accuracyPercent: Math.round(accuracyPercent * 100) / 100,
        variancePercent: Math.round(variancePercent * 100) / 100,
        predictionError,
        calculatedByUid: user.uid,
        calculatedAt: new Date().toISOString(),
      };

      const accuracyId = tenantId + '_' + date;
      await options.db.collection('tenant_forecast_accuracy').doc(accuracyId).set(accuracy, { merge: true });
      return res.json({ ok: true, accuracy });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to calculate and persist forecast accuracy' });
    }
  });
}
