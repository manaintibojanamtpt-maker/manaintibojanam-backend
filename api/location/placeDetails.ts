import type { Request, Response } from 'express';
import { getPlaceDetailsUnified } from '../../backend-lib/location/locationIntelligenceService.js';

export async function handleLocationPlaceDetails(req: Request, res: Response): Promise<void> {
  try {
    const placeId = String(req.query.placeId ?? '').trim();
    if (!placeId) {
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_PLACE_ID', message: 'placeId is required', retryable: false },
      });
      return;
    }
    const sessionToken = typeof req.query.sessionToken === 'string' ? req.query.sessionToken : undefined;
    const value = await getPlaceDetailsUnified({ placeId, sessionToken });
    res.json({ ok: true, value });
  } catch (error: unknown) {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    const message = error instanceof Error ? error.message : 'Place details lookup failed';
    res.status(status).json({
      ok: false,
      error: { code: 'PLACE_DETAILS_UNAVAILABLE', message, retryable: status >= 500 },
    });
  }
}
