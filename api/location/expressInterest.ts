import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { isValidLatLng } from '../../backend-lib/location/googleMapsConfig.js';
import {
  enforceLocationRateLimit,
  getClientIp,
  resolveAuthenticatedUid,
} from '../../backend-lib/location/locationSecurity.js';

export function buildExpressInterestId(
  identityKey: string,
  lat: number,
  lng: number,
): string {
  return createHash('sha256')
    .update(`${identityKey}:${lat.toFixed(3)}:${lng.toFixed(3)}`)
    .digest('hex')
    .slice(0, 24);
}

export async function handleLocationExpressInterest(
  req: Request,
  res: Response,
  db?: Firestore,
): Promise<void> {
  if (!enforceLocationRateLimit(req, res, 'express_interest', 5, 10 * 60_000)) {
    return;
  }

  try {
    const body = (req.body ?? {}) as {
      lat?: number;
      lng?: number;
      city?: string;
      area?: string;
      pincode?: string;
      email?: string;
      phone?: string;
      kitchenId?: string;
      consent?: boolean;
      notificationConsent?: boolean;
    };

    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!isValidLatLng(lat, lng)) {
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_COORDINATES', message: 'Valid lat and lng are required', retryable: false },
      });
      return;
    }

    const explicitConsent = body.consent === true || body.notificationConsent === true;
    if (!explicitConsent) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'CONSENT_REQUIRED',
          message: 'Explicit notification consent is required.',
          retryable: false,
        },
      });
      return;
    }

    const customerUid = await resolveAuthenticatedUid(req);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 150) : null;
    const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 24) : null;
    const identityKey = customerUid || email || phone || getClientIp(req);
    const leadId = buildExpressInterestId(identityKey, lat, lng);
    const nowIso = new Date().toISOString();

    const record = {
      leadId,
      customerUid: customerUid ?? null,
      coordinates: { lat, lng },
      city: typeof body.city === 'string' ? body.city.trim().slice(0, 100) : '',
      area: typeof body.area === 'string' ? body.area.trim().slice(0, 150) : '',
      pincode: typeof body.pincode === 'string' ? body.pincode.trim().slice(0, 12) : '',
      kitchenId: typeof body.kitchenId === 'string' ? body.kitchenId.trim().slice(0, 100) : null,
      email,
      phone,
      notificationConsent: true,
      consentCapturedAt: nowIso,
      status: 'coming_soon_waitlist',
      updatedAt: nowIso,
    };

    if (db) {
      await db.collection('area_interest_leads').doc(leadId).set(record, { merge: true });
    }

    res.json({
      ok: true,
      value: {
        recorded: true,
        idempotent: true,
        comingSoon: true,
        leadId,
        customerAssociated: Boolean(customerUid),
        message: 'Thank you! We are coming soon to your area and will notify you once a kitchen launches nearby.',
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to record express interest';
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
  }
}
