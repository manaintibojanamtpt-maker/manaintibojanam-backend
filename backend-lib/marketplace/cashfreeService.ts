import { createHmac, timingSafeEqual } from 'node:crypto';
import { resolveCreateRazorpayOrderAmount } from './razorpayAmountIntegrity.js';

export const CASHFREE_API_VERSION = '2025-01-01';

export type CashfreeEnvironment = 'sandbox' | 'production';

export interface CashfreeConfig {
  appId: string;
  secretKey: string;
  webhookSecret: string;
  environment: CashfreeEnvironment;
  baseUrl: string;
}

export interface CreateCashfreeOrderInput {
  orderId: string;
  amountInr: number;
  customerId: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone: string;
  returnUrl?: string;
  notifyUrl?: string;
  checkoutContext?: string;
  draftId?: string;
  tenantId?: string;
}

export interface CashfreeOrderEntity {
  cf_order_id?: string | number;
  order_id: string;
  order_amount: number;
  order_currency: string;
  order_status: string;
  payment_session_id?: string;
}

export function resolveCashfreeConfig(env: NodeJS.ProcessEnv = process.env): CashfreeConfig {
  const appId = String(env.CASHFREE_APP_ID || env.CASHFREE_CLIENT_ID || '').trim();
  const secretKey = String(env.CASHFREE_SECRET_KEY || env.CASHFREE_CLIENT_SECRET || '').trim();
  const webhookSecret = String(env.CASHFREE_WEBHOOK_SECRET || secretKey).trim();
  const rawEnv = String(env.CASHFREE_ENV || (env.NODE_ENV === 'production' ? 'production' : 'sandbox')).toLowerCase().trim();
  const environment: CashfreeEnvironment = rawEnv === 'sandbox' ? 'sandbox' : 'production';
  const baseUrl = environment === 'sandbox' ? 'https://sandbox.cashfree.com/pg' : 'https://api.cashfree.com/pg';
  return { appId, secretKey, webhookSecret, environment, baseUrl };
}

export function isCashfreeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const cfg = resolveCashfreeConfig(env);
  return Boolean(cfg.appId && cfg.secretKey);
}

export function formatCashfreePhone(rawPhone: string): string {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return '9999999999';
}

export async function createCashfreeOrder(
  input: CreateCashfreeOrderInput,
  config: CashfreeConfig = resolveCashfreeConfig(),
  fetchFn: typeof fetch = fetch,
): Promise<CashfreeOrderEntity> {
  if (!config.appId || !config.secretKey) {
    throw Object.assign(new Error('Cashfree is not configured. Set CASHFREE_APP_ID and CASHFREE_SECRET_KEY.'), {
      statusCode: 503,
      code: 'CASHFREE_NOT_CONFIGURED',
    });
  }

  const body: Record<string, unknown> = {
    order_id: input.orderId,
    order_amount: Number(input.amountInr.toFixed(2)),
    order_currency: 'INR',
    customer_details: {
      customer_id: input.customerId || 'guest_customer',
      customer_name: input.customerName || 'BhojanOS Customer',
      customer_email: input.customerEmail || 'orders@bhojanos.com',
      customer_phone: formatCashfreePhone(input.customerPhone),
    },
    order_meta: {
      ...(input.returnUrl ? { return_url: input.returnUrl } : {}),
      ...(input.notifyUrl ? { notify_url: input.notifyUrl } : {}),
    },
    order_tags: {
      ...(input.draftId ? { draft_id: input.draftId } : {}),
      ...(input.tenantId ? { tenant_id: input.tenantId } : {}),
      ...(input.checkoutContext ? { checkout_context: input.checkoutContext.slice(0, 200) } : {}),
    },
  };

  const response = await fetchFn(`${config.baseUrl}/orders`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-api-version': CASHFREE_API_VERSION,
      'X-Client-Id': config.appId,
      'X-Client-Secret': config.secretKey,
    },
    body: JSON.stringify(body),
  });

  const payload = (await response.json().catch(() => ({}))) as CashfreeOrderEntity & { message?: string };
  if (!response.ok || !payload.payment_session_id) {
    throw Object.assign(new Error(payload.message || `Cashfree order creation failed (HTTP ${response.status})`), {
      statusCode: response.status >= 400 && response.status < 500 ? 400 : 502,
      code: 'CASHFREE_ORDER_CREATE_FAILED',
    });
  }

  return payload;
}

