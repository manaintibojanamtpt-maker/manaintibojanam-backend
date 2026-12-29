import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encodeGeohashPoint } from '../../shared/serverBundleHelpers.js';
import {
  isValidTenantCoordinatePair,
  mergeTenantLocation,
  TenantLocationValidationError,
} from '../tenantLocation.js';

describe('tenant location persistence', () => {
  it('recomputes geohash when owner moves a kitchen to new coordinates', () => {
    const previous = encodeGeohashPoint({ lat: 17.44, lng: 78.35 }, 7);
    const expected = encodeGeohashPoint({ lat: 18.499479642672984, lng: 73.97746415444554 }, 7);
    assert.equal(previous.ok, true);
    assert.equal(expected.ok, true);

    const merged = mergeTenantLocation(
      {
        address: 'Old address',
        lat: 17.44,
        lng: 78.35,
        geohash: previous.ok ? previous.value : '',
      },
      {
        address: 'Manjari Farm Road, Pune',
        lat: 18.499479642672984,
        lng: 73.97746415444554,
        // Simulate the existing OwnerSettings payload, which sends only lat/lng
        // and does not send a newly computed geohash.
      },
    );

    assert.equal(merged.lat, 18.499479642672984);
    assert.equal(merged.lng, 73.97746415444554);
    assert.equal(merged.geohash, expected.ok ? expected.value : null);
    assert.notEqual(merged.geohash, previous.ok ? previous.value : null);
  });

  it('ignores a client-supplied stale geohash and derives it from coordinates', () => {
    const expected = encodeGeohashPoint({ lat: 18.5, lng: 73.97 }, 7);
    const merged = mergeTenantLocation({}, {
      lat: 18.5,
      lng: 73.97,
      geohash: 'u4pruyd',
    });

    assert.equal(merged.geohash, expected.ok ? expected.value : null);
  });

  it('preserves valid coordinates on address-only updates and refreshes their geohash', () => {
    const expected = encodeGeohashPoint({ lat: 18.5, lng: 73.97 }, 7);
    const merged = mergeTenantLocation(
      { address: 'Old', lat: 18.5, lng: 73.97, geohash: 'stale-hash' },
      { address: 'New address' },
    );

    assert.equal(merged.address, 'New address');
    assert.equal(merged.lat, 18.5);
    assert.equal(merged.lng, 73.97);
    assert.equal(merged.geohash, expected.ok ? expected.value : null);
  });

  it('rejects blank, zero-zero, and out-of-range coordinate updates', () => {
    assert.equal(isValidTenantCoordinatePair(18.5, 73.97), true);
    assert.equal(isValidTenantCoordinatePair(0, 0), false);
    assert.equal(isValidTenantCoordinatePair(91, 73.97), false);
    assert.equal(isValidTenantCoordinatePair(18.5, 181), false);

    assert.throws(
      () => mergeTenantLocation({}, { lat: '', lng: 73.97 }),
      TenantLocationValidationError,
    );
    assert.throws(
      () => mergeTenantLocation({}, { lat: 0, lng: 0 }),
      TenantLocationValidationError,
    );
  });

  it('does not allow address-only edits to retain an unusable legacy geohash', () => {
    const merged = mergeTenantLocation(
      { address: 'Old', geohash: 'stale-hash' },
      { address: 'New' },
    );

    assert.equal(merged.address, 'New');
    assert.equal('geohash' in merged, false);
  });
});
