/**
 * Automated AI Voice Call Consent Evaluator & Evidence Extractor
 *
 * Strictly separates general `contactConsent` and `preferredContactTime` from
 * `automatedVoiceCallConsent`. Never infers automated-call permission from
 * generic contact consent, callback availability ("anytime"), or ambiguous text.
 */

export type AutomatedVoiceConsentStatus = 'GRANTED' | 'REVOKED' | 'NOT_ASKED';
export type AutomatedVoiceConsentSource = 'website' | 'inbound_voice' | 'manual' | null;

export const AUTOMATED_VOICE_CALL_CONSENT_VERSION = 'bhojanos_ai_call_v1';
export const AUTOMATED_VOICE_CALL_PURPOSE =
  'Automated BhojanOS AI sales qualification & demo follow-up call';

export const INBOUND_AUTOMATED_CONSENT_PROMPTS = {
  en: "May BhojanOS's automated AI assistant call you on this number for a product demonstration or follow-up? You may decline or ask us not to call.",
  te: 'ప్రొడక్ట్ డెమో లేదా ఫాలో-అప్ కోసం BhojanOS ఆటోమేటెడ్ AI అసిస్టెంట్ మీకు ఈ నంబర్‌కు కాల్ చేయవచ్చా? మీరు వద్దనుకుంటే నిరాకరించవచ్చు.',
  hi: 'क्या BhojanOS का ऑटोमेटेड AI असिस्टेंट प्रोडक्ट डेमो या फॉलो-अप के लिए आपको इस नंबर पर कॉल कर सकता है? आप चाहें तो मना कर सकते हैं।',
  mr: 'प्रॉडक्ट डेमो किंवा फॉलो-अपसाठी BhojanOS चा ऑटोमेटेड AI असिस्टंट तुम्हाला या नंबरवर कॉल करू शकतो का? तुम्ही नकार देऊ शकता.',
} as const;

export interface AutomatedVoiceConsentEvidence {
  interactionId: string;
  questionAsked: string;
  customerResponse: string;
  detectedLanguage: string;
  capturedAt: string;
  source: string;
}

export interface AutomatedVoiceConsentResult {
  status: AutomatedVoiceConsentStatus;
  source: AutomatedVoiceConsentSource;
  textVersion: string | null;
  purpose: string | null;
  evidence: AutomatedVoiceConsentEvidence | null;
}

interface TranscriptTurn {
  speaker: 'assistant' | 'customer' | 'unknown';
  text: string;
}

const AI_CALL_QUESTION_PATTERNS = [
  /automated\s+(?:ai\s+)?(?:voice\s+)?(?:call|assistant|follow[\s-]?up)/i,
  /\bai\s+(?:voice\s+)?assistant\s+(?:can\s+)?call/i,
  /\bai[\s-]assisted\s+(?:phone\s+)?call/i,
  /(?:permission|consent|may\s+i|can)\s+.*\bai\b.*\bcall/i,
  /ఆటోమేటెడ్\s*ai|ai\s*అసిస్టెంట్.*కాల్/i,
  /ऑटोमेटेड\s*ai|ai\s*असिस्टेंट.*कॉल/i,
  /ऑटोमेटेड\s*ai|ai\s*असिस्टंट.*कॉल/i,
  /\bai\b.*(?:call\s+chey|call\s+kar|kol\s+kar)/i,
];

const CALLBACK_TIME_ONLY_PATTERNS = [
  /what\s+time|preferred\s+(?:time|callback)|when\s+(?:should|can)\s+we\s+(?:call|reach)/i,
  /convenient\s+time/i,
];

