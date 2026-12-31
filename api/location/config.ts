import type { Request, Response } from 'express';
import { getGoogleMapsDiagnostics } from '../../backend-lib/location/googleMapsConfig.js';

export function handleLocationConfig(_req: Request, res: Response): void {
  res.json({ ok: true, value: getGoogleMapsDiagnostics() });
}
