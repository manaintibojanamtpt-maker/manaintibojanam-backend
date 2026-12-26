import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  ShadowfaxApiError,
  clearShadowfaxOAuthCacheForTesting,
  createShadowfaxClient,
  resolveShadowfaxRuntimeConfig,
  shadowfaxProductConfigured,
  verifyShadowfaxWebhookAuthorization,
} from '../shadowfaxClient.js';
import { shadowfaxAdapter } from '../adapters/shadowfaxAdapter.js';
import { mapUiPartnerToProviderId } from '../dispatchOrchestration.js';
import {
  buildDispatchAttemptId,
  buildStableClientOrderId,
  dispatchShadowfaxForwardShipment,
  dispatchShadowfaxHyperlocalIdempotent,
  dispatchShadowfaxReversePickup,
  mapShadowfaxStatusToLifecycle,
  processShadowfaxLocationWebhook,
  processShadowfaxStatusWebhook,
} from '../shadowfaxDispatchService.js';
import {
  SHADOWFAX_STORE_REGISTRY_COLLECTION,
  getShadowfaxStoreMapping,
  resolveShadowfaxHyperlocalModeForTenant,
  upsertShadowfaxStoreMapping,
} from '../shadowfaxStoreRegistry.js';

function createMockFirestore(initial: Record<string, Record<string, Record<string, unknown>>> = {}) {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  for (const [col, docs] of Object.entries(initial)) {
    const map = new Map<string, Record<string, unknown>>();
    for (const [id, data] of Object.entries(docs)) map.set(id, { ...data });
    store.set(col, map);
  }
  const colMap = (name: string) => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };
  let autoSeq = 1;
  const makeRef = (col: string, id: string): any => ({
    id,
    path: `${col}/${id}`,
    get: async () => {
      const data = colMap(col).get(id);
      return { exists: Boolean(data), id, ref: makeRef(col, id), data: () => (data ? { ...data } : undefined) };
    },
    set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
      const prev = colMap(col).get(id) ?? {};
      colMap(col).set(id, opts?.merge ? { ...prev, ...data } : { ...data });
    },
    update: async (data: Record<string, unknown>) => {
      const prev = colMap(col).get(id) ?? {};
      colMap(col).set(id, { ...prev, ...data });
    },
  });
  const db: any = {
    collection: (name: string) => ({
      doc: (id?: string) => makeRef(name, id ?? `auto_${autoSeq++}`),
      add: async (data: Record<string, unknown>) => {
        const id = `auto_${autoSeq++}`;
        colMap(name).set(id, { ...data });
        return makeRef(name, id);
      },
      where: (field: string, _op: string, value: unknown) => ({
        limit: (_n: number) => ({
          get: async () => {
            const docs = [...colMap(name).entries()]
              .filter(([, d]) => d[field] === value)
              .map(([id, d]) => ({ id, ref: makeRef(name, id), data: () => ({ ...d }) }));
            return { empty: docs.length === 0, docs };
          },
        }),
      }),
    }),
    runTransaction: async (fn: (tx: any) => Promise<unknown>) => {
      const tx = {
        get: (ref: any) => ref.get(),
        create: (ref: any, data: Record<string, unknown>) => ref.set(data),
        set: (ref: any, data: Record<string, unknown>, opts?: { merge?: boolean }) => ref.set(data, opts),
        update: (ref: any, data: Record<string, unknown>) => ref.update(data),
      };
      return fn(tx);
    },
  };
  return { db, colMap };
}

const fieldValue = { serverTimestamp: () => 'SERVER_TS' } as any;