const WITHDRAWAL_OR_DNC_PATTERNS = [
  /\b(?:do\s+not\s+call|don'?t\s+call|stop\s+calling|no\s+automated\s+calls?|opt\s+out|unsubscribe|remove\s+my\s+number|never\s+call)\b/i,
  /కాల్\s*చేయకండి|వద్దు\s*కాల్/i,
  /कॉल\s*मत\s*(?:करना|करो|कीजिए)|कॉल\s*नको/i,
  /\bcall\s+(?:mat\s+kar|nakko|vaddu)\b/i,
];

const AFFIRMATIVE_PATTERNS = [
  /\b(?:yes|yeah|yep|yup|sure|okay|ok|granted|agree|agreed|please\s+do|go\s+ahead|fine|definitely|absolutely|of\s+course)\b/i,
  /\bcall\s+anytime\b|\banytime\s+is\s+fine\b|\bany\s+time\b/i,
  /అవును|సరే|చేయండి|పర్వాలేదు/i,
  /हाँ|हां|जी|ठीक\s*है|कर\s*सकते\s*हैं|ज़रूर/i,
  /होय|हो|चालेल|करा|नक्की/i,
  /\b(?:haan|ha|ho|hoy|avunu|sare|theek\s+hai|kar\s+sakte|cheyandi)\b/i,
];

const NEGATIVE_PATTERNS = [
  /\b(?:no|nope|nah|decline|declined|denied|don'?t|do\s+not|not\s+interested|never)\b/i,
  /వద్దు|కాదు/i,
  /नहीं|मत/i,
  /नाही|नको/i,
];

function isAutomatedCallQuestion(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (CALLBACK_TIME_ONLY_PATTERNS.some((p) => p.test(clean)) && !AI_CALL_QUESTION_PATTERNS.some((p) => p.test(clean))) {
    return false;
  }
  return AI_CALL_QUESTION_PATTERNS.some((p) => p.test(clean));
}

function classifyCustomerReply(text: string): 'AFFIRMATIVE' | 'NEGATIVE' | 'AMBIGUOUS' {
  const clean = text.trim();
  if (!clean) return 'AMBIGUOUS';
  if (WITHDRAWAL_OR_DNC_PATTERNS.some((p) => p.test(clean))) return 'NEGATIVE';
  if (NEGATIVE_PATTERNS.some((p) => p.test(clean))) return 'NEGATIVE';
  if (AFFIRMATIVE_PATTERNS.some((p) => p.test(clean))) return 'AFFIRMATIVE';
  return 'AMBIGUOUS';
}

function detectLanguageHint(text: string, explicitLang?: unknown): string {
  if (typeof explicitLang === 'string' && explicitLang.trim()) {
    return explicitLang.trim();
  }
  if (/[\u0C00-\u0C7F]/.test(text)) return 'te';
  if (/[\u0900-\u097F]/.test(text)) return 'hi_or_mr';
  return 'en';
}

export function normalizeTranscriptTurns(rawTranscript: unknown): TranscriptTurn[] {
  if (!rawTranscript) return [];

  if (Array.isArray(rawTranscript)) {
    return rawTranscript
      .map((item): TranscriptTurn | null => {
        if (!item || typeof item !== 'object') return null;
        const rec = item as Record<string, unknown>;
        const roleRaw = String(rec.speaker ?? rec.role ?? rec.sender ?? '').trim().toLowerCase();
        const text = String(rec.text ?? rec.content ?? rec.message ?? rec.transcript ?? '').trim();
        if (!text) return null;
        const speaker: TranscriptTurn['speaker'] =
          roleRaw === 'assistant' || roleRaw === 'agent' || roleRaw === 'ai' || roleRaw === 'bot'
            ? 'assistant'
            : roleRaw === 'user' || roleRaw === 'customer' || roleRaw === 'caller' || roleRaw === 'human'
              ? 'customer'
              : 'unknown';
        return { speaker, text };
      })
      .filter((t): t is TranscriptTurn => Boolean(t));
  }

  if (typeof rawTranscript === 'string') {
    const lines = rawTranscript
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.map((line) => {
      const assistantMatch = line.match(/^(?:AI|Agent|Assistant|Samvaad|Bot)\s*:\s*(.+)$/i);
      if (assistantMatch) {
        return { speaker: 'assistant', text: assistantMatch[1].trim() };
      }
      const userMatch = line.match(/^(?:User|Customer|Caller|Human)\s*:\s*(.+)$/i);
      if (userMatch) {
        return { speaker: 'customer', text: userMatch[1].trim() };
      }
      return { speaker: 'unknown', text: line };
    });
  }

  return [];
}

export function evaluateAutomatedVoiceCallConsent(params: {
  rawConsent?: unknown;
  rawSource?: unknown;
  rawQuestionAsked?: unknown;
  rawCustomerResponse?: unknown;
  rawTranscript?: unknown;
  rawLanguage?: unknown;
  doNotCallRequested?: unknown;
  interactionId?: string | null;
  nowIso?: string;
}): AutomatedVoiceConsentResult {
  const nowIso = params.nowIso || new Date().toISOString();
  const interactionId =
    typeof params.interactionId === 'string' && params.interactionId.trim()
      ? params.interactionId.trim()
      : 'unknown_interaction';

  const rawSourceStr =
    typeof params.rawSource === 'string' ? params.rawSource.trim().toLowerCase() : '';
  const source: AutomatedVoiceConsentSource =
    rawSourceStr.includes('website')
      ? 'website'
      : rawSourceStr === 'manual'
        ? 'manual'
        : rawSourceStr
          ? 'inbound_voice'
          : null;

  // 1. Explicit DNC / withdrawal always takes precedence
  if (params.doNotCallRequested === true) {
    return {
      status: 'REVOKED',
      source: source ?? 'inbound_voice',
      textVersion: AUTOMATED_VOICE_CALL_CONSENT_VERSION,
      purpose: AUTOMATED_VOICE_CALL_PURPOSE,
      evidence: null,
    };
  }

  const turns = normalizeTranscriptTurns(params.rawTranscript);
  for (const t of turns) {
    if (t.speaker !== 'assistant' && WITHDRAWAL_OR_DNC_PATTERNS.some((p) => p.test(t.text))) {
      return {
        status: 'REVOKED',
        source: source ?? 'inbound_voice',
        textVersion: AUTOMATED_VOICE_CALL_CONSENT_VERSION,
        purpose: AUTOMATED_VOICE_CALL_PURPOSE,
        evidence: {
          interactionId,
          questionAsked: 'Customer opt-out / withdrawal detected in conversation',
          customerResponse: t.text.slice(0, 500),
          detectedLanguage: detectLanguageHint(t.text, params.rawLanguage),
          capturedAt: nowIso,
          source: source ?? 'inbound_voice',
        },
      };
    }
  }

  const rawConsentUpper =
    typeof params.rawConsent === 'string' ? params.rawConsent.trim().toUpperCase() : '';
  if (
    rawConsentUpper === 'REVOKED' ||
    rawConsentUpper === 'DO_NOT_CALL' ||
    rawConsentUpper === 'DECLINED' ||
    rawConsentUpper === 'NO'
  ) {
    return {
      status: 'REVOKED',
      source: source ?? 'inbound_voice',
      textVersion: AUTOMATED_VOICE_CALL_CONSENT_VERSION,
      purpose: AUTOMATED_VOICE_CALL_PURPOSE,
      evidence: null,
    };
  }

  // 2. Website or Manual explicit consent (from UI checkbox / authorized admin)
  if (
    rawConsentUpper === 'GRANTED' &&
    (source === 'website' || source === 'manual')
  ) {
    const questionAsked =
      typeof params.rawQuestionAsked === 'string' && params.rawQuestionAsked.trim()
        ? params.rawQuestionAsked.trim().slice(0, 500)
        : source === 'website'
          ? 'Website explicit automated AI call consent checkbox (bhojanos_ai_call_v1)'
          : 'Manual authorized administrator consent verification';
    const customerResponse =
      typeof params.rawCustomerResponse === 'string' && params.rawCustomerResponse.trim()
        ? params.rawCustomerResponse.trim().slice(0, 500)
        : 'GRANTED';
    return {
      status: 'GRANTED',
      source,
      textVersion: AUTOMATED_VOICE_CALL_CONSENT_VERSION,
      purpose: AUTOMATED_VOICE_CALL_PURPOSE,
      evidence: {
        interactionId,
        questionAsked,
        customerResponse,
        detectedLanguage: detectLanguageHint(customerResponse, params.rawLanguage),
        capturedAt: nowIso,
        source,
      },
    };
  }

  // 3. Inbound voice: verify structured Q&A pair if provided
  const qStr = typeof params.rawQuestionAsked === 'string' ? params.rawQuestionAsked.trim() : '';
  const rStr = typeof params.rawCustomerResponse === 'string' ? params.rawCustomerResponse.trim() : '';
  if (qStr && rStr && isAutomatedCallQuestion(qStr)) {
    const cls = classifyCustomerReply(rStr);
    if (cls === 'AFFIRMATIVE') {
      return {
        status: 'GRANTED',
        source: 'inbound_voice',
        textVersion: AUTOMATED_VOICE_CALL_CONSENT_VERSION,
        purpose: AUTOMATED_VOICE_CALL_PURPOSE,
        evidence: {
          interactionId,
          questionAsked: qStr.slice(0, 500),
          customerResponse: rStr.slice(0, 500),
          detectedLanguage: detectLanguageHint(rStr, params.rawLanguage),
          capturedAt: nowIso,
          source: 'inbound_voice',
        },
      };
    }
    if (cls === 'NEGATIVE') {
      return {
        status: 'REVOKED',
        source: 'inbound_voice',
        textVersion: AUTOMATED_VOICE_CALL_CONSENT_VERSION,
        purpose: AUTOMATED_VOICE_CALL_PURPOSE,
        evidence: {
          interactionId,
          questionAsked: qStr.slice(0, 500),
          customerResponse: rStr.slice(0, 500),
          detectedLanguage: detectLanguageHint(rStr, params.rawLanguage),
          capturedAt: nowIso,
          source: 'inbound_voice',
        },
      };
    }
  }

  // 4. Inbound voice: verify directly from transcript turns (assistant asks AI-call question -> customer answers)
  for (let i = 0; i < turns.length - 1; i += 1) {
    const turn = turns[i];
    if (turn.speaker !== 'assistant' || !isAutomatedCallQuestion(turn.text)) {
      continue;
    }
    const nextTurn = turns[i + 1];
    if (nextTurn.speaker !== 'customer') continue;

    const cls = classifyCustomerReply(nextTurn.text);
    if (cls === 'AFFIRMATIVE') {
      return {
        status: 'GRANTED',
        source: 'inbound_voice',
        textVersion: AUTOMATED_VOICE_CALL_CONSENT_VERSION,
        purpose: AUTOMATED_VOICE_CALL_PURPOSE,
        evidence: {
          interactionId,
          questionAsked: turn.text.slice(0, 500),
          customerResponse: nextTurn.text.slice(0, 500),
          detectedLanguage: detectLanguageHint(nextTurn.text, params.rawLanguage),
          capturedAt: nowIso,
          source: 'inbound_voice',
        },
      };
    }
    if (cls === 'NEGATIVE') {
      return {
        status: 'REVOKED',
        source: 'inbound_voice',
        textVersion: AUTOMATED_VOICE_CALL_CONSENT_VERSION,
        purpose: AUTOMATED_VOICE_CALL_PURPOSE,
        evidence: {
          interactionId,
          questionAsked: turn.text.slice(0, 500),
          customerResponse: nextTurn.text.slice(0, 500),
          detectedLanguage: detectLanguageHint(nextTurn.text, params.rawLanguage),
          capturedAt: nowIso,
          source: 'inbound_voice',
        },
      };
    }
  }

  // Missing or ambiguous evidence -> leave NOT_ASKED (never invent evidence or infer consent)
  return {
    status: 'NOT_ASKED',
    source: null,
    textVersion: null,
    purpose: null,
    evidence: null,
  };
}
