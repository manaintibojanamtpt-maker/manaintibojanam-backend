import type { Request, Response } from 'express';
import { requireAuthenticatedLocationCaller } from '../../backend-lib/location/locationSecurity.js';
import { getLocationUsageReport } from '../../backend-lib/location/usageTracker.js';

export async function handleLocationUsage(req: Request, res: Response): Promise<void> {
  const uid = await requireAuthenticatedLocationCaller(req, res);
  if (!uid) return;
  res.json({ ok: true, value: getLocationUsageReport() });
}
