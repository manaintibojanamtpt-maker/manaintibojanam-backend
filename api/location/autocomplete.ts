import type { Request, Response } from 'express';
import { autocompleteAddressUnified } from '../../backend-lib/location/locationIntelligenceService.js';
import { enforceLocationRateLimit } from '../../backend-lib/location/locationSecurity.js';

export async function handleLocationAutocomplete(req: Request, res: Response): Promise<void> {
  if (!enforceLocationRateLimit(req, res, 'autocomplete', 40, 60_000)) {
    return;
  }
  try {
    const input = String(req.query.q ?? req.query.input ?? '').trim();
    if (input.length < 2) {
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_QUERY', message: 'Query must be at least 2 characters', retryable: false },
      });
      return;
    }

    const sessionToken = typeof req.query.sessionToken === 'string' ? req.query.sessionToken : undefined;
    const lat = req.query.lat !== undefined ? Number(req.query.lat) : undefined;
    const lng = req.query.lng !== undefined ? Number(req.query.lng) : undefined;
    const radiusMeters = req.query.radiusMeters !== undefined ? Number(req.query.radiusMeters) : undefined;
    const country = typeof req.query.country === 'string' ? req.query.country : 'IN';

    const value = await autocompleteAddressUnified({
      input,
      sessionToken,
      lat,
      lng,
      radiusMeters,
      country,
    });
    res.json({ ok: true, value });
  } catch (error: unknown) {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    const message = error instanceof Error ? error.message : 'Autocomplete failed';
    res.status(status).json({
      ok: false,
      error: { code: 'AUTOCOMPLETE_UNAVAILABLE', message, retryable: status >= 500 },
    });
  }
}
