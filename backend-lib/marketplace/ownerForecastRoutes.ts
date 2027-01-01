import type { Express, Request, Response } from 'express';

export interface OwnerForecastRouteOptions {
  db: FirebaseFirestore.Firestore;
  verifyFirebaseToken: (token: string) => Promise<{ uid: string; admin?: boolean }>;
  getTenantMemberships: (uid: string) => Promise<Array<{ tenantId: string; role?: string }>>;
}

/**
 * Backend-controlled persistence & authenticated tenant-scoped reads for
 * `tenant_forecasts` and `tenant_forecast_accuracy` (Phase 0 P2-2).
 */
export function registerOwnerForecastRoutes(app: Express, options: OwnerForecastRouteOptions) {
  const authorizeTenant = async (req: Request, res: Response, tenantId: string) => {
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
      const allowed = memberships.some((m) => m.tenantId === tenantId);
      if (!allowed) {
        res.status(403).json({ ok: false, error: 'Forbidden: Tenant access denied' });
        return null;
      }
      return user;
    } catch {
      res.status(401).json({ ok: false, error: 'Unauthorized: Invalid token' });
      return null;
    }
  };

  app.get('/api/owner/forecasts/:tenantId/latest', async (req: Request, res: Response) => {
    const { tenantId } = req.params;
    const targetDate = typeof req.query.targetDate === 'string' ? req.query.targetDate : '';
    if (!tenantId || !targetDate) {
      return res.status(400).json({ ok: false, error: 'tenantId and targetDate are required' });
    }

    const user = await authorizeTenant(req, res, tenantId);
    if (!user) return;

    try {
      const docId = `${tenantId}_daily_${targetDate}`;
      const snap = await options.db.collection('tenant_forecasts').doc(docId).get();
      if (!snap.exists) {
        return res.json({ ok: true, forecast: null });
      }
      return res.json({ ok: true, forecast: { id: snap.id, ...snap.data() } });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to read forecast' });
    }
  });

  app.post('/api/owner/forecasts/:tenantId/daily', async (req: Request, res: Response) => {
    const { tenantId } = req.params;
    const forecast = req.body?.forecast;
    if (!tenantId || !forecast || typeof forecast.targetDate !== 'string') {
      return res.status(400).json({ ok: false, error: 'Valid tenantId and forecast.targetDate required' });
    }

    const user = await authorizeTenant(req, res, tenantId);
    if (!user) return;

    try {
      const docId = `${tenantId}_daily_${forecast.targetDate}`;
      const payload = {
        ...forecast,
        tenantId,
        persistedByUid: user.uid,
        updatedAt: new Date().toISOString(),
      };
      await options.db.collection('tenant_forecasts').doc(docId).set(payload, { merge: true });
      return res.json({ ok: true, id: docId });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to persist forecast' });
    }
  });
}
