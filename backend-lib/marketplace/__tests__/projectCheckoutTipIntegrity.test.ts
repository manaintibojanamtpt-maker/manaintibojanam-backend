import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateAndSanitizeTip,
  MAX_TIP_AMOUNT,
  placeMarketplaceOrder,
  MarketplacePlaceRequest,
} from '../projectCheckout.js';

describe('Backend Tip Integrity & Validation', () => {
  it('1. Returns 0 for undefined, null, or 0 tip', () => {
    assert.equal(validateAndSanitizeTip(undefined), 0);
    assert.equal(validateAndSanitizeTip(null), 0);
    assert.equal(validateAndSanitizeTip(0), 0);
  });

  it('2. Accepts and rounds positive tip amounts within bounds', () => {
    assert.equal(validateAndSanitizeTip(10), 10);
    assert.equal(validateAndSanitizeTip(20), 20);
    assert.equal(validateAndSanitizeTip(30), 30);
    assert.equal(validateAndSanitizeTip(20.4), 20);
    assert.equal(validateAndSanitizeTip(20.6), 21);
    assert.equal(validateAndSanitizeTip(MAX_TIP_AMOUNT), 500);
  });

  it('3. Rejects negative tip amounts with 400', () => {
    assert.throws(
      () => validateAndSanitizeTip(-10),
      (err: any) => {
        assert.equal(err.statusCode, 400);
        assert.match(err.message, /Tip amount must be non-negative/);
        return true;
      },
    );
  });

  it('4. Rejects excessive tip amounts (> ₹500) with 400', () => {
    assert.throws(
      () => validateAndSanitizeTip(501),
      (err: any) => {
        assert.equal(err.statusCode, 400);
        assert.match(err.message, /Tip amount cannot exceed ₹500/);
        return true;
      },
    );
    assert.throws(
      () => validateAndSanitizeTip(1000),
      (err: any) => {
        assert.equal(err.statusCode, 400);
        return true;
      },
    );
  });

  it('5. Rejects invalid non-numeric and NaN values with 400', () => {
    assert.throws(
      () => validateAndSanitizeTip(NaN),
      (err: any) => {
        assert.equal(err.statusCode, 400);
        assert.match(err.message, /Tip amount must be a valid number/);
        return true;
      },
    );
    assert.throws(
      () => validateAndSanitizeTip(Infinity),
      (err: any) => {
        assert.equal(err.statusCode, 400);
        return true;
      },
    );
    assert.throws(
      () => validateAndSanitizeTip('20' as any),
      (err: any) => {
        assert.equal(err.statusCode, 400);
        return true;
      },
    );
    assert.throws(
      () => validateAndSanitizeTip({ amount: 20 } as any),
      (err: any) => {
        assert.equal(err.statusCode, 400);
        return true;
      },
    );
  });

  it('6. placeMarketplaceOrder persists tipAmount and updates COD totalAmount and pricing', async () => {
    let savedOrderDoc: Record<string, unknown> | null = null;
    const fakeFieldValue = {
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      increment: (n: number) => n,
    } as any;

    const fakeDb = {
      collection: (name: string) => {
        if (name === 'tenants') {
          return {
            doc: (id: string) => ({
              get: async () => ({
                exists: true,
                id: 'mana-inti',
                data: () => ({
                  name: 'Mana Inti Bojanam',
                  slug: 'mana-inti',
                  deliveryConfig: { feesConfigured: false, prepTime: 20 },
                  pricingConfig: { packingFee: 10, gstPercent: 5 },
                }),
              }),
            }),
            where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
          };
        }
        if (name === 'menu') {
          return {
            doc: (id: string) => ({
              get: async () => ({
                exists: true,
                id,
                data: () => ({ name: 'Thali', price: 130, isAvailable: true }),
              }),
            }),
            where: () => ({
              get: async () => ({
                docs: [
                  {
                    id: 'item-1',
                    data: () => ({ name: 'Thali', price: 130, isAvailable: true }),
                  },
                ],
              }),
            }),
          };
        }
        if (name === 'orders') {
          return {
            doc: (id?: string) => ({
              id: id || 'order-test-doc-123',
              get: async () => ({ exists: true, data: () => savedOrderDoc }),
              update: async () => {},
            }),
          };
        }
        if (name === 'coupons') {
          return { where: () => ({ where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }) }) };
        }
        throw new Error(`Unexpected collection: ${name}`);
      },
      runTransaction: async (cb: any) => {
        const tx = {
          create: (_docRef: any, data: any) => {
            savedOrderDoc = data;
          },
          update: () => {},
        };
        await cb(tx);
      },
    } as any;

    const request: MarketplacePlaceRequest = {
      restaurantId: 'mana-inti',
      phone: '9876543210',
      customerName: 'Test Customer',
      paymentMethod: 'cod',
      tipAmount: 20,
      lines: [{ itemId: 'item-1', quantity: 1 }],
      deliveryType: 'asap',
    };

    const result = await placeMarketplaceOrder(fakeDb, fakeFieldValue, request);

    assert.equal(result.kind, 'cod');
    assert.ok(result.orderId);
    assert.ok(savedOrderDoc, 'Order document should have been created');
    
    // Server quote grandTotal should NOT include tip
    // Subtotal: 130 + Packaging: 10 + 5% GST (7) = 147
    assert.equal(result.quote.subtotal, 130);
    assert.equal(result.quote.grandTotal, 147);

    // Order record MUST store tipAmount separately
    assert.equal((savedOrderDoc as any).tipAmount, 20);

    // For COD, totalAmount and total MUST include tip for doorstep cash collection
    assert.equal((savedOrderDoc as any).totalAmount, 167);
    assert.equal((savedOrderDoc as any).total, 167);

    // Pricing object must have the tip breakdown
    assert.deepEqual((savedOrderDoc as any).pricing, {
      subtotal: 130,
      taxes: 7,
      deliveryFee: 0,
      packingFee: 10,
      discount: 0,
      tip: 20,
      total: 167,
    });
  });

  it('7. Preserves quote parity: expectedAmountPaise validates strictly against quote.grandTotal without tip', async () => {
    const fakeFieldValue = {
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      increment: (n: number) => n,
    } as any;

    const fakeDb = {
      collection: (name: string) => {
        if (name === 'tenants') {
          return {
            doc: () => ({
              get: async () => ({
                exists: true,
                id: 'mana-inti',
                data: () => ({
                  name: 'Mana Inti Bojanam',
                  slug: 'mana-inti',
                  deliveryConfig: { feesConfigured: false },
                  pricingConfig: { packingFee: 0, gstPercent: 0 },
                }),
              }),
            }),
            where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
          };
        }
        if (name === 'menu') {
          return {
            doc: () => ({ id: 'item-1', update: () => {} }),
            where: () => ({
              get: async () => ({
                docs: [
                  { id: 'item-1', data: () => ({ name: 'Item', price: 100, isAvailable: true }) },
                ],
              }),
            }),
          };
        }
        if (name === 'orders') {
          return { doc: () => ({ id: 'doc-123' }) };
        }
        if (name === 'customer_checkout_attempts') {
          return {
            doc: () => ({
              get: async () => ({ exists: false }),
              set: () => {},
            }),
          };
        }
        throw new Error(`Unexpected collection: ${name}`);
      },
      runTransaction: async (cb: any) => {
        return await cb({
          create: () => {},
          update: () => {},
          set: () => {},
          get: async () => ({ exists: false }),
        });
      },
    } as any;

    // Quote total is 100 -> expectedAmountPaise is 10000.
    // Client has a tip of ₹20, but expectedAmountPaise remains 10000.
    const validRequest: MarketplacePlaceRequest = {
      restaurantId: 'mana-inti',
      userId: 'user-test-12345678',
      phone: '9876543210',
      clientAttemptId: 'chk_attempt_1234567890abcdef',
      quoteExpiresAt: new Date(Date.now() + 60000).toISOString(),
      expectedAmountPaise: 10000,
      paymentMethod: 'cod',
      tipAmount: 20,
      lines: [{ itemId: 'item-1', quantity: 1 }],
    };

    const result = await placeMarketplaceOrder(fakeDb, fakeFieldValue, validRequest);
    assert.equal(result.kind, 'cod');

    // If expectedAmountPaise incorrectly included the tip (e.g. 12000), it would be rejected with 409
    const invalidRequest: MarketplacePlaceRequest = {
      ...validRequest,
      clientAttemptId: 'chk_attempt_invalid_paise_12345',
      expectedAmountPaise: 12000, // Attempted to bundle tip into quote total check
    };

    await assert.rejects(
      () => placeMarketplaceOrder(fakeDb, fakeFieldValue, invalidRequest),
      (err: any) => {
        assert.equal(err.statusCode, 409);
        assert.match(err.message, /Checkout total changed; review a fresh quote/);
        return true;
      },
    );
  });

  it('8. Idempotent replay: identical attempt with tip returns cached replay without duplicate charge', async () => {
    const fakeFieldValue = {
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      increment: (n: number) => n,
    } as any;

    const cachedResult = {
      kind: 'cod',
      orderId: 'cached-order-777',
      orderNumber: 777,
      tenantId: 'mana-inti',
      quote: { grandTotal: 100 },
    };

    const validRequest: MarketplacePlaceRequest = {
      restaurantId: 'mana-inti',
      userId: 'user-test-12345678',
      phone: '9876543210',
      clientAttemptId: 'chk_attempt_replay_test_123',
      quoteExpiresAt: new Date(Date.now() + 60000).toISOString(),
      expectedAmountPaise: 10000,
      paymentMethod: 'cod',
      tipAmount: 30,
      lines: [{ itemId: 'item-1', quantity: 1 }],
    };

    const { checkoutRequestHash } = await import('../customerCheckoutAttempt.js');
    const hash = checkoutRequestHash(validRequest);

    const fakeDb = {
      collection: (name: string) => {
        if (name === 'customer_checkout_attempts') {
          return {
            doc: () => ({
              get: async () => ({
                exists: true,
                data: () => ({
                  hash,
                  result: cachedResult,
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected collection: ${name}`);
      },
    } as any;

    const replayResult = await placeMarketplaceOrder(fakeDb, fakeFieldValue, validRequest);
    assert.deepEqual(replayResult, cachedResult);
  });

  it('9. Online UPI order strictly forces tip to 0 and reconciles totalAmount and upiUrl amount with quote.grandTotal', async () => {
    let savedOrderDoc: Record<string, unknown> | null = null;
    const fakeFieldValue = {
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      increment: (n: number) => n,
    } as any;

    const fakeDb = {
      collection: (name: string) => {
        if (name === 'tenants') {
          return {
            doc: () => ({
              get: async () => ({
                exists: true,
                id: 'mana-inti',
                data: () => ({
                  name: 'Mana Inti Bojanam',
                  slug: 'mana-inti',
                  deliveryConfig: { feesConfigured: false, prepTime: 20 },
                  pricingConfig: { packingFee: 10, gstPercent: 0 },
                  paymentConfig: {
                    providers: {
                      upi: { enabled: true, upiId: 'kitchen@upi', merchantName: 'Mana Inti' },
                    },
                  },
                }),
              }),
            }),
            where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
          };
        }
        if (name === 'menu') {
          return {
            doc: () => ({ update: () => {} }),
            where: () => ({
              get: async () => ({
                docs: [
                  { id: 'item-1', data: () => ({ name: 'Thali', price: 170, isAvailable: true }) },
                ],
              }),
            }),
          };
        }
        if (name === 'orders') {
          return {
            doc: (id?: string) => ({
              id: id || 'order-upi-doc-123',
              get: async () => ({ exists: true, data: () => savedOrderDoc }),
              update: async () => {},
            }),
          };
        }
        throw new Error(`Unexpected collection: ${name}`);
      },
      runTransaction: async (cb: any) => {
        const tx = {
          create: (_docRef: any, data: any) => {
            savedOrderDoc = data;
          },
          update: () => {},
        };
        await cb(tx);
      },
    } as any;

    // Subtotal: 170 + Packaging: 10 = ₹180 quote
    // Client sends tipAmount: 20, but with paymentMethod: 'upi'
    const request: MarketplacePlaceRequest = {
      restaurantId: 'mana-inti',
      phone: '9876543210',
      customerName: 'Online Customer',
      paymentMethod: 'upi',
      tipAmount: 20, // Nonzero online tip attempt
      lines: [{ itemId: 'item-1', quantity: 1 }],
      deliveryType: 'asap',
    };

    const result = await placeMarketplaceOrder(fakeDb, fakeFieldValue, request);

    assert.equal(result.kind, 'upi');
    assert.equal(result.quote.grandTotal, 180);
    // UPI payment URL must charge exactly quote.grandTotal (₹180)
    assert.match((result as any).upiUrl, /am=180(\.00)?/);

    // Stored order MUST force tip to 0
    assert.ok(savedOrderDoc);
    assert.equal((savedOrderDoc as any).tipAmount, 0);
    assert.equal((savedOrderDoc as any).totalAmount, 180);
    assert.equal((savedOrderDoc as any).total, 180);

    // Pricing breakdown must have tip: 0 and total: 180
    assert.deepEqual((savedOrderDoc as any).pricing, {
      subtotal: 170,
      taxes: 0,
      deliveryFee: 0,
      packingFee: 10,
      discount: 0,
      tip: 0,
      total: 180,
    });
  });

  it('10. Online Razorpay order strictly forces tip to 0 and sets amountInPaise to quote.grandTotal * 100', async () => {
    let savedDraftDoc: Record<string, unknown> | null = null;
    const fakeFieldValue = {
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      increment: (n: number) => n,
    } as any;

    const fakeDb = {
      collection: (name: string) => {
        if (name === 'tenants') {
          return {
            doc: () => ({
              get: async () => ({
                exists: true,
                id: 'mana-inti',
                data: () => ({
                  name: 'Mana Inti Bojanam',
                  slug: 'mana-inti',
                  deliveryConfig: { feesConfigured: false },
                  pricingConfig: { packingFee: 0, gstPercent: 0 },
                }),
              }),
            }),
            where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
          };
        }
        if (name === 'menu') {
          return {
            doc: () => ({ update: () => {} }),
            where: () => ({
              get: async () => ({
                docs: [
                  { id: 'item-1', data: () => ({ name: 'Item', price: 180, isAvailable: true }) },
                ],
              }),
            }),
          };
        }
        if (name === 'order_drafts') {
          return {
            doc: (id?: string) => ({
              id: id || 'draft-rzp-123',
              get: async () => ({ exists: true, data: () => savedDraftDoc }),
              update: async () => {},
            }),
          };
        }
        throw new Error(`Unexpected collection: ${name}`);
      },
      runTransaction: async (cb: any) => {
        const tx = {
          create: (_docRef: any, data: any) => {
            savedDraftDoc = data;
          },
          update: () => {},
        };
        await cb(tx);
      },
    } as any;

    const request: MarketplacePlaceRequest = {
      restaurantId: 'mana-inti',
      phone: '9876543210',
      paymentMethod: 'razorpay',
      tipAmount: 20, // Nonzero online tip attempt
      lines: [{ itemId: 'item-1', quantity: 1 }],
      deliveryType: 'asap',
    };

    const result = await placeMarketplaceOrder(fakeDb, fakeFieldValue, request);

    assert.equal(result.kind, 'razorpay');
    assert.equal(result.quote.grandTotal, 180);
    // Amount in paise must be 18000
    assert.equal((result as any).amountInPaise, 18000);

    // Stored draft MUST force tip to 0
    assert.ok(savedDraftDoc);
    assert.equal((savedDraftDoc as any).tipAmount, 0);
    assert.equal((savedDraftDoc as any).totalAmount, 180);
    assert.equal((savedDraftDoc as any).pricing.tip, 0);
    assert.equal((savedDraftDoc as any).pricing.total, 180);
  });
});
