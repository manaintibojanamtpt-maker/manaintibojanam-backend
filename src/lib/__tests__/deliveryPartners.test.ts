import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DELIVERY_PARTNER_OPTIONS,
  isThirdPartyDeliveryPartner,
  validateOwnerDeliveryFields,
} from '../deliveryPartners.js';

describe('Owner Dashboard Delivery Partner Validation', () => {
  it('includes expected third-party partners and Other', () => {
    for (const expected of ['Rapido', 'Uber', 'Porter', 'Dunzo', 'Shadowfax', 'Other']) {
      assert.ok((DELIVERY_PARTNER_OPTIONS as readonly string[]).includes(expected));
    }
    assert.equal(isThirdPartyDeliveryPartner('Rapido'), true);
    assert.equal(isThirdPartyDeliveryPartner('Self Pickup'), false);
  });

  it('validates tracking URL, rider phone, and ETA', () => {
    assert.equal(
      validateOwnerDeliveryFields({
        trackingUrl: 'https://rapido.bike/track/161850',
        riderPhone: '+91 98765 43210',
        estimatedDeliveryMinutes: '20',
      }),
      null,
    );
    assert.ok(
      validateOwnerDeliveryFields({ trackingUrl: 'http://insecure.example.com' })?.includes('https://'),
    );
    assert.ok(
      validateOwnerDeliveryFields({ riderPhone: '123' })?.includes('10 to 15'),
    );
    assert.ok(
      validateOwnerDeliveryFields({ estimatedDeliveryMinutes: '0' })?.includes('positive'),
    );
  });
});
