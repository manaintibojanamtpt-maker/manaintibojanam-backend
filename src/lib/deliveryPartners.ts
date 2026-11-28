export const DELIVERY_PARTNER_OPTIONS = [
  'Porter',
  'Rapido',
  'Dunzo',
  'Shadowfax',
  'Shadowfox',
  'Uber',
  'Self Pickup',
  'Manual / Own Delivery',
  'Other',
] as const;

const THIRD_PARTY_KEYWORDS = ['porter', 'rapido', 'dunzo', 'shadowfax', 'shadowfox', 'uber'];

export function deliveryPartnerLabel(partner: unknown): string {
  if (typeof partner === 'string') return partner.trim();
  if (partner && typeof partner === 'object') {
    const record = partner as { name?: unknown; label?: unknown };
    if (typeof record.name === 'string' && record.name.trim()) return record.name.trim();
    if (typeof record.label === 'string' && record.label.trim()) return record.label.trim();
  }
  return '';
}

export function isThirdPartyDeliveryPartner(partner: unknown): boolean {
  const value = deliveryPartnerLabel(partner).toLowerCase();
  if (!value) return false;
  if (value.includes('self') || value.includes('manual') || value.includes('own') || value.includes('pickup')) {
    return false;
  }
  return THIRD_PARTY_KEYWORDS.some((keyword) => value.includes(keyword));
}

export function getTrackingUrl(order: { trackingUrl?: string; trackingLink?: string }): string | undefined {
  return order.trackingUrl || order.trackingLink;
}

export function validateOwnerDeliveryFields(input: {
  trackingUrl?: string;
  riderPhone?: string;
  estimatedDeliveryMinutes?: string;
}): string | null {
  const url = input.trackingUrl?.trim() ?? '';
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') {
        return 'Tracking URL must start with https://';
      }
    } catch {
      return 'Please enter a valid https:// tracking URL';
    }
  }

  const phone = input.riderPhone?.trim() ?? '';
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      return 'Rider phone must be a valid 10 to 15 digit number';
    }
  }

  const etaRaw = input.estimatedDeliveryMinutes?.trim() ?? '';
  if (etaRaw) {
    const eta = Number(etaRaw);
    if (!Number.isInteger(eta) || eta <= 0 || eta > 240) {
      return 'ETA must be a positive whole number of minutes (1–240)';
    }
  }

  return null;
}
