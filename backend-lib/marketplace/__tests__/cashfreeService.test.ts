import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  CASHFREE_API_VERSION,
  assertCashfreeOrderPaidAndAmountMatches,
  createCashfreeOrder,
  fetchCashfreeOrder,
  formatCashfreePhone,
  needsPromotedOrderBackfill,
  resolveCashfreeConfig,
  resolveDraftOrderPayload,
  verifyCashfreeWebhookSignature,
} from '../cashfreeService.js';
import { enabledPaymentMethods } from '../projectCheckout.js';

describe('cashfreeService', () => {
  it('resolves sandbox vs production config and masks phone', () => {
    const sb = resolveCashfreeConfig({
      CASHFREE_APP_ID: 'app_test',
      CASHFREE_SECRET_KEY: 'secret_test',
      CASHFREE_ENV: 'sandbox',
    } as NodeJS.ProcessEnv);
    assert.equal(sb.environment, 'sandbox');
    assert.equal(sb.baseUrl, 'https://sandbox.cashfree.com/pg');

    const prod = resolveCashfreeConfig({
      CASHFREE_APP_ID: 'app_live',
      CASHFREE_SECRET_KEY: 'secret_live',
      CASHFREE_ENV: 'production',
    } as NodeJS.ProcessEnv);
    assert.equal(prod.environment, 'production');
    assert.equal(prod.baseUrl, 'https://api.cashfree.com/pg');

    assert.equal(formatCashfreePhone('+91 98765-43210'), '9876543210');
  });

  it('creates and fetches a Cashfree order with x-api-version 2025-01-01', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            cf_order_id: '12345',
            order_id: 'cf_draft_1',
            order_amount: 249.5,
            order_currency: 'INR',
            order_status: 'ACTIVE',
            payment_session_id: 'session_abc',
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          cf_order_id: '12345',
          order_id: 'cf_draft_1',
          order_amount: 249.5,
          order_currency: 'INR',
          order_status: 'PAID',
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const cfg = resolveCashfreeConfig({
      CASHFREE_APP_ID: 'cf_id',
      CASHFREE_SECRET_KEY: 'cf_sec',
      CASHFREE_ENV: 'sandbox',
    } as NodeJS.ProcessEnv);

    const created = await createCashfreeOrder(
      {
        orderId: 'cf_draft_1',
        amountInr: 249.5,
        customerId: 'user_1',
        customerPhone: '+919876543210',
        draftId: 'draft_1',
        tenantId: 'inti-bhojanam-gh',
      },
      cfg,
      mockFetch,
    );
    assert.equal(created.payment_session_id, 'session_abc');
    assert.equal((calls[0]?.init.headers as Record<string, string>)['x-api-version'], CASHFREE_API_VERSION);

    const fetched = await fetchCashfreeOrder('cf_draft_1', cfg, mockFetch);
    assert.equal(fetched.order_status, 'PAID');
    assertCashfreeOrderPaidAndAmountMatches(fetched, {
      orderPayload: { totalAmount: 249.5 },
    });
  });

  it('rejects unpaid orders and amount mismatches', () => {
    assert.throws(
      () =>
        assertCashfreeOrderPaidAndAmountMatches(
          { order_status: 'ACTIVE', order_amount: 200, order_currency: 'INR' },
          { orderPayload: { totalAmount: 200 } },
        ),
      /CASHFREE_ORDER_NOT_PAID|expected PAID/,
    );
    assert.throws(
      () =>
        assertCashfreeOrderPaidAndAmountMatches(
          { order_status: 'PAID', order_amount: 199, order_currency: 'INR' },
          { orderPayload: { totalAmount: 200 } },
        ),
      /does not match draft total/,
    );
  });

  it('verifies Cashfree webhook HMAC-SHA256 signature with timing-safe comparison', () => {
    const secret = 'whsec_cashfree_test';
    const ts = '1735000000000';
    const body = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: 'cf_1' } } });
    const sig = createHmac('sha256', secret).update(`${ts}${body}`).digest('base64');

    assert.equal(verifyCashfreeWebhookSignature(body, sig, ts, secret), true);
    assert.equal(verifyCashfreeWebhookSignature(`${body} `, sig, ts, secret), false);
    assert.equal(verifyCashfreeWebhookSignature(body, sig, undefined, secret), false);
  });

  it('exposes cashfree in enabledPaymentMethods when enabled on tenant', () => {
    const methods = enabledPaymentMethods({
      paymentConfig: {
        providers: {
          cod: { enabled: true },
          razorpay: { enabled: false },
          cashfree: { enabled: true },
          upi: { enabled: true, upiId: '8179773184-2@ibl' },
        },
      },
    } as Record<string, unknown>);
    assert.deepEqual(methods, ['cod', 'cashfree', 'upi']);
  });

  it('resolves both nested legacy drafts and flat marketplace checkout drafts without losing userId or items', () => {
    const flatDraft = {
      tenantId: 'inti-bhojanam-gh',
      orderNumber: 9042,
      userId: 'uid_customer_1',
      customerName: 'Aparna',
      phone: '8885668863',
      items: [{ name: 'Idli', quantity: 2, price: 60 }],
      totalAmount: 1,
      status: 'PENDING_PAYMENT',
      paymentMethod: 'cashfree',
      cashfreeOrderId: 'cf_ADkajA3B1BcNFpqRVyEs',
      cashfreePaymentSessionId: 'session_xyz',
      amountInPaise: 100,
      customerAttemptId: 'attempt_1',
    };

    const resolvedFlat = resolveDraftOrderPayload(flatDraft);
    assert.equal(resolvedFlat.userId, 'uid_customer_1');
    assert.equal(resolvedFlat.orderNumber, 9042);
    assert.equal(resolvedFlat.totalAmount, 1);
    assert.deepEqual(resolvedFlat.items, [{ name: 'Idli', quantity: 2, price: 60 }]);
    assert.equal('cashfreePaymentSessionId' in resolvedFlat, false);
    assert.equal('amountInPaise' in resolvedFlat, false);

    const legacyNested = {
      orderPayload: { userId: 'uid_legacy', orderNumber: 101, totalAmount: 250 },
      userId: 'ignored_outer',
    };
    assert.deepEqual(resolveDraftOrderPayload(legacyNested), {
      userId: 'uid_legacy',
      orderNumber: 101,
      totalAmount: 250,
    });

    assert.equal(
      needsPromotedOrderBackfill(
        { tenantId: 'inti-bhojanam-gh', status: 'PLACED', paymentStatus: 'success' },
        resolvedFlat,
      ),
      true,
    );
    assert.equal(
      needsPromotedOrderBackfill(
        { tenantId: 'inti-bhojanam-gh', userId: 'uid_customer_1', orderNumber: 9042, items: [{}] },
        resolvedFlat,
      ),
      true,
    );
    assert.equal(
      needsPromotedOrderBackfill(
        {
          tenantId: 'inti-bhojanam-gh',
          userId: 'uid_customer_1',
          orderNumber: 9042,
          items: [{}],
          createdAt: '2026-12-24T00:00:00Z',
          updatedAt: '2026-12-24T00:00:00Z',
        },
        resolvedFlat,
      ),
      false,
    );
  });
});
