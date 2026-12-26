/**
 * Platform-managed Shadowfax clients for BhojanOS.
 * Hyperlocal = prepared food/local delivery; Forward = parcel shipments;
 * Reverse = eligible customer returns/pickups.
 * Secrets remain server-side. Production mutations require SHADOWFAX_LIVE=1.
 */
import { timingSafeEqual } from 'node:crypto';

export type ShadowfaxProduct = 'hyperlocal' | 'dedicated_store' | 'forward' | 'reverse';
export type ShadowfaxHyperlocalMode = 'marketplace' | 'dedicated_store';
export type ShadowfaxEnvironment = 'staging' | 'production';

export interface ShadowfaxRuntimeConfig {
  readonly environment: ShadowfaxEnvironment;
  readonly hyperlocalMode: ShadowfaxHyperlocalMode;
  readonly hyperlocalBaseUrl: string;
  readonly logisticsBaseUrl: string;
  readonly clientCode?: string;
  readonly liveEnabled: boolean;
  readonly webhookSecret?: string;
  readonly credentials: Readonly<Record<ShadowfaxProduct, {
    readonly token?: string;
    readonly clientId?: string;
    readonly clientSecret?: string;
  }>>;
}

export type ShadowfaxFetch = (input: string | URL, init?: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export class ShadowfaxApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly product: ShadowfaxProduct;
  readonly providerMessage?: string;

  constructor(input: {
    message: string;
    statusCode: number;
    code: string;
    product: ShadowfaxProduct;
    retryable?: boolean;
    providerMessage?: string;
  }) {
    super(input.message);
    this.name = 'ShadowfaxApiError';
    this.statusCode = input.statusCode;
    this.code = input.code;
    this.product = input.product;
    this.retryable = input.retryable ?? input.statusCode >= 500;
    this.providerMessage = input.providerMessage;
  }
}

export interface HyperlocalServiceabilityRequest {
  readonly pickup_latitude: string | number;
  readonly pickup_longitude: string | number;
  readonly drop_latitude: string | number;
  readonly drop_longitude: string | number;
  readonly paid: 'true' | 'false' | boolean;
  readonly order_value: number;
  readonly COID?: string;
  readonly stage_of_check?: 'pre_order' | 'post_order';
  readonly rain_flag?: boolean;
  readonly client_surge?: number;
}

export interface HyperlocalOrderRequest {
  readonly client_code: string;
  readonly order_details: {
    readonly order_value: number;
    readonly paid: 'true' | 'false' | boolean;
    readonly client_order_id: string;
    readonly [key: string]: unknown;
  };
  readonly pickup_details: Record<string, unknown>;
  readonly drop_details: Record<string, unknown>;
  readonly order_items: readonly Record<string, unknown>[];
}

export interface DedicatedStoreServiceabilityRequest {
  readonly store_code: string;
  readonly paid: boolean;
  readonly order_value: number;
  readonly COID?: string;
  readonly stage_of_check?: 'pre_order' | 'post_order';
  readonly drop_latitude: number;
  readonly drop_longitude: number;
  readonly is_nearest_rider_details_required?: boolean;
  readonly rain_flag?: boolean;
}

export interface DedicatedStoreServiceabilityResult {
  readonly serviceable: boolean;
  readonly availableRiderCount: number;
  readonly busyRiderCount: number;
  readonly deliveryCost: number | null;
  readonly pickupRainModeFlag: boolean;
  readonly dropRainModeFlag: boolean;
  readonly rainSurgeAmount: number;
  readonly reason: string | null;
  readonly checkedAt: string;
  readonly raw: Record<string, unknown>;
}

export interface DedicatedStoreOrderRequest {
  readonly store_code: string;
  readonly pickup_contact_number: string;
  readonly order_details: {
    readonly order_value: number;
    readonly paid: boolean;
    readonly client_order_id: string;
    readonly [key: string]: unknown;
  };
  readonly customer_details: {
    readonly name: string;
    readonly contact_number: string;
    readonly address: string;
    readonly latitude: number;
    readonly longitude: number;
    readonly [key: string]: unknown;
  };
  readonly product_details: readonly {
    readonly sku_id?: string;
    readonly name: string;
    readonly price: number;
    readonly quantity: number;
    readonly weight?: number;
  }[];
}

export interface ShadowfaxAwbResult {
  readonly awbNumber: string;
  readonly raw: Record<string, unknown>;
}

