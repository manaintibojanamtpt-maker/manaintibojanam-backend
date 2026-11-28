import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../../orders/__tests__/fakeFirestore.js';
import {
  applyDiscoveryFilters,
  parseDiscoveryRequest,
  projectRestaurantPublic,
} from '../projectDiscovery.js';
import { projectRestaurantExperience } from '../projectRestaurantExperience.js';
import type { FirestoreTenantRecord } from '../projectFoodMenuV1.js';
import { scanInlineMenuImages } from '../../../scripts/migrate-inline-menu-images.js';
import { auditTenantGeoIndex } from '../../../scripts/backfill-geo-index.js';
import { signGuestOrderToken, verifyGuestOrderToken } from '../../guestOrderToken.js';

function makeTenant(id: string, slug: string, name: string, cuisines: string[]): FirestoreTenantRecord {
  return {
    id,
    slug,
    name,
    cuisines,
    cuisineTags: cuisines,
    businessType: 'home_kitchen',
    location: { lat: 18.5596, lng: 73.7799, city: 'Pune' },
  } as unknown as FirestoreTenantRecord;
}

describe('Stage 3.3B-P1/P2 — Dietary Classification, Media/Geo Audits & Guest Tracking', () => {
  it('P1A. Classifies pure_veg, mixed, non_veg, and unknown accurately without guessing from cuisines/name', () => {
    const coords = { lat: 18.5596, lng: 73.7799 };

    const pureVeg = projectRestaurantPublic(
      makeTenant('t1', 'pure-kitchen', 'Pure Kitchen', ['Homestyle']),
      {},
      coords,
      ['veg', 'veg'],
    );
    assert.equal(pureVeg.dietaryClassification, 'pure_veg');

    const mixed = projectRestaurantPublic(
      makeTenant('t2', 'mana-inti', 'Mana Inti Pure Veg Name', ['Pure Veg']),
      { veg: true },
      coords,
      ['veg', 'non-veg'],
    );
    assert.equal(mixed.dietaryClassification, 'mixed');

    const nonVeg = projectRestaurantPublic(
      makeTenant('t3', 'meat-kitchen', 'Meat Kitchen', ['Biryani']),
      {},
      coords,
      ['non-veg'],
    );
    assert.equal(nonVeg.dietaryClassification, 'non_veg');

    // Empty menuTypes with "Pure Veg" in cuisines must still fail closed to unknown
    const unknown = projectRestaurantPublic(
      makeTenant('t4', 'unknown-kitchen', 'Pure Veg Paradise', ['Pure Veg']),
      {},
      coords,
      [],
    );
    assert.equal(unknown.dietaryClassification, 'unknown');

    // vegOnly=true and dietaryPreference=pure_veg keep ONLY pure_veg
    const filteredVegOnly = applyDiscoveryFilters([pureVeg, mixed, nonVeg, unknown], {
      vegOnly: true,
    });
    assert.deepEqual(
      filteredVegOnly.map((r) => r.restaurantSlug),
      ['pure-kitchen'],
    );

    const parsed = parseDiscoveryRequest(
      new URL('http://localhost/api/marketplace/discovery?lat=18.5596&lng=73.7799&vegOnly=true'),
    );
    assert.equal(parsed.filters.vegOnly, true);

    const expMixed = projectRestaurantExperience({
      tenant: makeTenant('t2', 'mana-inti', 'Mana Inti', ['Andhra']),
      raw: {},
      contextToken: 'ctx_1',
      menuTypes: ['veg', 'non-veg'],
    });
    assert.equal(expMixed.experience.dietaryClassification, 'mixed');
  });

  it('P1B. scanInlineMenuImages detects oversized inline base64 images without mutating Firestore', async () => {
    const db = createFakeFirestore();
    const bigPng = `data:image/png;base64,${'A'.repeat(20_000)}`;
    await db.collection('menuItems').doc('m_big').set({
      name: 'Chicken Biryani',
      tenantId: 'mana-inti',
      image: bigPng,
    });
    await db.collection('menuItems').doc('m_url').set({
      name: 'Idli',
      tenantId: 'pune',
      image: 'https://storage.googleapis.com/bhojanos-prod/idli.webp',
    });

    const candidates = await scanInlineMenuImages(db as unknown as Firestore);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].docId, 'm_big');
    assert.equal(candidates[0].mimeType, 'image/png');
  });

  it('P1C. auditTenantGeoIndex verifies coordinates & geohash readiness without mutating Firestore', async () => {
    const db = createFakeFirestore();
    await db.collection('tenants').doc('pune').set({
      slug: 'inti-bhojanam-ghar-kha-khana-pune',
      location: { lat: 18.5596, lng: 73.7799 },
    });
    await db.collection('tenants').doc('no_loc').set({
      slug: 'missing-location',
    });

    const rows = await auditTenantGeoIndex(db as unknown as Firestore);
    assert.equal(rows.find((r) => r.tenantId === 'pune')?.status, 'ready');
    assert.equal(rows.find((r) => r.tenantId === 'no_loc')?.status, 'missing_coords');
  });

  it('P2. Guest tracking HMAC token is order-bound and rejects tampered or cross-order tokens', () => {
    const testSecret = 'test-guest-order-secret-32-chars-min!!';
    const minted = signGuestOrderToken('ord_guest_1', { secret: testSecret });
    assert.doesNotThrow(() => verifyGuestOrderToken(minted.token, 'ord_guest_1', { secret: testSecret }));
    assert.throws(() => verifyGuestOrderToken(minted.token, 'ord_guest_2', { secret: testSecret }));
    assert.throws(() => verifyGuestOrderToken('invalid.token', 'ord_guest_1', { secret: testSecret }));
  });
});
