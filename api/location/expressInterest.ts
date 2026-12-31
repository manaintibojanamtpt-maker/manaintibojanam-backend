import type { Request, Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { isValidLatLng } from '../../backend-lib/location/googleMapsConfig.js';

export async function handleLocationExpressInterest(
  req: Request,
  res: Response,
  db?: Firestore,
): Promise<void> {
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

    const record = {
      coordinates: { lat, lng },
      city: typeof body.city === 'string' ? body.city.trim().slice(0, 100) : '',
      area: typeof body.area === 'string' ? body.area.trim().slice(0, 150) : '',
      pincode: typeof body.pincode === 'string' ? body.pincode.trim().slice(0, 12) : '',
      kitchenId: typeof body.kitchenId === 'string' ? body.kitchenId.trim().slice(0, 100) : null,
      email: typeof body.email === 'string' ? body.email.trim().slice(0, 150) : null,
      phone: typeof body.phone === 'string' ? body.phone.trim().slice(0, 24) : null,
      status: 'coming_soon_waitlist',
      createdAt: new Date().toISOString(),
    };

    let leadId: string | null = null;
    if (db) {
      const ref = await db.collection('area_interest_leads').add(record);
      leadId = ref.id;
    }

    res.json({
      ok: true,
      value: {
        recorded: true,
        comingSoon: true,
        leadId,
        message: 'Thank you! We are coming soon to your area and will notify you once a kitchen launches nearby.',
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to record express interest';
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
  }
}
