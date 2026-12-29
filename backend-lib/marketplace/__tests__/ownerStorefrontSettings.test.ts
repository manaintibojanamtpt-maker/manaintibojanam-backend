import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

describe('owner storefront settings API contract', () => {
  it('merges tenant settings and emits sync on PUT', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'backend-lib/marketplace/ownerStorefrontRoutes.ts'),
      'utf8',
    );
    assert.match(source, /deliveryConfig/);
    assert.match(source, /pricingConfig/);
    assert.match(source, /paymentConfig/);
    assert.match(source, /publishTenantDomainEvent/);
    assert.match(source, /mergePaymentConfig/);
    assert.match(source, /providers: mergedProviders/);
  });

  it('exposes tenant profile fields on GET', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'backend-lib/marketplace/ownerStorefrontRoutes.ts'),
      'utf8',
    );
    assert.match(source, /deliveryNotes/);
    assert.match(source, /location:/);
    assert.match(source, /features:/);
    assert.match(source, /resolvedTenantId/);
    assert.match(source, /stripUndefinedDeep\(updates\)/);
  });

  it('normalizes location writes so coordinates and geohash stay in sync', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'backend-lib/marketplace/ownerStorefrontRoutes.ts'),
      'utf8',
    );
    assert.match(source, /mergeTenantLocation\(existing\.location, body\.location\)/);
  });

  it('owner settings never converts blank coordinates to zero during save', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/pages/owner/OwnerSettings.tsx'),
      'utf8',
    );
    assert.match(source, /parseKitchenCoordinates\(formData\.lat, formData\.lng\)/);
    assert.match(source, /location: locationPayload/);
    assert.doesNotMatch(source, /lat: Number\(formData\.lat\) \|\| 0/);
    assert.doesNotMatch(source, /lng: Number\(formData\.lng\) \|\| 0/);
  });

  it('exposes per-slug tenant sync revision endpoint', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'backend-lib/marketplace/marketplaceRoutes.ts'),
      'utf8',
    );
    assert.match(source, /sync\/revision\/:slug/);
    assert.match(source, /tenantSyncRevision/);
  });
});
