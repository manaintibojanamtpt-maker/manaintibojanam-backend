import type { Request, Response } from 'express';
import { getLocationUsageReport } from '../../backend-lib/location/usageTracker.js';

export function handleLocationUsage(_req: Request, res: Response): void {
  res.json({ ok: true, value: getLocationUsageReport() });
}
