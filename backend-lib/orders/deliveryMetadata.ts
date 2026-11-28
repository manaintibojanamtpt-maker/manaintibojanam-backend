export type DeliveryAssignmentStatus =
  | 'unassigned'
  | 'partner_assigned'
  | 'rider_assigned'
  | 'cleared';

export interface CanonicalDeliveryMetadata {
  readonly partnerCode: string | null;
  readonly partnerName: string | null;
  readonly riderName: string | null;
  readonly riderPhone: string | null;
  readonly trackingUrl: string | null;
  readonly estimatedDeliveryMinutes: number | null;
  readonly deliveryInstructions: string | null;
  readonly assignmentStatus: DeliveryAssignmentStatus;
  readonly lastUpdatedAt: string;
  readonly updatedBy: string | null;
}

export interface DeliveryMetadataInput {
  readonly partnerCode?: unknown;
  readonly partnerName?: unknown;
  readonly deliveryPartner?: unknown;
  readonly riderName?: unknown;
  readonly riderPhone?: unknown;
  readonly trackingUrl?: unknown;
  readonly trackingLink?: unknown;
  readonly estimatedDeliveryMinutes?: unknown;
  readonly deliveryInstructions?: unknown;
  readonly clear?: unknown;
}

const PARTNER_CODE_MAP: Record<string, { code: string; name: string }> = {
  rapido: { code: 'rapido', name: 'Rapido' },
  uber: { code: 'uber', name: 'Uber' },
  porter: { code: 'porter', name: 'Porter' },
  dunzo: { code: 'dunzo', name: 'Dunzo' },
  shadowfax: { code: 'shadowfax', name: 'Shadowfax' },
  shadowfox: { code: 'shadowfax', name: 'Shadowfax' },
  self_pickup: { code: 'self_pickup', name: 'Self Pickup' },
  'self pickup': { code: 'self_pickup', name: 'Self Pickup' },
  own_delivery: { code: 'own_delivery', name: 'Manual / Own Delivery' },
  'manual / own delivery': { code: 'own_delivery', name: 'Manual / Own Delivery' },
  other: { code: 'other', name: 'Other' },
};

const MAX_RIDER_NAME_LENGTH = 80;
const MAX_INSTRUCTIONS_LENGTH = 240;
const MAX_TRACKING_URL_LENGTH = 512;
const MAX_ETA_MINUTES = 240;

export class DeliveryValidationError extends Error {
  readonly statusCode = 400;
  readonly code = 'INVALID_DELIVERY_METADATA';

  constructor(message: string) {
    super(message);
    this.name = 'DeliveryValidationError';
  }
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function assertNoHtml(value: string, fieldLabel: string): void {
  if (/[<>]/.test(value)) {
    throw new DeliveryValidationError(`${fieldLabel} must not contain HTML tags`);
  }
}

export function normalizePartner(
  partnerCodeInput: unknown,
  partnerNameInput: unknown,
): { partnerCode: string | null; partnerName: string | null } {
  const rawCode = cleanText(partnerCodeInput);
  const rawName = cleanText(partnerNameInput);
  const candidate = rawCode ?? rawName;

  if (!candidate) {
    return { partnerCode: null, partnerName: null };
  }

  assertNoHtml(candidate, 'Delivery partner');
  if (candidate.length > 60) {
    throw new DeliveryValidationError('Delivery partner name is too long');
  }

  const lower = candidate.toLowerCase();
  const known = PARTNER_CODE_MAP[lower];
  if (known) {
    return {
      partnerCode: known.code,
      partnerName: rawName && known.code === 'other' ? rawName : known.name,
    };
  }

  for (const [key, mapped] of Object.entries(PARTNER_CODE_MAP)) {
    if (key.length >= 4 && lower.includes(key)) {
      return {
        partnerCode: mapped.code,
        partnerName: rawName ?? mapped.name,
      };
    }
  }

  return {
    partnerCode: 'other',
    partnerName: rawName ?? candidate,
  };
}

export function normalizeRiderName(value: unknown): string | null {
  const text = cleanText(value);
  if (!text) return null;
  assertNoHtml(text, 'Rider name');
  if (text.length > MAX_RIDER_NAME_LENGTH) {
    throw new DeliveryValidationError(`Rider name must be ${MAX_RIDER_NAME_LENGTH} characters or less`);
  }
  return text;
}

export function normalizeRiderPhone(value: unknown): string | null {
  const text = cleanText(value);
  if (!text) return null;
  assertNoHtml(text, 'Rider phone');

  const digits = text.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) {
    throw new DeliveryValidationError('Rider phone must be a valid 10 to 15 digit phone number');
  }

  if (digits.length === 10) {
    return digits;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+${digits}`;
  }
  return `+${digits}`;
}

export function normalizeTrackingUrl(value: unknown): string | null {
  const text = cleanText(value);
  if (!text) return null;
  assertNoHtml(text, 'Tracking URL');
  if (text.length > MAX_TRACKING_URL_LENGTH) {
    throw new DeliveryValidationError('Tracking URL is too long');
  }

  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new DeliveryValidationError('Tracking URL must be a valid https:// URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new DeliveryValidationError('Tracking URL must use https://');
  }

  return parsed.toString();
}

export function normalizeEtaMinutes(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num <= 0 || num > MAX_ETA_MINUTES) {
    throw new DeliveryValidationError(`Estimated delivery minutes must be an integer between 1 and ${MAX_ETA_MINUTES}`);
  }
  return num;
}

export function normalizeDeliveryInstructions(value: unknown): string | null {
  const text = cleanText(value);
  if (!text) return null;
  assertNoHtml(text, 'Delivery instructions');
  if (text.length > MAX_INSTRUCTIONS_LENGTH) {
    throw new DeliveryValidationError(
      `Delivery instructions must be ${MAX_INSTRUCTIONS_LENGTH} characters or less`,
    );
  }
  return text;
}

export function validateAndBuildDeliveryMetadata(
  input: DeliveryMetadataInput,
  actorUid: string | null,
  nowIso = new Date().toISOString(),
): CanonicalDeliveryMetadata {
  if (input.clear === true) {
    return {
      partnerCode: null,
      partnerName: null,
      riderName: null,
      riderPhone: null,
      trackingUrl: null,
      estimatedDeliveryMinutes: null,
      deliveryInstructions: null,
      assignmentStatus: 'cleared',
      lastUpdatedAt: nowIso,
      updatedBy: actorUid,
    };
  }

  const { partnerCode, partnerName } = normalizePartner(
    input.partnerCode,
    input.partnerName ?? input.deliveryPartner,
  );
  const riderName = normalizeRiderName(input.riderName);
  const riderPhone = normalizeRiderPhone(input.riderPhone);
  const trackingUrl = normalizeTrackingUrl(input.trackingUrl ?? input.trackingLink);
  const estimatedDeliveryMinutes = normalizeEtaMinutes(input.estimatedDeliveryMinutes);
  const deliveryInstructions = normalizeDeliveryInstructions(input.deliveryInstructions);

  const assignmentStatus: DeliveryAssignmentStatus =
    riderName || riderPhone
      ? 'rider_assigned'
      : partnerName || trackingUrl
        ? 'partner_assigned'
        : 'unassigned';

  return {
    partnerCode,
    partnerName,
    riderName,
    riderPhone,
    trackingUrl,
    estimatedDeliveryMinutes,
    deliveryInstructions,
    assignmentStatus,
    lastUpdatedAt: nowIso,
    updatedBy: actorUid,
  };
}

export function sanitizeHttpsUrlForRead(value: unknown): string | undefined {
  const text = cleanText(value);
  if (!text) return undefined;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}