export async function fetchCashfreeOrder(
  orderId: string,
  config: CashfreeConfig = resolveCashfreeConfig(),
  fetchFn: typeof fetch = fetch,
): Promise<CashfreeOrderEntity> {
  if (!config.appId || !config.secretKey) {
    throw Object.assign(new Error('Cashfree is not configured for verification.'), {
      statusCode: 503,
      code: 'CASHFREE_NOT_CONFIGURED',
    });
  }

  const response = await fetchFn(`${config.baseUrl}/orders/${encodeURIComponent(orderId)}`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'x-api-version': CASHFREE_API_VERSION,
      'X-Client-Id': config.appId,
      'X-Client-Secret': config.secretKey,
    },
  });

  const payload = (await response.json().catch(() => ({}))) as CashfreeOrderEntity & { message?: string };
  if (!response.ok || !payload.order_id) {
    throw Object.assign(new Error(payload.message || `Failed to fetch Cashfree order (HTTP ${response.status})`), {
      statusCode: response.status === 404 ? 404 : 502,
      code: 'CASHFREE_ORDER_FETCH_FAILED',
    });
  }

  return payload;
}

export function verifyCashfreeWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  timestampHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !timestampHeader || !secret) return false;
  const rawString = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const expected = createHmac('sha256', secret)
    .update(`${timestampHeader}${rawString}`)
    .digest('base64');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(String(signatureHeader).trim(), 'utf8');
  if (expectedBuf.length !== receivedBuf.length) return false;
  return timingSafeEqual(expectedBuf, receivedBuf);
}

export function assertCashfreeOrderPaidAndAmountMatches(
  cfOrder: Pick<CashfreeOrderEntity, 'order_status' | 'order_amount' | 'order_currency'>,
  draftData: Record<string, unknown>,
): void {
  const status = String(cfOrder.order_status || '').toUpperCase();
  if (status !== 'PAID') {
    throw Object.assign(new Error(`Cashfree order status is ${status || 'UNKNOWN'}, expected PAID.`), {
      statusCode: 409,
      code: 'CASHFREE_ORDER_NOT_PAID',
    });
  }

  const currency = String(cfOrder.order_currency || 'INR').toUpperCase();
  if (currency !== 'INR') {
    throw Object.assign(new Error(`Unexpected Cashfree currency ${currency}.`), {
      statusCode: 409,
      code: 'CASHFREE_CURRENCY_MISMATCH',
    });
  }

  const expectedInr = resolveCreateRazorpayOrderAmount(draftData);
  const expectedPaise = Math.round(expectedInr * 100);
  const paidPaise = Math.round(Number(cfOrder.order_amount || 0) * 100);
  if (!Number.isFinite(paidPaise) || Math.abs(paidPaise - expectedPaise) > 1) {
    throw Object.assign(
      new Error(`Cashfree paid amount (${paidPaise}p) does not match draft total (${expectedPaise}p).`),
      { statusCode: 409, code: 'CASHFREE_AMOUNT_MISMATCH' },
    );
  }
}

const DRAFT_METADATA_KEYS = new Set([
  'orderPayload',
  'subscriptionPayload',
  'status',
  'createdAt',
  'updatedAt',
  'promotedAt',
  'expiresAt',
  'amountInPaise',
  'customerAttemptId',
  'razorpayOrderId',
  'razorpayPaymentId',
  'razorpayPaymentSessionId',
  'cashfreeOrderId',
  'cashfreePaymentId',
  'cashfreePaymentSessionId',
  'paymentSessionId',
]);

/**
 * Resolves the order payload stored in `order_drafts`.
 * Legacy drafts nest it under `draftData.orderPayload`, whereas marketplace
 * checkout (`placeMarketplaceOrder`) stores order fields directly at top level.
 */
export function resolveDraftOrderPayload(draftData: Record<string, unknown>): Record<string, unknown> {
  const nested = draftData.orderPayload;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  const flat: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draftData)) {
    if (!DRAFT_METADATA_KEYS.has(key)) {
      flat[key] = value;
    }
  }
  return flat;
}

/**
 * Detects orders that were promoted from a flat marketplace draft before
 * `resolveDraftOrderPayload` existed (missing `userId`, `items`, or `orderNumber`).
 */
export function needsPromotedOrderBackfill(
  orderData: Record<string, unknown> | undefined,
  resolvedPayload: Record<string, unknown>,
): boolean {
  if (!orderData) return true;
  const missingUserId = !orderData.userId && Boolean(resolvedPayload.userId);
  const missingItems = !Array.isArray(orderData.items) && Array.isArray(resolvedPayload.items);
  const missingOrderNumber = !orderData.orderNumber && Boolean(resolvedPayload.orderNumber);
  const missingTimestamps = !orderData.createdAt || !orderData.updatedAt;
  return missingUserId || missingItems || missingOrderNumber || missingTimestamps;
}
