/**
 * Samvaad Sales & Onboarding Assistant Payload Mapper & Consent Evaluator
 *
 * Maps Sarvam Samvaad snake_case output variables to the canonical BhojanOS
 * lead-registration schema and enforces explicit affirmative consent rules.
 */

import {
  evaluateAutomatedVoiceCallConsent,
  type AutomatedVoiceConsentEvidence,
  type AutomatedVoiceConsentSource,
  type AutomatedVoiceConsentStatus,
} from './automatedVoiceConsentEvaluator.js';

export type NormalizedConsent = 'GRANTED' | 'DECLINED' | 'NOT_ASKED';

const AFFIRMATIVE_CONSENT_PHRASES = new Set([
  'granted',
  'yes',
  'yes, i agree',
  'i agree',
  'sure',
  'okay',
  'ok',
  'yeah',
  'yep',
  'please do',
  'go ahead',
  'అవును',
  'సరే',
  'हाँ',
  'हां',
  'जी',
  'ठीक है',
  'हो',
  'होय',
]);

const DECLINED_CONSENT_PHRASES = new Set([
  'declined',
  'denied',
  'no',
  'nope',
  'nah',
  'dont',
  "don't",
  'do not',
  'not interested',
  'వద్దు',
  'నహి',
  'नहीं',
  'नाही',
  'नको',
]);

export function evaluateExplicitConsent(rawConsent: unknown): NormalizedConsent {
  if (typeof rawConsent !== 'string') return 'NOT_ASKED';
  const normalized = rawConsent.trim().toLowerCase();
  if (!normalized || normalized === 'not_asked' || normalized === 'unknown') {
    return 'NOT_ASKED';
  }
  if (AFFIRMATIVE_CONSENT_PHRASES.has(normalized)) {
    return 'GRANTED';
  }
  if (DECLINED_CONSENT_PHRASES.has(normalized)) {
    return 'DECLINED';
  }
  return 'DECLINED';
}

export interface MappedSamvaadLeadPayload {
  customerName?: unknown;
  businessName?: unknown;
  businessType?: unknown;
  city?: unknown;
  outletCount?: unknown;
  currentPos?: unknown;
  primaryPainPoint?: unknown;
  interestedFeatures?: unknown;
  mobileNumber?: unknown;
  contactPreference?: unknown;
  contactConsent: NormalizedConsent;
  automatedVoiceCallConsent: AutomatedVoiceConsentStatus;
  automatedVoiceCallConsentSource: AutomatedVoiceConsentSource;
  automatedVoiceCallConsentTextVersion: string | null;
  automatedVoiceCallPurpose: string | null;
  automatedVoiceCallConsentEvidence: AutomatedVoiceConsentEvidence | null;
  preferredContactTime?: unknown;
  leadTemperature?: unknown;
  leadSummary?: unknown;
  callSummary?: unknown;
  interactionId?: unknown;
  source: string;
  channel: string;
}

export function mapSamvaadVariablesToLeadPayload(
  raw: Record<string, unknown>,
): MappedSamvaadLeadPayload {
  const vars =
    raw.output_variables && typeof raw.output_variables === 'object'
      ? (raw.output_variables as Record<string, unknown>)
      : raw;

  const interactionId =
    vars.interactionId ??
    vars.interaction_id ??
    raw.interactionId ??
    raw.interaction_id ??
    raw.call_id ??
    raw.session_id;

  const rawChannel =
    vars.channel ?? raw.channel ?? 'inbound_telephone';

  const rawSource =
    vars.source ?? raw.source ?? 'sarvam_samvaad';

  const autoConsentResult = evaluateAutomatedVoiceCallConsent({
    rawConsent:
      vars.automatedVoiceCallConsent ??
      vars.automated_voice_call_consent ??
      vars.aiCallConsent ??
      vars.ai_call_consent ??
      raw.automatedVoiceCallConsent ??
      raw.automated_voice_call_consent,
    rawSource:
      vars.automatedVoiceCallConsentSource ??
      vars.automated_voice_call_consent_source ??
      rawChannel,
    rawQuestionAsked:
      vars.automatedVoiceCallConsentQuestion ??
      vars.automated_voice_call_consent_question ??
      vars.consentQuestion ??
      vars.consent_question,
    rawCustomerResponse:
      vars.automatedVoiceCallConsentResponse ??
      vars.automated_voice_call_consent_response ??
      vars.consentResponse ??
      vars.consent_response,
    rawTranscript:
      raw.interaction_transcript ??
      raw.interactionTranscript ??
      vars.interaction_transcript ??
      vars.interactionTranscript ??
      raw.transcript,
    rawLanguage:
      vars.preferredLanguage ??
      vars.preferred_language ??
      vars.language ??
      raw.language,
    doNotCallRequested: vars.doNotCallRequested ?? vars.do_not_call_requested,
    interactionId: typeof interactionId === 'string' ? interactionId : null,
  });

  return {
    customerName: vars.customerName ?? vars.customer_name,
    businessName: vars.businessName ?? vars.business_name,
    businessType: vars.businessType ?? vars.business_type,
    city: vars.city,
    outletCount: vars.outletCount ?? vars.outlet_count,
    currentPos: vars.currentPos ?? vars.current_pos,
    primaryPainPoint: vars.primaryPainPoint ?? vars.primary_pain_point,
    interestedFeatures: vars.interestedFeatures ?? vars.interested_features,
    mobileNumber: vars.mobileNumber ?? vars.mobile_number,
    contactPreference: vars.contactPreference ?? vars.contact_preference,
    contactConsent: evaluateExplicitConsent(vars.contactConsent ?? vars.contact_consent),
    automatedVoiceCallConsent: autoConsentResult.status,
    automatedVoiceCallConsentSource: autoConsentResult.source,
    automatedVoiceCallConsentTextVersion: autoConsentResult.textVersion,
    automatedVoiceCallPurpose: autoConsentResult.purpose,
    automatedVoiceCallConsentEvidence: autoConsentResult.evidence,
    preferredContactTime: vars.preferredContactTime ?? vars.preferred_contact_time,
    leadTemperature: vars.leadTemperature ?? vars.lead_temperature,
    leadSummary: vars.leadSummary ?? vars.lead_summary ?? raw.leadSummary ?? raw.lead_summary,
    callSummary: vars.callSummary ?? vars.call_summary ?? raw.callSummary ?? raw.call_summary,
    interactionId,
    source: typeof rawSource === 'string' && rawSource.trim() ? rawSource.trim() : 'sarvam_samvaad',
    channel: typeof rawChannel === 'string' && rawChannel.trim() ? rawChannel.trim() : 'inbound_telephone',
  };
}
