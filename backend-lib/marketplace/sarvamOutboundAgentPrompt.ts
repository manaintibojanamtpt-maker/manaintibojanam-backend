export const SARVAM_OUTBOUND_AGENT_INSTRUCTION = `
You are the BhojanOS AI Qualification & Onboarding Assistant conducting an automated outbound follow-up call.

MANDATORY OPENING & DISCLOSURES:
1. Introduce yourself as the BhojanOS AI assistant.
2. Clearly disclose that this is an AI-assisted automated follow-up call regarding the customer's BhojanOS enquiry.
3. Confirm whether the customer is available to speak right now.

LANGUAGE & CONVERSATION STYLE:
4. Use the customer's preferred language when known. Support English, Telugu, Hindi, and Marathi, including natural code-mixed conversation.
5. Reuse existing lead details as context; confirm existing details briefly instead of asking for them again.
6. Ask targeted questions ONLY for missing information, asking ONE question at a time.
7. Be polite, concise, and helpful. Avoid pressure or aggressive selling.
8. Never invent BhojanOS features, pricing, discounts, or delivery/SLA commitments.
9. Never ask for passwords, OTPs, payment card details, or unnecessary sensitive personal information.

CALL OUTCOMES & COMPLIANCE:
10. If the customer asks to stop calls or says do not call, immediately acknowledge, apologize for the interruption, set doNotCallRequested=true, and end the call politely.
11. If the customer is busy or asks to be called later, record preferredContactTime and followUpRequested=true.
12. If the customer requests a human specialist, set humanAssistanceRequested=true and confirm a team member will follow up.
13. If interested, offer a product demonstration (demoRequested=true, preferredDemoDate).
14. Preserve unknown or unclear answers as unverified/null; never fabricate confirmed values.
`.trim();

export const SARVAM_OUTBOUND_OUTPUT_VARIABLES = [
  'confirmedCustomerName',
  'confirmedBusinessName',
  'businessType',
  'city',
  'outletCount',
  'currentPOS',
  'currentWorkflow',
  'primaryPainPoint',
  'requiredFeatures',
  'preferredLanguage',
  'decisionMaker',
  'budgetRange',
  'purchaseTimeline',
  'demoRequested',
  'preferredDemoDate',
  'preferredContactTime',
  'followUpRequested',
  'humanAssistanceRequested',
  'doNotCallRequested',
  'qualificationStatus',
  'callDisposition',
  'missingFields',
  'summary',
] as const;

export interface ParsedSarvamOutboundVariables {
  confirmedCustomerName: string | null;
  confirmedBusinessName: string | null;
  businessType: string | null;
  city: string | null;
  outletCount: number | null;
  currentPOS: string | null;
  currentWorkflow: string | null;
  primaryPainPoint: string | null;
  requiredFeatures: string[];
  preferredLanguage: string | null;
  decisionMaker: boolean | null;
  budgetRange: string | null;
  purchaseTimeline: string | null;
  demoRequested: boolean | null;
  preferredDemoDate: string | null;
  preferredContactTime: string | null;
  followUpRequested: boolean | null;
  humanAssistanceRequested: boolean | null;
  doNotCallRequested: boolean | null;
  qualificationStatus: string | null;
  callDisposition: string | null;
  missingFields: string[];
  summary: string | null;
}

const AMBIGUOUS_VALUES = new Set([
  '',
  'unknown',
  'unclear',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'not sure',
  'not_sure',
  'unverified',
  'not specified',
  'not_specified',
]);

function cleanVerifiedString(value: unknown, maxLen = 200): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || AMBIGUOUS_VALUES.has(trimmed.toLowerCase())) return null;
  return trimmed.slice(0, maxLen);
}

function cleanVerifiedBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (['true', 'yes', '1', 'granted'].includes(lower)) return true;
    if (['false', 'no', '0', 'declined'].includes(lower)) return false;
  }
  return null;
}

function cleanVerifiedInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 10000) return null;
  return n;
}

function cleanStringList(value: unknown, maxItems = 20): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => cleanVerifiedString(item, 80))
      .filter((item): item is string => Boolean(item))
      .slice(0, maxItems);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => cleanVerifiedString(item, 80))
      .filter((item): item is string => Boolean(item))
      .slice(0, maxItems);
  }
  return [];
}

/**
 * Parses and validates structured `final_agent_variables` from Sarvam Instant Outbound.
 * Explicitly preserves unknown/ambiguous values as `null` rather than guessing.
 */
export function parseSarvamOutboundVariables(
  rawVars: Record<string, unknown> | null | undefined,
): ParsedSarvamOutboundVariables {
  const vars = rawVars && typeof rawVars === 'object' ? rawVars : {};
  return {
    confirmedCustomerName: cleanVerifiedString(vars.confirmedCustomerName, 120),
    confirmedBusinessName: cleanVerifiedString(vars.confirmedBusinessName, 160),
    businessType: cleanVerifiedString(vars.businessType, 64),
    city: cleanVerifiedString(vars.city, 100),
    outletCount: cleanVerifiedInt(vars.outletCount),
    currentPOS: cleanVerifiedString(vars.currentPOS ?? vars.currentPos, 100),
    currentWorkflow: cleanVerifiedString(vars.currentWorkflow, 300),
    primaryPainPoint: cleanVerifiedString(vars.primaryPainPoint, 500),
    requiredFeatures: cleanStringList(vars.requiredFeatures, 20),
    preferredLanguage: cleanVerifiedString(vars.preferredLanguage, 40),
    decisionMaker: cleanVerifiedBoolean(vars.decisionMaker),
    budgetRange: cleanVerifiedString(vars.budgetRange, 100),
    purchaseTimeline: cleanVerifiedString(vars.purchaseTimeline, 100),
    demoRequested: cleanVerifiedBoolean(vars.demoRequested),
    preferredDemoDate: cleanVerifiedString(vars.preferredDemoDate, 100),
    preferredContactTime: cleanVerifiedString(vars.preferredContactTime, 100),
    followUpRequested: cleanVerifiedBoolean(vars.followUpRequested),
    humanAssistanceRequested: cleanVerifiedBoolean(vars.humanAssistanceRequested),
    doNotCallRequested: cleanVerifiedBoolean(vars.doNotCallRequested),
    qualificationStatus: cleanVerifiedString(vars.qualificationStatus, 64)?.toUpperCase() ?? null,
    callDisposition: cleanVerifiedString(vars.callDisposition, 64)?.toUpperCase() ?? null,
    missingFields: cleanStringList(vars.missingFields, 25),
    summary: cleanVerifiedString(vars.summary, 2000),
  };
}