export interface ShadowfaxPincodeServiceabilityRequest {
  readonly service:
    | 'seller_pickup'
    | 'seller_delivery'
    | 'customer_delivery'
    | 'warehouse_pickup'
    | 'warehouse_return'
    | 'customer_pickup';
  readonly pincodes: readonly string[];
}

export interface ShadowfaxForwardOrderRequest {
  readonly order_details: {
    readonly client_order_id: string;
    readonly product_value: number;
    readonly payment_mode: 'prepaid' | 'cod';
    readonly cod_amount: number;
    readonly actual_weight: number;
    readonly order_service: string;
    readonly [key: string]: unknown;
  };
  readonly customer_details: Record<string, unknown>;
  readonly pickup_details: Record<string, unknown>;
  readonly return_details: Record<string, unknown>;
  readonly product_details: readonly Record<string, unknown>[];
}

export interface ShadowfaxReverseOrderRequest {
  readonly customer_details: Record<string, unknown>;
  readonly return_details: Record<string, unknown>;
  readonly order_details: {
    readonly client_order_id: string;
    readonly [key: string]: unknown;
  };
  readonly sku_details: readonly Record<string, unknown>[];
}

interface OAuthCacheEntry {
  readonly accessToken: string;
  readonly expiresAt: number;
}

const oauthCache = new Map<string, OAuthCacheEntry>();
const TOKEN_REFRESH_SKEW_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 12_000;

export function clearShadowfaxOAuthCacheForTesting(): void {
  oauthCache.clear();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value || undefined;
}

export function resolveShadowfaxRuntimeConfig(env: NodeJS.ProcessEnv = process.env): ShadowfaxRuntimeConfig {
  const environment: ShadowfaxEnvironment =
    readString(env, 'SHADOWFAX_ENV')?.toLowerCase() === 'production' ? 'production' : 'staging';
  const rawMode = readString(env, 'SHADOWFAX_HYPERLOCAL_MODE')?.toLowerCase();
  const hyperlocalMode: ShadowfaxHyperlocalMode =
    rawMode === 'dedicated_store' ? 'dedicated_store' : 'marketplace';
  const dedicatedToken =
    environment === 'production'
      ? readString(env, 'SHADOWFAX_HYPERLOCAL_DEDICATED_TOKEN')
      : readString(env, 'SHADOWFAX_HYPERLOCAL_DEDICATED_STAGING_TOKEN');
  return {
    environment,
    hyperlocalMode,
    hyperlocalBaseUrl: environment === 'production'
      ? 'https://api.shadowfax.in'
      : 'https://hlbackend.staging.shadowfax.in',
    logisticsBaseUrl: environment === 'production'
      ? 'https://dale.shadowfax.in/api'
      : 'https://dale.staging.shadowfax.in/api',
    clientCode: readString(env, 'SHADOWFAX_CLIENT_CODE'),
    liveEnabled: env.SHADOWFAX_LIVE === '1',
    webhookSecret: readString(env, 'SHADOWFAX_WEBHOOK_SECRET'),
    credentials: {
      hyperlocal: {
        token: readString(env, 'SHADOWFAX_HYPERLOCAL_TOKEN'),
        clientId: readString(env, 'SHADOWFAX_HYPERLOCAL_CLIENT_ID'),
        clientSecret: readString(env, 'SHADOWFAX_HYPERLOCAL_CLIENT_SECRET'),
      },
      dedicated_store: {
        token: dedicatedToken,
      },
      forward: {
        token: readString(env, 'SHADOWFAX_FORWARD_TOKEN'),
        clientId: readString(env, 'SHADOWFAX_FORWARD_CLIENT_ID'),
        clientSecret: readString(env, 'SHADOWFAX_FORWARD_CLIENT_SECRET'),
      },
      reverse: {
        token: readString(env, 'SHADOWFAX_REVERSE_TOKEN'),
        clientId: readString(env, 'SHADOWFAX_REVERSE_CLIENT_ID'),
        clientSecret: readString(env, 'SHADOWFAX_REVERSE_CLIENT_SECRET'),
      },
    },
  };
}

export function shadowfaxProductConfigured(
  product: ShadowfaxProduct,
  config: ShadowfaxRuntimeConfig = resolveShadowfaxRuntimeConfig(),
): boolean {
  const credentials = config.credentials[product];
  if (product === 'dedicated_store') {
    // Dedicated Store uses Token auth only (OAuth2 is not supported).
    return Boolean(credentials.token);
  }
  return Boolean(
    (product !== 'hyperlocal' || config.clientCode) &&
    (credentials.token || (credentials.clientId && credentials.clientSecret)),
  );
}

