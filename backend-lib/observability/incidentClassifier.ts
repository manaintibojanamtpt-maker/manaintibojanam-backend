import { createHash } from 'node:crypto';
import { normalizeRoutePath, redactSensitiveText } from './traceContext.js';

export type IncidentCategory =
  | 'FRONTEND_ERROR'
  | 'BACKEND_ERROR'
  | 'API_FAILURE'
  | 'AUTHENTICATION_ERROR'
  | 'AUTHORIZATION_FAILURE'
  | 'FIRESTORE_ERROR'
  | 'PAYMENT_FAILURE'
  | 'WEBHOOK_FAILURE'
  | 'ORDER_PROCESSING_FAILURE'
  | 'TENANT_ISOLATION_ERROR'
  | 'AI_PROVIDER_FAILURE'
  | 'VOICE_RECOGNITION_ERROR'
  | 'NOTIFICATION_FAILURE'
  | 'NETWORK_FAILURE'
  | 'TIMEOUT'
  | 'PERFORMANCE_DEGRADATION'
  | 'DEPLOYMENT_REGRESSION'
  | 'PWA_OFFLINE_FAILURE'
  | 'MOBILE_CRASH'
  | 'POS_SYNC_FAILURE'
  | 'SECURITY_EVENT'
  | 'TELEMETRY_SOURCE_FAILURE';

export type IncidentSeverityLevel = 'SEV-1' | 'SEV-2' | 'SEV-3' | 'SEV-4' | 'INFO';

export type IncidentLifecycleState =
  | 'DETECTED'
  | 'CLASSIFIED'
  | 'INVESTIGATING'
  | 'REMEDIATING'
  | 'VERIFYING'
  | 'RESOLVED'
  | 'ACKNOWLEDGED'
  | 'ESCALATED'
  | 'BLOCKED'
  | 'REOPENED'
  | 'FALSE_POSITIVE'
  | 'SUPPRESSED';

export interface ClassificationInput {
  type?: string;
  message?: string;
  stack?: string;
  route?: string;
  method?: string;
  statusCode?: number;
  service?: string;
  application?: string;
  operation?: string;
  errorCode?: string;
  impactedTenants?: number;
  occurrences?: number;
}

export interface ClassifiedIncident {
  category: IncidentCategory;
  severity: IncidentSeverityLevel;
  fingerprint: string;
  normalizedMessage: string;
  normalizedRoute: string;
  isExpectedSecurityDenial: boolean;
  ignoreAsNoise: boolean;
}

export function classifyIncident(input: ClassificationInput): ClassifiedIncident {
  const msg = redactSensitiveText(input.message || input.type || 'Unknown error');
  const lower = `${input.type || ''} ${msg} ${input.route || ''} ${input.errorCode || ''}`.toLowerCase();
  const route = input.route ? normalizeRoutePath(input.route) : '/';
  const status = input.statusCode;

  // OPTIONS 204 preflight is never an error
  if (input.method?.toUpperCase() === 'OPTIONS' && (status === 204 || status === 200)) {
    return {
      category: 'API_FAILURE',
      severity: 'INFO',
      fingerprint: buildErrorFingerprint({ category: 'API_FAILURE', message: 'OPTIONS_PREFLIGHT', route, service: input.service }),
      normalizedMessage: msg,
      normalizedRoute: route,
      isExpectedSecurityDenial: false,
      ignoreAsNoise: true,
    };
  }

  let category: IncidentCategory = 'BACKEND_ERROR';
  let isExpectedSecurityDenial = false;

  if (status === 401 || lower.includes('unauthorized') || lower.includes('auth/')) {
    category = 'AUTHENTICATION_ERROR';
    isExpectedSecurityDenial = status === 401;
  } else if (status === 403 || lower.includes('forbidden') || lower.includes('permission-denied')) {
    category = lower.includes('firestore') ? 'FIRESTORE_ERROR' : 'AUTHORIZATION_FAILURE';
    isExpectedSecurityDenial = status === 403;
  } else if (lower.includes('tenant') && lower.includes('isolation')) {
    category = 'TENANT_ISOLATION_ERROR';
  } else if (lower.includes('firestore') || lower.includes('failed_precondition') || lower.includes('resource-exhausted') || lower.includes('quota')) {
    category = 'FIRESTORE_ERROR';
  } else if (lower.includes('webhook')) {
    category = 'WEBHOOK_FAILURE';
  } else if (lower.includes('razorpay') || lower.includes('payment') || lower.includes('upi')) {
    category = 'PAYMENT_FAILURE';
  } else if (lower.includes('sarvam') || lower.includes('voice') || lower.includes('stt') || lower.includes('tts')) {
    category = lower.includes('recognition') || lower.includes('stt') ? 'VOICE_RECOGNITION_ERROR' : 'AI_PROVIDER_FAILURE';
  } else if (lower.includes('timeout') || lower.includes('etimedout') || status === 504) {
    category = 'TIMEOUT';
  } else if (lower.includes('offline') || lower.includes('service worker') || lower.includes('sw.js')) {
    category = 'PWA_OFFLINE_FAILURE';
  } else if (lower.includes('order')) {
    category = 'ORDER_PROCESSING_FAILURE';
  } else if (input.application === 'orderbhojan-pwa' || input.application === 'bhojanos-web' || lower.includes('react') || lower.includes('typeerror')) {
    category = 'FRONTEND_ERROR';
  } else if (lower.includes('telemetry') || lower.includes('source unavailable')) {
    category = 'TELEMETRY_SOURCE_FAILURE';
  } else if (status && status >= 500) {
    category = 'API_FAILURE';
  }

  let severity: IncidentSeverityLevel = 'SEV-3';
  if (isExpectedSecurityDenial) {
    severity = 'INFO';
  } else if (
    category === 'TENANT_ISOLATION_ERROR' ||
    category === 'SECURITY_EVENT' ||
    (category === 'PAYMENT_FAILURE' && (input.occurrences ?? 1) >= 3) ||
    (input.impactedTenants ?? 1) >= 3
  ) {
    severity = 'SEV-1';
  } else if (
    category === 'PAYMENT_FAILURE' ||
    category === 'ORDER_PROCESSING_FAILURE' ||
    category === 'FIRESTORE_ERROR' ||
    category === 'API_FAILURE'
  ) {
    severity = 'SEV-2';
  } else if (category === 'PWA_OFFLINE_FAILURE' || category === 'TIMEOUT') {
    severity = 'SEV-3';
  }

  const fingerprint = buildErrorFingerprint({
    category,
    message: msg,
    route,
    service: input.service || 'bhojanos-backend',
    operation: input.operation,
    errorCode: input.errorCode,
    stack: input.stack,
  });

  return {
    category,
    severity,
    fingerprint,
    normalizedMessage: msg,
    normalizedRoute: route,
    isExpectedSecurityDenial,
    ignoreAsNoise: false,
  };
}

export function buildErrorFingerprint(params: {
  category: IncidentCategory;
  message: string;
  route?: string;
  service?: string;
  operation?: string;
  errorCode?: string;
  stack?: string;
}): string {
  const scrubbedMsg = redactSensitiveText(
    params.message.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid'),
  )
    .replace(/\b\d{4,}\b/g, ':num')
    .slice(0, 180);
  const firstFrame = (params.stack || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('at ')) || '';

  const key = [
    params.category,
    params.service || 'bhojanos-backend',
    normalizeRoutePath(params.route || '/'),
    params.operation || '',
    params.errorCode || '',
    scrubbedMsg,
    firstFrame,
  ].join('|');

  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}