describe('Shadowfax Multi-Logistics Integration', () => {
  beforeEach(() => {
    clearShadowfaxOAuthCacheForTesting();
  });

  it('resolves staging vs production URLs and isolates credentials per product', () => {
    const staging = resolveShadowfaxRuntimeConfig({
      SHADOWFAX_ENV: 'staging',
      SHADOWFAX_CLIENT_CODE: 'bhojan_stg',
      SHADOWFAX_HYPERLOCAL_TOKEN: 'hl_tok',
    } as NodeJS.ProcessEnv);
    assert.equal(staging.environment, 'staging');
    assert.equal(staging.hyperlocalBaseUrl, 'https://hlbackend.staging.shadowfax.in');
    assert.equal(staging.logisticsBaseUrl, 'https://dale.staging.shadowfax.in/api');
    assert.equal(staging.liveEnabled, false);
    assert.equal(shadowfaxProductConfigured('hyperlocal', staging), true);
    assert.equal(shadowfaxProductConfigured('forward', staging), false);
    assert.equal(shadowfaxProductConfigured('reverse', staging), false);

    const prod = resolveShadowfaxRuntimeConfig({
      SHADOWFAX_ENV: 'production',
      SHADOWFAX_LIVE: '1',
      SHADOWFAX_CLIENT_CODE: 'bhojan_prod',
      SHADOWFAX_FORWARD_CLIENT_ID: 'fwd_id',
      SHADOWFAX_FORWARD_CLIENT_SECRET: 'fwd_sec',
    } as NodeJS.ProcessEnv);
    assert.equal(prod.hyperlocalBaseUrl, 'https://api.shadowfax.in');
    assert.equal(prod.logisticsBaseUrl, 'https://dale.shadowfax.in/api');
    assert.equal(prod.liveEnabled, true);
    assert.equal(shadowfaxProductConfigured('forward', prod), true);
    assert.equal(shadowfaxProductConfigured('hyperlocal', prod), false);
  });

  it('acquires OAuth2 tokens, caches them, and gates production mutations when SHADOWFAX_LIVE!=1', async () => {
    let oauthCalls = 0;
    const mockFetch = async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/oauth/token/')) {
        oauthCalls += 1;
        return { ok: true, status: 200, json: async () => ({ access_token: 'oauth_hl_1', expires_in: 86400 }) };
      }
      if (url.endsWith('/api/v1/order-serviceability/') && init?.method === 'PUT') {
        return { ok: true, status: 200, json: async () => ({ serviceable: true, delivery_cost: 42, eta: 24 }) };
      }
      if (url.endsWith('/api/v2/orders/') && init?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            message: 'Success',
            data: { sfx_order_id: 'SFX_1001', track_url: 'https://track.sfx/1001', delivery_cost: 42 },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const stgClient = createShadowfaxClient({
      config: resolveShadowfaxRuntimeConfig({
        SHADOWFAX_ENV: 'staging',
        SHADOWFAX_CLIENT_CODE: 'bhojan_stg',
        SHADOWFAX_HYPERLOCAL_CLIENT_ID: 'cid',
        SHADOWFAX_HYPERLOCAL_CLIENT_SECRET: 'csec',
      } as NodeJS.ProcessEnv),
      fetchFn: mockFetch,
    });

    const svc = await stgClient.checkHyperlocalServiceability({
      pickup_latitude: 18.5204,
      pickup_longitude: 73.8567,
      drop_latitude: 18.5314,
      drop_longitude: 73.8446,
      paid: true,
      order_value: 250,
    });
    assert.equal(svc.serviceable, true);

    const booked = await stgClient.placeHyperlocalOrder({
      client_code: 'bhojan_stg',
      order_details: { order_value: 250, paid: true, client_order_id: 'bhojan_ord_1' },
      pickup_details: { name: 'Kitchen', contact_number: '9999999999', latitude: 18.52, longitude: 73.85 },
      drop_details: { name: 'Customer', contact_number: '8888888888', latitude: 18.53, longitude: 73.84 },
      order_items: [{ id: '1', name: 'Dosa', price: 120, quantity: 2 }],
    });
    assert.equal(booked.sfxOrderId, 'SFX_1001');
    assert.equal(booked.trackUrl, 'https://track.sfx/1001');
    assert.equal(oauthCalls, 1);

    const prodGatedClient = createShadowfaxClient({
      config: resolveShadowfaxRuntimeConfig({
        SHADOWFAX_ENV: 'production',
        SHADOWFAX_LIVE: '0',
        SHADOWFAX_CLIENT_CODE: 'bhojan_prod',
        SHADOWFAX_HYPERLOCAL_TOKEN: 'tok',
      } as NodeJS.ProcessEnv),
      fetchFn: mockFetch,
    });
    await assert.rejects(
      () =>
        prodGatedClient.placeHyperlocalOrder({
          client_code: 'bhojan_prod',
          order_details: { order_value: 250, paid: true, client_order_id: 'bhojan_ord_2' },
          pickup_details: {},
          drop_details: {},
          order_items: [],
        }),
      (err: ShadowfaxApiError) => err.code === 'SHADOWFAX_LIVE_DISABLED' && err.statusCode === 503,
    );
  });

  it('rejects Forward and Reverse orders when provider returns HTTP 200 with message Failure, and blocks food on Reverse/Forward', async () => {
    const mockFetch = async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v1/clients/serviceability/')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ code: '411001', services: ['Marketplace', 'RTS', 'Regular', 'RTO'] }],
        };
      }
      if (url.includes('/v3/clients/orders/')) {
        return { ok: true, status: 200, json: async () => ({ message: 'Failure', error: 'Invalid weight' }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    };

    const client = createShadowfaxClient({
      config: resolveShadowfaxRuntimeConfig({
        SHADOWFAX_ENV: 'staging',
        SHADOWFAX_FORWARD_TOKEN: 'fwd_tok',
        SHADOWFAX_REVERSE_TOKEN: 'rev_tok',
      } as NodeJS.ProcessEnv),
      fetchFn: mockFetch,
    });

    const fwdSvc = await client.checkForwardServiceability({ pickupPincode: '411001', customerPincode: '411001' });
    assert.equal(fwdSvc.serviceable, true);

    await assert.rejects(
      () =>
        client.placeForwardOrder({
          order_details: {
            client_order_id: 'fwd_1',
            product_value: 500,
            payment_mode: 'prepaid',
            cod_amount: 0,
            actual_weight: 500,
            order_service: 'regular',
          },
          customer_details: {},
          pickup_details: {},
          return_details: {},
          product_details: [],
        }),
      (err: ShadowfaxApiError) => err.code === 'SHADOWFAX_ORDER_REJECTED',
    );

    const { db } = createMockFirestore();
    await assert.rejects(
      () =>
        dispatchShadowfaxForwardShipment(db, fieldValue, {
          tenantId: 't1',
          orderId: 'ord_food_1',
          itemCategory: 'prepared_food',
          pickupPincode: '411001',
          customerPincode: '411001',
          request: {
            order_details: {
              client_order_id: 'fwd_food',
              product_value: 200,
              payment_mode: 'prepaid',
              cod_amount: 0,
              actual_weight: 300,
              order_service: 'regular',
            },
            customer_details: {},
            pickup_details: {},
            return_details: {},
            product_details: [],
          },
          clientOverride: client,
        }),
      /prepared food/,
    );
    await assert.rejects(
      () =>
        dispatchShadowfaxReversePickup(db, fieldValue, {
          tenantId: 't1',
          orderId: 'ord_food_1',
          itemCategory: 'prepared_food',
          customerPincode: '411001',
          returnPincode: '411001',
          returnType: 'seller',
          request: {
            customer_details: {},
            return_details: {},
            order_details: { client_order_id: 'rev_food' },
            sku_details: [],
          },
          clientOverride: client,
        }),
      /prepared food/,
    );
  });

  it('enforces dispatch idempotency, blocks unpaid prepaid orders, and processes authenticated webhooks without cross-tenant leaks', async () => {
    let placeOrderCalls = 0;
    const mockFetch = async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/v1/order-serviceability/') && init?.method === 'PUT') {
        return { ok: true, status: 200, json: async () => ({ serviceable: true, delivery_cost: 38 }) };
      }
      if (url.endsWith('/api/v2/orders/') && init?.method === 'POST') {
        placeOrderCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            message: 'Success',
            data: { sfx_order_id: 'SFX_777', track_url: 'https://track.sfx/777', delivery_cost: 38 },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    process.env.SHADOWFAX_ENV = 'staging';
    process.env.SHADOWFAX_CLIENT_CODE = 'bhojan_stg';
    process.env.SHADOWFAX_HYPERLOCAL_TOKEN = 'hl_tok';
    process.env.SHADOWFAX_HYPERLOCAL_WEBHOOK_AUTHORIZATION = 'Bearer whsec_sfx_123';

    assert.equal(verifyShadowfaxWebhookAuthorization('hyperlocal', 'Bearer whsec_sfx_123'), true);
    assert.equal(verifyShadowfaxWebhookAuthorization('hyperlocal', 'Bearer wrong'), false);
    assert.equal(verifyShadowfaxWebhookAuthorization('forward', 'Bearer whsec_sfx_123'), false);

    const { db, colMap } = createMockFirestore({
      tenants: {
        t1: { name: 'Kitchen 1', phone: '9876543210', location: { lat: 18.52, lng: 73.85, address: 'Pune', city: 'Pune' } },
      },
      orders: {
        ord_unpaid: { tenantId: 't1', status: 'READY_FOR_PICKUP', paymentMethod: 'cashfree', paymentStatus: 'pending', totalAmount: 200 },
        ord_ready: {
          tenantId: 't1',
          status: 'READY_FOR_PICKUP',
          paymentMethod: 'cashfree',
          paymentStatus: 'success',
          totalAmount: 250,
          customerName: 'Asha',
          phone: '9988776655',
          address: 'Baner',
          deliveryAddress: { lat: 18.55, lng: 73.78, city: 'Pune' },
          items: [{ menuItemId: 'm1', name: 'Thali', unitPrice: 250, quantity: 1 }],
        },
      },
    });

    await assert.rejects(
      () => dispatchShadowfaxHyperlocalIdempotent(db, fieldValue, { tenantId: 't1', orderId: 'ord_unpaid' }),
      /not verified/,
    );

    const client = createShadowfaxClient({ fetchFn: mockFetch });
    const first = await dispatchShadowfaxHyperlocalIdempotent(db, fieldValue, {
      tenantId: 't1',
      orderId: 'ord_ready',
      clientOverride: client,
    });
    const second = await dispatchShadowfaxHyperlocalIdempotent(db, fieldValue, {
      tenantId: 't1',
      orderId: 'ord_ready',
      clientOverride: client,
    });

    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, true);
    assert.equal(placeOrderCalls, 1);
    assert.equal(first.attempt.sfxOrderId, 'SFX_777');
    assert.equal(buildDispatchAttemptId('t1', 'ord_ready', 'hyperlocal'), 't1__ord_ready__shadowfax__hyperlocal');
    assert.equal(buildStableClientOrderId('ord_ready'), 'bhojan_ord_ready');

    // Webhook status + deduplication
    const wh1 = await processShadowfaxStatusWebhook(db, fieldValue, 'hyperlocal', {
      sfx_order_id: 'SFX_777',
      status: 'ALLOTTED',
      event_timestamp: '2026-12-26T12:00:00Z',
      rider_details: { name: 'Ravi', contact_number: '9000000000' },
    });
    const wh2 = await processShadowfaxStatusWebhook(db, fieldValue, 'hyperlocal', {
      sfx_order_id: 'SFX_777',
      status: 'ALLOTTED',
      event_timestamp: '2026-12-26T12:00:00Z',
    });
    assert.equal(wh1.duplicate, false);
    assert.equal(wh1.canonicalState, 'RIDER_ASSIGNED');
    assert.equal(wh2.duplicate, true);
    assert.equal(colMap('orders').get('ord_ready')?.riderName, 'Ravi');

    // Location webhook + deduplication
    const loc1 = await processShadowfaxLocationWebhook(db, fieldValue, {
      sfx_order_id: 'SFX_777',
      latitude: 18.54,
      longitude: 73.81,
      event_timestamp: '2026-12-26T12:01:00Z',
    });
    const loc2 = await processShadowfaxLocationWebhook(db, fieldValue, {
      sfx_order_id: 'SFX_777',
      latitude: 18.54,
      longitude: 73.81,
      event_timestamp: '2026-12-26T12:01:00Z',
    });
    assert.equal(loc1.duplicate, false);
    assert.equal(loc2.duplicate, true);

    // Open-set status preservation for Forward Logistics
    const unknownFwd = mapShadowfaxStatusToLifecycle('forward', 'CUSTOM_HUB_SCAN_XYZ');
    assert.equal(unknownFwd.rawProviderStatus, 'CUSTOM_HUB_SCAN_XYZ');

    assert.equal(mapUiPartnerToProviderId('Shadowfax'), 'shadowfax');
    assert.equal(shadowfaxAdapter.provider, 'shadowfax');
  });

  it('uses Token auth (never OAuth2) and correct staging/prod URLs for Dedicated Store', async () => {
    process.env.SHADOWFAX_ENV = 'staging';
    process.env.SHADOWFAX_LIVE = '1';
    process.env.SHADOWFAX_HYPERLOCAL_DEDICATED_STAGING_TOKEN = 'ded_stg_tok_test';
    process.env.SHADOWFAX_HYPERLOCAL_DEDICATED_TOKEN = 'ded_prod_tok_test';

    const calls: Array<{ url: string; method: string; auth: string; body: any }> = [];
    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization || '');
      calls.push({ url, method: init?.method || 'GET', auth, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/api/v2/store_serviceability/')) {
        return new Response(
          JSON.stringify({
            serviceable: true,
            available_rider_count: 3,
            busy_rider_count: 1,
            delivery_cost: 42,
            pickup_rain_mode_flag: true,
            drop_rain_mode_flag: false,
            rain_surge_amount: 10,
            reason: 'OK',
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/v2/stores/orders/')) {
        return new Response(JSON.stringify({ sfx_order_id: 'SFX_DS_101', track_url: 'https://track.sfx/ds101' }), { status: 200 });
      }
      return new Response(JSON.stringify({ sfx_order_id: 'SFX_DS_101', status: 'ALLOTED' }), { status: 200 });
    };

    const stgClient = createShadowfaxClient({ fetchFn: mockFetch });
    const svc = await stgClient.checkDedicatedStoreServiceability({
      store_code: 'IB_PUNE_01',
      drop_latitude: 18.54,
      drop_longitude: 73.81,
      paid: true,
      order_value: 299,
    });
    assert.equal(svc.availableRiderCount, 3);
    assert.equal(svc.busyRiderCount, 1);
    assert.equal(svc.deliveryCost, 42);
    assert.equal(svc.pickupRainModeFlag, true);
    assert.equal(svc.dropRainModeFlag, false);
    assert.equal(svc.rainSurgeAmount, 10);

    const booked = await stgClient.placeDedicatedStoreOrder({
      store_code: 'IB_PUNE_01',
      pickup_contact_number: '9999999999',
      order_details: { order_value: 299, paid: true, client_order_id: 'bhojan_ds_1' },
      customer_details: { name: 'Asha', contact_number: '8888888888', address: 'Baner', city: 'Pune', latitude: 18.54, longitude: 73.81 },
      product_details: [{ name: 'Thali', price: 299, quantity: 1 }],
    });
    assert.equal(booked.sfxOrderId, 'SFX_DS_101');
    await stgClient.getDedicatedStoreOrderStatus('SFX_DS_101');

    assert.equal(calls.length, 3);
    assert.equal(calls[0].url, 'https://hlbackend.staging.shadowfax.in/api/v2/store_serviceability/');
    assert.equal(calls[0].method, 'PUT');
    assert.equal(calls[0].auth, 'Token ded_stg_tok_test');
    assert.equal(calls[1].url, 'https://hlbackend.staging.shadowfax.in/api/v2/stores/orders/');
    assert.equal(calls[1].auth, 'Token ded_stg_tok_test');
    assert.equal(calls[2].url, 'https://hlbackend.staging.shadowfax.in/api/v2/orders/SFX_DS_101/status/');
    assert.equal(calls[2].auth, 'Token ded_stg_tok_test');

    process.env.SHADOWFAX_ENV = 'production';
    const prodClient = createShadowfaxClient({ fetchFn: mockFetch });
    await prodClient.getDedicatedStoreOrderStatus('SFX_DS_101');
    assert.equal(calls[3].url, 'https://api.shadowfax.in/api/v2/orders/SFX_DS_101/status/');
    assert.equal(calls[3].auth, 'Token ded_prod_tok_test');
  });

  it('rejects Dedicated Store serviceability when available_rider_count === 0', async () => {
    process.env.SHADOWFAX_ENV = 'staging';
    process.env.SHADOWFAX_LIVE = '1';
    process.env.SHADOWFAX_HYPERLOCAL_DEDICATED_STAGING_TOKEN = 'ded_stg_tok_test';

    const client = createShadowfaxClient({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            serviceable: true,
            available_rider_count: 0,
            busy_rider_count: 4,
            reason: 'All riders busy',
          }),
          { status: 200 },
        ),
    });

    await assert.rejects(
      () =>
        client.checkDedicatedStoreServiceability({
          store_code: 'IB_PUNE_01',
          drop_latitude: 18.54,
          drop_longitude: 73.81,
          paid: true,
          order_value: 200,
        }),
      (err: any) => err instanceof ShadowfaxApiError && err.code === 'SHADOWFAX_NOT_SERVICEABLE',
    );
  });

  it('normalizes ALLOTED, ALLOTTED, and Dedicated Store webhook states without dual-submission fallback', async () => {
    assert.equal(mapShadowfaxStatusToLifecycle('dedicated_store', 'ALLOTED').canonicalState, 'RIDER_ASSIGNED');
    assert.equal(mapShadowfaxStatusToLifecycle('dedicated_store', 'ALLOTTED').canonicalState, 'RIDER_ASSIGNED');
    assert.equal(mapShadowfaxStatusToLifecycle('dedicated_store', 'ARRIVED').canonicalState, 'RIDER_ARRIVED_AT_PICKUP');
    assert.equal(mapShadowfaxStatusToLifecycle('dedicated_store', 'DISPATCHED').canonicalState, 'PICKED_UP');
    assert.equal(mapShadowfaxStatusToLifecycle('dedicated_store', 'ARRIVED_CUSTOMER_DOORSTEP').canonicalState, 'RIDER_NEAR_CUSTOMER');
    assert.equal(mapShadowfaxStatusToLifecycle('dedicated_store', 'CANCELLED_BY_CUSTOMER').canonicalState, 'CANCELLED');
    assert.equal(mapShadowfaxStatusToLifecycle('dedicated_store', 'RETURNED_TO_SELLER').canonicalState, 'RETURNED_TO_SELLER');
    assert.equal(mapShadowfaxStatusToLifecycle('dedicated_store', 'UNDELIVERED').canonicalState, 'BOOKING_FAILED');
    assert.equal(mapShadowfaxStatusToLifecycle('dedicated_store', 'UNASSIGNED').canonicalState, 'BOOKING_FAILED');

    process.env.SHADOWFAX_ENV = 'staging';
    process.env.SHADOWFAX_LIVE = '1';
    process.env.SHADOWFAX_HYPERLOCAL_DEDICATED_STAGING_TOKEN = 'ded_stg_tok_test';
    process.env.SHADOWFAX_HYPERLOCAL_CLIENT_CODE = 'bhojan_hl';

    const { db, colMap } = createMockFirestore({
      tenants: {
        t_ds: { name: 'Inti Bojanam Pune', phone: '9999999999', location: { lat: 18.52, lng: 73.85, city: 'Pune' } },
      },
      orders: {
        ord_ds: {
          tenantId: 't_ds',
          status: 'READY_FOR_PICKUP',
          isCOD: false,
          paymentStatus: 'paid',
          totalAmount: 350,
          customerName: 'Kiran',
          phone: '8888888888',
          address: 'Kothrud',
          deliveryAddress: { lat: 18.51, lng: 73.82, city: 'Pune' },
          items: [{ id: 'm1', name: 'Pulihora', price: 350, quantity: 1 }],
        },
        ord_unreg: {
          tenantId: 't_unreg',
          status: 'READY_FOR_PICKUP',
          isCOD: false,
          paymentStatus: 'paid',
          totalAmount: 200,
          phone: '8888888888',
          deliveryAddress: { lat: 18.51, lng: 73.82 },
        },
      },
    });

    await upsertShadowfaxStoreMapping(db, fieldValue, {
      tenantId: 't_ds',
      shadowfaxStoreCode: 'IB_PUNE_01',
      environment: 'staging',
      integrationMode: 'dedicated_store',
      registrationStatus: 'registered',
      enabled: true,
    });

    const mapping = await getShadowfaxStoreMapping(db, 't_ds');
    assert.equal(mapping?.shadowfaxStoreCode, 'IB_PUNE_01');
    assert.equal((await resolveShadowfaxHyperlocalModeForTenant(db, 't_ds')).mode, 'dedicated_store');
    assert.equal(colMap(SHADOWFAX_STORE_REGISTRY_COLLECTION).size, 1);

    // Incomplete dedicated_store mapping fails cleanly without falling back to marketplace
    await upsertShadowfaxStoreMapping(db, fieldValue, {
      tenantId: 't_unreg',
      shadowfaxStoreCode: null,
      environment: 'staging',
      integrationMode: 'dedicated_store',
      registrationStatus: 'pending_verification',
      enabled: false,
    });
    const unregResolution = await resolveShadowfaxHyperlocalModeForTenant(db, 't_unreg');
    assert.equal(unregResolution.mode, 'dedicated_store');
    assert.equal(unregResolution.eligible, false);

    let marketplaceCalls = 0;
    let dedicatedCalls = 0;
    const client = createShadowfaxClient({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes('/api/v2/store_serviceability/')) {
          return new Response(JSON.stringify({ serviceable: true, available_rider_count: 2, delivery_cost: 38 }), { status: 200 });
        }
        if (url.includes('/api/v2/stores/orders/')) {
          dedicatedCalls += 1;
          return new Response(JSON.stringify({ sfx_order_id: 'SFX_DS_900', delivery_cost: 38 }), { status: 200 });
        }
        if (url.includes('/order/create/')) {
          marketplaceCalls += 1;
        }
        return new Response(JSON.stringify({}), { status: 200 });
      },
    });

    await assert.rejects(
      () =>
        dispatchShadowfaxHyperlocalIdempotent(db, fieldValue, {
          tenantId: 't_unreg',
          orderId: 'ord_unreg',
          clientOverride: client,
        }),
      (err: any) => err.code === 'SHADOWFAX_STORE_NOT_REGISTERED',
    );
    assert.equal(marketplaceCalls, 0);

    const res = await dispatchShadowfaxHyperlocalIdempotent(db, fieldValue, {
      tenantId: 't_ds',
      orderId: 'ord_ds',
      clientOverride: client,
    });
    const resDup = await dispatchShadowfaxHyperlocalIdempotent(db, fieldValue, {
      tenantId: 't_ds',
      orderId: 'ord_ds',
      clientOverride: client,
    });
    assert.equal(res.deduplicated, false);
    assert.equal(resDup.deduplicated, true);
    assert.equal(dedicatedCalls, 1);
    assert.equal(marketplaceCalls, 0);
    assert.equal(res.attempt.providerProduct, 'dedicated_store');
    assert.equal(res.attempt.hyperlocalMode, 'dedicated_store');
    assert.equal(res.attempt.storeCode, 'IB_PUNE_01');
    assert.equal(res.attempt.availableRiderCount, 2);

    // Dedicated store status + location webhooks & deduplication
    const dsWh1 = await processShadowfaxStatusWebhook(db, fieldValue, 'dedicated_store', {
      sfx_order_id: 'SFX_DS_900',
      status: 'ALLOTED',
      event_timestamp: '2026-12-26T13:00:00Z',
    });
    const dsWh2 = await processShadowfaxStatusWebhook(db, fieldValue, 'dedicated_store', {
      sfx_order_id: 'SFX_DS_900',
      status: 'ALLOTED',
      event_timestamp: '2026-12-26T13:00:00Z',
    });
    assert.equal(dsWh1.canonicalState, 'RIDER_ASSIGNED');
    assert.equal(dsWh1.duplicate, false);
    assert.equal(dsWh2.duplicate, true);

    const dsLoc1 = await processShadowfaxLocationWebhook(
      db,
      fieldValue,
      { sfx_order_id: 'SFX_DS_900', latitude: 18.51, longitude: 73.82, event_timestamp: '2026-12-26T13:01:00Z' },
      'dedicated_store',
    );
    const dsLoc2 = await processShadowfaxLocationWebhook(
      db,
      fieldValue,
      { sfx_order_id: 'SFX_DS_900', latitude: 18.51, longitude: 73.82, event_timestamp: '2026-12-26T13:01:00Z' },
      'dedicated_store',
    );
    assert.equal(dsLoc1.duplicate, false);
    assert.equal(dsLoc2.duplicate, true);

    // Production gate still blocks when SHADOWFAX_LIVE != 1
    process.env.SHADOWFAX_ENV = 'production';
    process.env.SHADOWFAX_LIVE = '0';
    const gatedClient = createShadowfaxClient({ fetchFn: async () => new Response('{}', { status: 200 }) });
    await assert.rejects(
      () =>
        gatedClient.placeDedicatedStoreOrder({
          store_code: 'IB_PUNE_01',
          pickup_contact_number: '9999999999',
          order_details: { order_value: 100, paid: true, client_order_id: 'bhojan_gate_ds' },
          customer_details: { name: 'A', contact_number: '8888888888', address: 'X', city: 'Pune', latitude: 18.5, longitude: 73.8 },
          product_details: [{ name: 'Meal', price: 100, quantity: 1 }],
        }),
      (err: any) => err instanceof ShadowfaxApiError && err.code === 'SHADOWFAX_LIVE_DISABLED',
    );
  });
});