function providerMessage(payload: Record<string, unknown>): string | undefined {
  const message = payload.message ?? payload.error ?? payload.detail;
  return typeof message === 'string' && message.trim() ? message.trim().slice(0, 300) : undefined;
}

function validateCoordinate(value: unknown, label: string): number {
  const number = Number(value);
  const limit = label.endsWith('latitude') ? 90 : 180;
  if (!Number.isFinite(number) || number < -limit || number > limit) {
    throw new ShadowfaxApiError({
      message: 'Invalid ' + label + ' supplied for Shadowfax.',
      statusCode: 400,
      code: 'SHADOWFAX_INVALID_COORDINATE',
      product: 'hyperlocal',
      retryable: false,
    });
  }
  return number;
}

function normalizePincode(value: string, product: 'forward' | 'reverse'): string {
  const normalized = value.trim();
  if (!/^[1-9]\d{5}$/.test(normalized)) {
    throw new ShadowfaxApiError({
      message: 'A valid six-digit Indian pincode is required for Shadowfax logistics.',
      statusCode: 400,
      code: 'SHADOWFAX_INVALID_PINCODE',
      product,
      retryable: false,
    });
  }
  return normalized;
}

export class ShadowfaxClient {
  private readonly config: ShadowfaxRuntimeConfig;
  private readonly fetchFn: ShadowfaxFetch;
  private readonly timeoutMs: number;

  constructor(options: {
    readonly config?: ShadowfaxRuntimeConfig;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchFn?: ShadowfaxFetch;
    readonly timeoutMs?: number;
  } = {}) {
    this.config = options.config ?? resolveShadowfaxRuntimeConfig(options.env);
    this.fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as ShadowfaxFetch);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  getConfigStatus(): Record<ShadowfaxProduct, {
    configured: boolean;
    authMode: 'token' | 'oauth' | 'missing';
  }> {
    const result = {} as Record<ShadowfaxProduct, {
      configured: boolean;
      authMode: 'token' | 'oauth' | 'missing';
    }>;
    for (const product of ['hyperlocal', 'dedicated_store', 'forward', 'reverse'] as const) {
      const credentials = this.config.credentials[product];
      const authMode = credentials.token
        ? 'token'
        : credentials.clientId && credentials.clientSecret ? 'oauth' : 'missing';
      result[product] = { configured: shadowfaxProductConfigured(product, this.config), authMode };
    }
    return result;
  }

  getEnvironment(): ShadowfaxEnvironment {
    return this.config.environment;
  }

  private baseUrl(product: ShadowfaxProduct): string {
    return product === 'hyperlocal' || product === 'dedicated_store'
      ? this.config.hyperlocalBaseUrl
      : this.config.logisticsBaseUrl;
  }

  private async authorization(product: ShadowfaxProduct): Promise<string> {
    const credentials = this.config.credentials[product];
    if (credentials.token) return 'Token ' + credentials.token;
    if (product === 'dedicated_store') {
      throw new ShadowfaxApiError({
        message: 'Shadowfax Dedicated Store token is not configured on the platform (OAuth2 is not supported).',
        statusCode: 503,
        code: 'SHADOWFAX_NOT_CONFIGURED',
        product,
        retryable: false,
      });
    }
    if (!credentials.clientId || !credentials.clientSecret) {
      throw new ShadowfaxApiError({
        message: 'Shadowfax ' + product + ' credentials are not configured on the platform.',
        statusCode: 503,
        code: 'SHADOWFAX_NOT_CONFIGURED',
        product,
        retryable: false,
      });
    }

    const cacheKey = product + ':' + this.config.environment;
    const cached = oauthCache.get(cacheKey);
    if (cached && cached.expiresAt - TOKEN_REFRESH_SKEW_MS > Date.now()) {
      return 'Bearer ' + cached.accessToken;
    }

    const tokenUrl = product === 'hyperlocal'
      ? new URL('/oauth/token/', this.config.hyperlocalBaseUrl).toString()
      : new URL('/v1/clients/token/', this.config.logisticsBaseUrl).toString();
    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    };

