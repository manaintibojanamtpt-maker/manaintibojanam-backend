import type { Request, Response } from 'express';
import {
  computeRouteMatrixUnified,
  computeRouteUnified,
} from '../../backend-lib/location/locationIntelligenceService.js';

export async function handleLocationRoute(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body ?? {}) as {
      origin?: { lat: number; lng: number };
      destination?: { lat: number; lng: number };
      travelMode?: 'TWO_WHEELER' | 'DRIVE';
      trafficAware?: boolean;
      tenantId?: string;
    };
    if (!body.origin || !body.destination) {
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_ROUTE_INPUT', message: 'origin and destination are required', retryable: false },
      });
      return;
    }
    const value = await computeRouteUnified({
      origin: { lat: Number(body.origin.lat), lng: Number(body.origin.lng) },
      destination: { lat: Number(body.destination.lat), lng: Number(body.destination.lng) },
      travelMode: body.travelMode,
      trafficAware: body.trafficAware,
      tenantId: body.tenantId,
    });
    res.json({ ok: true, value });
  } catch (error: unknown) {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    const message = error instanceof Error ? error.message : 'Route calculation failed';
    res.status(status).json({
      ok: false,
      error: { code: 'ROUTE_UNAVAILABLE', message, retryable: status >= 500 },
    });
  }
}

export async function handleLocationRouteMatrix(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body ?? {}) as {
      origin?: { lat: number; lng: number };
      destinations?: Array<{ id?: string; lat: number; lng: number }>;
      travelMode?: 'TWO_WHEELER' | 'DRIVE';
    };
    if (!body.origin || !Array.isArray(body.destinations) || body.destinations.length === 0) {
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_MATRIX_INPUT', message: 'origin and destinations[] are required', retryable: false },
      });
      return;
    }
    const value = await computeRouteMatrixUnified({
      origin: { lat: Number(body.origin.lat), lng: Number(body.origin.lng) },
      destinations: body.destinations.map((d) => ({
        id: d.id,
        lat: Number(d.lat),
        lng: Number(d.lng),
      })),
      travelMode: body.travelMode,
    });
    res.json({ ok: true, value });
  } catch (error: unknown) {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    const message = error instanceof Error ? error.message : 'Route matrix calculation failed';
    res.status(status).json({
      ok: false,
      error: { code: 'ROUTE_MATRIX_UNAVAILABLE', message, retryable: status >= 500 },
    });
  }
}