    if (product === 'hyperlocal') {
      form.set('client_id', credentials.clientId);
      form.set('client_secret', credentials.clientSecret);
    } else {
      headers.Authorization = 'Basic ' + Buffer.from(
        credentials.clientId + ':' + credentials.clientSecret,
      ).toString('base64');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(tokenUrl, {
        method: 'POST',
        headers,
        body: form.toString(),
        signal: controller.signal,
      });
      const rawPayload = await response.json().catch(() => ({}));
      const payload = asRecord(rawPayload);
      if (response.status === 401 && !this.config.credentials[product].token) {
        oauthCache.delete(product + ':' + this.config.environment);
      }
      if (!response.ok) {
        throw new ShadowfaxApiError({
          message: 'Shadowfax ' + product + ' OAuth token request failed (' + response.status + ').',
          statusCode: response.status,
          code: 'SHADOWFAX_AUTH_FAILED',
          product,
          retryable: response.status >= 500,
          providerMessage: providerMessage(payload),
        });
      }

      const accessToken = String(payload.access_token ?? payload.token ?? '').trim();
      if (!accessToken) {
        throw new ShadowfaxApiError({
          message: 'Shadowfax ' + product + ' OAuth response did not contain an access token.',
          statusCode: 502,
          code: 'SHADOWFAX_AUTH_RESPONSE_INVALID',
          product,
          retryable: true,
        });
      }

      const expiresIn = Math.max(60, Number(payload.expires_in ?? (product === 'hyperlocal' ? 86_400 : 3_600)));
      oauthCache.set(cacheKey, { accessToken, expiresAt: Date.now() + expiresIn * 1000 });
      return 'Bearer ' + accessToken;
    } catch (error) {
      if (error instanceof ShadowfaxApiError) throw error;
      throw new ShadowfaxApiError({
        message: 'Unable to authenticate with Shadowfax ' + product + '.',
        statusCode: 502,
        code: 'SHADOWFAX_AUTH_NETWORK_ERROR',
        product,
        retryable: true,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async request<T>(
    product: ShadowfaxProduct,
    path: string,
    options: {
      readonly method?: 'GET' | 'POST' | 'PUT';
      readonly body?: unknown;
      readonly query?: Record<string, string | number | boolean | undefined>;
      readonly mutation?: boolean;
    } = {},
  ): Promise<T> {
    if (options.mutation && this.config.environment === 'production' && !this.config.liveEnabled) {
      throw new ShadowfaxApiError({
        message: 'Shadowfax production mutations are disabled. Set SHADOWFAX_LIVE=1 only after production onboarding and approval.',
        statusCode: 503,
        code: 'SHADOWFAX_LIVE_DISABLED',
        product,
        retryable: false,
      });
    }

    const url = new URL(path.replace(/^\//, ''), this.baseUrl(product).replace(/\/?$/, '/'));
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const authorization = await this.authorization(product);
      const headers: Record<string, string> = {
        Accept: 'application/json',
        Authorization: authorization,
      };
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';

      const response = await this.fetchFn(url, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: controller.signal,
      });
      const rawPayload = await response.json().catch(() => ({}));
      const payload = asRecord(rawPayload);
      if (response.status === 401 && !this.config.credentials[product].token) {
        oauthCache.delete(product + ':' + this.config.environment);
      }
      if (!response.ok) {
        throw new ShadowfaxApiError({
          message: 'Shadowfax ' + product + ' API request failed (' + response.status + ').',
          statusCode: response.status,
          code: 'SHADOWFAX_HTTP_ERROR',
          product,
          retryable: response.status >= 500 || response.status === 429,
          providerMessage: providerMessage(payload),
        });
      }
      return rawPayload as T;
    } catch (error) {
      if (error instanceof ShadowfaxApiError) throw error;
      throw new ShadowfaxApiError({
        message: 'Shadowfax ' + product + ' API request could not be completed.',
        statusCode: 502,
        code: 'SHADOWFAX_NETWORK_ERROR',
        product,
        retryable: true,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  async checkHyperlocalServiceability(input: HyperlocalServiceabilityRequest): Promise<Record<string, unknown>> {
    validateCoordinate(input.pickup_latitude, 'pickup_latitude');
    validateCoordinate(input.pickup_longitude, 'pickup_longitude');
    validateCoordinate(input.drop_latitude, 'drop_latitude');
    validateCoordinate(input.drop_longitude, 'drop_longitude');
    if (!Number.isFinite(input.order_value) || input.order_value <= 0) {
      throw new ShadowfaxApiError({
        message: 'A positive order value is required for Shadowfax Hyperlocal serviceability.',
        statusCode: 400,
        code: 'SHADOWFAX_INVALID_ORDER_VALUE',
        product: 'hyperlocal',
        retryable: false,
      });
    }
    const payload = await this.request<Record<string, unknown>>(
      'hyperlocal',
      'api/v1/order-serviceability/',
      { method: 'PUT', body: input },
    );
    if (payload.serviceable !== true) {
      throw new ShadowfaxApiError({
        message: 'Shadowfax Hyperlocal reports this pickup/drop route is not serviceable.',
        statusCode: 422,
        code: 'SHADOWFAX_NOT_SERVICEABLE',
        product: 'hyperlocal',
        retryable: false,
        providerMessage: providerMessage(payload),
      });
    }
    return payload;
  }

  async placeHyperlocalOrder(input: HyperlocalOrderRequest): Promise<{
    sfxOrderId: string;
    trackUrl?: string;
    deliveryCost?: number;
    providerStatus?: string;
    clientOrderId: string;
    raw: Record<string, unknown>;
  }> {
    if (!input.client_code || !input.order_details?.client_order_id) {
      throw new ShadowfaxApiError({
        message: 'Shadowfax Hyperlocal requires client_code and a stable client_order_id.',
        statusCode: 400,
        code: 'SHADOWFAX_INVALID_ORDER',
        product: 'hyperlocal',
        retryable: false,
      });
    }
    const payload = await this.request<Record<string, unknown>>(
      'hyperlocal',
      'api/v2/orders/',
      { method: 'POST', body: input, mutation: true },
    );
    const data = asRecord(payload.data);
    const sfxOrderId = String(data.sfx_order_id ?? payload.sfx_order_id ?? '').trim();
    const statusMessage = String(payload.message ?? '').toLowerCase();
    if (!sfxOrderId || (statusMessage && statusMessage !== 'success')) {
      throw new ShadowfaxApiError({
        message: 'Shadowfax did not accept the Hyperlocal order.',
        statusCode: 422,
        code: 'SHADOWFAX_ORDER_REJECTED',
        product: 'hyperlocal',
        retryable: false,
        providerMessage: providerMessage(payload),
      });
    }
    const trackUrlRaw = data.track_url ?? payload.track_url;
    const trackUrl = typeof trackUrlRaw === 'string' && trackUrlRaw.trim() ? trackUrlRaw.trim() : undefined;
    const rawCost = data.delivery_cost ?? payload.delivery_cost;
    const deliveryCost = typeof rawCost === 'number' && Number.isFinite(rawCost) ? rawCost : undefined;
    const rawStatus = data.status ?? payload.status;
    const providerStatus = typeof rawStatus === 'string' && rawStatus.trim() ? rawStatus.trim() : undefined;
    return {
      sfxOrderId,
      trackUrl,
      deliveryCost,
      providerStatus,
      clientOrderId: input.order_details.client_order_id,
      raw: payload,
    };
  }

  async cancelHyperlocalOrder(sfxOrderId: string, reason: string = 'cancelled_by_merchant'): Promise<Record<string, unknown>> {
    if (!sfxOrderId.trim()) throw new Error('sfxOrderId is required');
    return this.request('hyperlocal', 'api/v2/orders/' + encodeURIComponent(sfxOrderId) + '/cancel/', {
      method: 'POST',
      body: { reason },
      mutation: true,
    });
  }

  async getHyperlocalOrderStatus(sfxOrderId: string): Promise<Record<string, unknown>> {
    if (!sfxOrderId.trim()) throw new Error('sfxOrderId is required');
    return this.request('hyperlocal', 'api/v2/orders/' + encodeURIComponent(sfxOrderId) + '/status/');
  }

  async checkDedicatedStoreServiceability(
    input: DedicatedStoreServiceabilityRequest,
  ): Promise<DedicatedStoreServiceabilityResult> {
    const storeCode = String(input.store_code || '').trim();
    if (!storeCode) {
      throw new ShadowfaxApiError({
        message: 'Shadowfax store_code is required for Dedicated Store serviceability.',
        statusCode: 400,
        code: 'SHADOWFAX_INVALID_STORE_CODE',
        product: 'dedicated_store',
        retryable: false,
      });
    }
    validateCoordinate(input.drop_latitude, 'drop_latitude');
    validateCoordinate(input.drop_longitude, 'drop_longitude');
    if (!Number.isFinite(input.order_value) || input.order_value <= 0) {
      throw new ShadowfaxApiError({
        message: 'A positive order value is required for Dedicated Store serviceability.',
        statusCode: 400,
        code: 'SHADOWFAX_INVALID_ORDER_VALUE',
        product: 'dedicated_store',
        retryable: false,
      });
    }

    const payload = await this.request<Record<string, unknown>>(
      'dedicated_store',
      'api/v2/store_serviceability/',
      {
        method: 'PUT',
        body: {
          ...input,
          store_code: storeCode,
          is_nearest_rider_details_required: input.is_nearest_rider_details_required ?? true,
        },
      },
    );

    const data = asRecord(payload.data);
    const source = Object.keys(data).length > 0 ? data : payload;
    const availableRiderCount = Number(source.available_rider_count ?? 0);
    const busyRiderCount = Number(source.busy_rider_count ?? 0);
    const rawCost = source.delivery_cost;
    const deliveryCost = typeof rawCost === 'number' && Number.isFinite(rawCost) ? rawCost : null;
    const pickupRainModeFlag = Boolean(source.pickup_rain_mode_flag);
    const dropRainModeFlag = Boolean(source.drop_rain_mode_flag);
    const rainSurgeAmount = Number(source.rain_surge_amount ?? 0);
    const reason = typeof source.reason === 'string' && source.reason.trim() ? source.reason.trim() : null;
    const serviceable = source.serviceable !== false && Number.isFinite(availableRiderCount) && availableRiderCount > 0;

    const result: DedicatedStoreServiceabilityResult = {
      serviceable,
      availableRiderCount: Number.isFinite(availableRiderCount) ? availableRiderCount : 0,
      busyRiderCount: Number.isFinite(busyRiderCount) ? busyRiderCount : 0,
      deliveryCost,
      pickupRainModeFlag,
      dropRainModeFlag,
      rainSurgeAmount: Number.isFinite(rainSurgeAmount) ? rainSurgeAmount : 0,
      reason,
      checkedAt: new Date().toISOString(),
      raw: payload,
    };

    if (!result.serviceable) {
      throw new ShadowfaxApiError({
        message: result.reason || 'Shadowfax Dedicated Store has zero available riders for this delivery.',
        statusCode: 422,
        code: 'SHADOWFAX_NOT_SERVICEABLE',
        product: 'dedicated_store',
        retryable: false,
        providerMessage: result.reason ?? providerMessage(payload),
      });
    }
    return result;
  }

  async placeDedicatedStoreOrder(input: DedicatedStoreOrderRequest): Promise<{
    sfxOrderId: string;
    trackUrl?: string;
    deliveryCost?: number;
    providerStatus?: string;
    clientOrderId: string;
    storeCode: string;
    raw: Record<string, unknown>;
  }> {
    const storeCode = String(input.store_code || '').trim();
    if (!storeCode || !input.order_details?.client_order_id || !input.pickup_contact_number) {
      throw new ShadowfaxApiError({
        message: 'Dedicated Store order requires store_code, pickup_contact_number, and client_order_id.',
        statusCode: 400,
        code: 'SHADOWFAX_INVALID_ORDER',
        product: 'dedicated_store',
        retryable: false,
      });
    }
    validateCoordinate(input.customer_details.latitude, 'drop_latitude');
    validateCoordinate(input.customer_details.longitude, 'drop_longitude');

    const payload = await this.request<Record<string, unknown>>(
      'dedicated_store',
      'api/v2/stores/orders/',
      { method: 'POST', body: { ...input, store_code: storeCode }, mutation: true },
    );
    const data = asRecord(payload.data);
    const sfxOrderId = String(data.sfx_order_id ?? payload.sfx_order_id ?? '').trim();
    const statusMessage = String(payload.message ?? '').toLowerCase();
    if (!sfxOrderId || (statusMessage && statusMessage !== 'success')) {
      throw new ShadowfaxApiError({
        message: 'Shadowfax Dedicated Store did not accept the order.',
        statusCode: 422,
        code: 'SHADOWFAX_ORDER_REJECTED',
        product: 'dedicated_store',
        retryable: false,
        providerMessage: providerMessage(payload),
      });
    }
    const trackUrlRaw = data.track_url ?? payload.track_url;
    const trackUrl = typeof trackUrlRaw === 'string' && trackUrlRaw.trim() ? trackUrlRaw.trim() : undefined;
    const rawCost = data.delivery_cost ?? payload.delivery_cost;
    const deliveryCost = typeof rawCost === 'number' && Number.isFinite(rawCost) ? rawCost : undefined;
    const rawStatus = data.status ?? payload.status;
    const providerStatus = typeof rawStatus === 'string' && rawStatus.trim() ? rawStatus.trim() : undefined;
    return {
      sfxOrderId,
      trackUrl,
      deliveryCost,
      providerStatus,
      clientOrderId: input.order_details.client_order_id,
      storeCode,
      raw: payload,
    };
  }

  async getDedicatedStoreOrderStatus(sfxOrderId: string): Promise<Record<string, unknown>> {
    if (!sfxOrderId.trim()) throw new Error('sfxOrderId is required');
    return this.request('dedicated_store', 'api/v2/orders/' + encodeURIComponent(sfxOrderId) + '/status/');
  }

  async checkPincodeServiceability(
    product: 'forward' | 'reverse',
    input: ShadowfaxPincodeServiceabilityRequest,
  ): Promise<unknown> {
    const pincodes = [...new Set(input.pincodes.map((value) => normalizePincode(value, product)))];
    if (pincodes.length === 0) throw new Error('At least one pincode is required');
    return this.request(product, 'v1/clients/serviceability/', {
      query: { service: input.service, pincodes: pincodes.join(',') },
    });
  }

  async checkForwardServiceability(input: {
    readonly pickupPincode: string;
    readonly customerPincode: string;
    readonly supplyChain?: 'regular' | 'surface';
  }): Promise<{ serviceable: boolean; legs: Record<string, unknown>[] }> {
    const surface = input.supplyChain === 'surface';
    const checks = [
      { service: 'seller_pickup' as const, pincode: input.pickupPincode },
      { service: 'seller_delivery' as const, pincode: input.pickupPincode },
      { service: 'customer_delivery' as const, pincode: input.customerPincode },
    ];
    const legs = await Promise.all(checks.map(async (check) => {
      const raw = await this.checkPincodeServiceability('forward', {
        service: check.service,
        pincodes: [check.pincode],
      });
      const rows = Array.isArray(raw) ? raw : [];
      const row = rows.map(asRecord).find((candidate) => String(candidate.code) === check.pincode);
      const services = Array.isArray(row?.services) ? row.services.map((value) => String(value).toLowerCase()) : [];
      const requiredTier = check.service === 'seller_pickup'
        ? (surface ? 'Surface_Mkt' : 'Marketplace')
        : check.service === 'seller_delivery'
          ? (surface ? 'Surface_RTS' : 'RTS')
          : (surface ? 'Surface' : 'Regular');
      return {
        service: check.service,
        pincode: check.pincode,
        requiredTier,
        serviceable: services.includes(requiredTier.toLowerCase()),
        raw,
      };
    }));
    return { serviceable: legs.every((leg) => leg.serviceable), legs };
  }

  async checkReverseServiceability(input: {
    readonly customerPincode: string;
    readonly returnPincode: string;
    readonly returnType: 'seller' | 'origin';
    readonly supplyChain?: 'regular' | 'surface';
  }): Promise<{ serviceable: boolean; legs: Record<string, unknown>[] }> {
    const surface = input.supplyChain === 'surface';
    const returnService = input.returnType === 'seller' ? 'seller_delivery' : 'warehouse_return';
    const returnTier = input.returnType === 'seller'
      ? (surface ? 'Surface_RTS' : 'RTS')
      : (surface ? 'surface_RTO' : 'RTO');
    const pickupRaw = await this.checkPincodeServiceability('reverse', {
      service: 'customer_pickup',
      pincodes: [input.customerPincode],
    });
    const returnRaw = await this.checkPincodeServiceability('reverse', {
      service: returnService,
      pincodes: [input.returnPincode],
    });
    const extractServices = (raw: unknown, pincode: string) => {
      const rows = Array.isArray(raw) ? raw : [];
      const row = rows.map(asRecord).find((candidate) => String(candidate.code) === pincode);
      return Array.isArray(row?.services) ? row.services.map((value) => String(value).toLowerCase()) : [];
    };
    const pickupServices = extractServices(pickupRaw, input.customerPincode);
    const returnServices = extractServices(returnRaw, input.returnPincode);
    const pickupTier = surface ? 'Surface' : 'Regular';
    const legs = [
      {
        service: 'customer_pickup',
        pincode: input.customerPincode,
        requiredTier: pickupTier,
        serviceable: pickupServices.includes(pickupTier.toLowerCase()),
        raw: pickupRaw,
      },
      {
        service: returnService,
        pincode: input.returnPincode,
        requiredTier: returnTier,
        serviceable: returnServices.includes(returnTier.toLowerCase()),
        raw: returnRaw,
      },
    ];
    return { serviceable: legs.every((leg) => leg.serviceable), legs };
  }

  async placeForwardOrder(input: ShadowfaxForwardOrderRequest): Promise<ShadowfaxAwbResult> {
    if (!input.order_details.client_order_id.trim()) throw new Error('client_order_id is required');
    const payload = await this.request<Record<string, unknown>>(
      'forward',
      'v3/clients/orders/',
      { method: 'POST', body: input, mutation: true },
    );
    const data = asRecord(payload.data);
    const awbNumber = String(data.awb_number ?? payload.awb_number ?? '').trim();
    const message = String(payload.message ?? '').trim().toLowerCase();
    if (message !== 'success' || !awbNumber) {
      throw new ShadowfaxApiError({
        message: 'Shadowfax Forward Logistics rejected the order. HTTP 200 does not mean the shipment was accepted.',
        statusCode: 422,
        code: 'SHADOWFAX_ORDER_REJECTED',
        product: 'forward',
        retryable: false,
        providerMessage: providerMessage(payload),
      });
    }
    return { awbNumber, raw: payload };
  }

  async trackForwardOrder(awbNumber: string): Promise<Record<string, unknown>> {
    if (!awbNumber.trim()) throw new Error('awbNumber is required');
    return this.request('forward', 'v4/clients/orders/' + encodeURIComponent(awbNumber) + '/track/');
  }

  async placeReversePickupOrder(input: ShadowfaxReverseOrderRequest): Promise<ShadowfaxAwbResult> {
    if (!input.order_details.client_order_id.trim()) throw new Error('client_order_id is required');
    const payload = await this.request<Record<string, unknown>>(
      'reverse',
      'v1/clients/pickup/orders/',
      { method: 'POST', body: input, mutation: true },
    );
    const data = asRecord(payload.data);
    const awbNumber = String(data.awb_number ?? payload.awb_number ?? '').trim();
    const message = String(payload.message ?? '').trim().toLowerCase();
    if (message !== 'success' || !awbNumber) {
      throw new ShadowfaxApiError({
        message: 'Shadowfax Reverse Logistics rejected the pickup. Check the provider response before retrying.',
        statusCode: 422,
        code: 'SHADOWFAX_ORDER_REJECTED',
        product: 'reverse',
        retryable: false,
        providerMessage: providerMessage(payload),
      });
    }
    return { awbNumber, raw: payload };
  }

  async trackReversePickup(awbNumber: string): Promise<Record<string, unknown>> {
    if (!awbNumber.trim()) throw new Error('awbNumber is required');
    return this.request('reverse', 'v4/clients/requests/' + encodeURIComponent(awbNumber));
  }

  verifyWebhookSecret(candidate: string | undefined): boolean {
    const expected = this.config.webhookSecret;
    if (!expected || !candidate) return false;
    const left = Buffer.from(expected);
    const right = Buffer.from(candidate);
    return left.length === right.length && timingSafeEqual(left, right);
  }
}

export function createShadowfaxClient(options?: ConstructorParameters<typeof ShadowfaxClient>[0]): ShadowfaxClient {
  return new ShadowfaxClient(options);
}

export function verifyShadowfaxWebhookAuthorization(
  product: ShadowfaxProduct,
  candidate: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const key = product === 'hyperlocal' || product === 'dedicated_store'
    ? 'SHADOWFAX_HYPERLOCAL_WEBHOOK_AUTHORIZATION'
    : product === 'forward'
      ? 'SHADOWFAX_FORWARD_WEBHOOK_AUTHORIZATION'
      : 'SHADOWFAX_REVERSE_WEBHOOK_AUTHORIZATION';
  const expected = env[key]?.trim() || env.SHADOWFAX_WEBHOOK_AUTHORIZATION?.trim();
  if (!expected || !candidate) return false;
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(candidate.trim(), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
