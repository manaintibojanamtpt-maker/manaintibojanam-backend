export interface VoiceConfig {
  readonly sarvamApiKey: string | null;
  readonly sarvamBaseUrl: string;
  readonly sarvamSttModel: string;
  readonly sarvamSttLanguage: string;
  readonly sarvamTtsModel: string;
  readonly sarvamTtsVoice: string;
  readonly sarvamStreamingSttModel: string;
  readonly voiceStreamingEnabled: boolean;
  readonly voiceProviderMode: 'legacy' | 'sarvam' | 'auto';
  readonly ttsTimeoutMs: number;
  readonly sttTimeoutMs: number;
}

function cleanEnvString(val?: string): string | undefined {
  if (!val) return undefined;
  // Strip enclosing quotes (both single and double), and any carriage returns or newlines
  const stripped = val.replace(/^["']|["']$/g, '').replace(/[\r\n]+/g, '').trim();
  return stripped || undefined;
}

const VALID_STT_MODELS = new Set([
  'saaras:v4',
  'saaras:v3',
  'saaras:v3-realtime',
  'saaras:v4-multispk',
  'saarika:v2.5',
  'saarika:v2',
  'saarika:v1',
  'saarika:flash',
]);

const VALID_TTS_MODELS = new Set([
  'bulbul:v4-flash',
  'bulbul:v4',
  'bulbul:v3',
  'bulbul:v2',
  'bulbul:v3-beta',
]);

export function normalizeSttModel(raw?: string): string {
  const clean = cleanEnvString(raw);
  if (clean && VALID_STT_MODELS.has(clean)) return clean;
  if (clean && clean.includes('saarika:v2.5')) return 'saarika:v2.5';
  if (clean && clean.includes('saaras:v3')) return 'saaras:v3';
  return 'saaras:v4';
}

export function normalizeTtsModel(raw?: string): string {
  const clean = cleanEnvString(raw);
  if (clean && VALID_TTS_MODELS.has(clean)) return clean;
  if (clean && clean.includes('v4-flash')) return 'bulbul:v4-flash';
  if (clean && clean.includes('v4')) return 'bulbul:v4';
  if (clean && clean.includes('v2')) return 'bulbul:v2';
  if (clean && clean.includes('v3')) return 'bulbul:v3';
  return 'bulbul:v4-flash';
}

export const APARNA_V4_PERSONAS: Readonly<Record<string, string>> = Object.freeze({
  'te-in': 'kavitha_te_conversation',
  'te': 'kavitha_te_conversation',
  'hi-in': 'ishita_enhi_customer',
  'hi': 'ishita_enhi_customer',
  'en-in': 'simran_en_customer',
  'en': 'simran_en_customer',
});

export const APARNA_V4_SPEAKERS: Readonly<Record<string, string>> = Object.freeze({
  'hi-in': 'aparna_hi_customer',
  'hi': 'aparna_hi_customer',
  'en-in': 'aparna_en_companion',
  'en': 'aparna_en_companion',
  'te-in': 'kavitha_te_conversation',
  'te': 'kavitha_te_conversation',
  'mr-in': 'ishita_mr_conversational',
  'mr': 'ishita_mr_conversational',
});

const V3_SHORT_SPEAKERS_DISALLOWED_ON_V4 = new Set([
  'priya',
  'ishita',
  'vidya',
]);

/**
 * Resolve Aparna's explicit Bulbul v4-flash persona ID for a target language.
 * Never returns v3 short speaker IDs (priya, ishita, vidya) or male voices.
 */
export function resolveAparnaV4Speaker(
  languageCode?: string,
  requestedSpeaker?: string,
): string {
  const req = requestedSpeaker?.trim()?.toLowerCase();
  if (req && req !== 'aparna' && req !== 'default') {
    if (V3_SHORT_SPEAKERS_DISALLOWED_ON_V4.has(req) || MALE_SPEAKERS.has(req)) {
      throw new Error(`Unsupported Bulbul v4 Aparna speaker "${requestedSpeaker}"`);
    }
    if (req.includes('_') && req.split('_').length >= 3) {
      return req;
    }
    throw new Error(`Unsupported Bulbul v4 Aparna speaker "${requestedSpeaker}"`);
  }

  const lang = (languageCode || '').trim().toLowerCase();
  if (lang && APARNA_V4_SPEAKERS[lang]) {
    return APARNA_V4_SPEAKERS[lang];
  }
  const base = lang.split('-')[0];
  if (base && APARNA_V4_SPEAKERS[base]) {
    return APARNA_V4_SPEAKERS[base];
  }
  return 'aparna_hi_customer';
}

const MALE_SPEAKERS = new Set([
  'aditya',
  'shubh',
  'abhilash',
  'karun',
  'hitesh',
  'arvind',
  'amol',
  'amartya',
  'rohan',
  'anand',
  'aravind',
  'aravind_ta_ads',
]);

/**
 * Resolve speaker ID strictly based on target model and language.
 * Always resolves to a female Aparna persona (never a male speaker).
 * Bulbul v4-flash uses granular persona IDs (<name>_<lang>_<style>).
 * Bulbul v3 uses legacy short female names (kavitha, vidya, pavithra, meera).
 */
export function resolveRecommendedSpeaker(
  languageCode?: string,
  requestedSpeaker?: string,
  model?: string,
): string {
  const normModel = normalizeTtsModel(model);
  const lang = (languageCode || 'en-IN').toLowerCase();
  const req = requestedSpeaker?.trim()?.toLowerCase();

  // Bulbul v4 Flash Persona IDs
  if (normModel === 'bulbul:v4-flash' || normModel === 'bulbul:v4') {
    // Explicit valid female v4 personas from official Bulbul v4-flash catalog
    if (
      req === 'kavitha_te_conversation' ||
      req === 'simran_en_customer' ||
      req === 'ishita_enhi_customer' ||
      req === 'aparna_hi_customer' ||
      req === 'ritu_hi_customer' ||
      req === 'aparna_en_edtech' ||
      req === 'pooja_te_conversation'
    ) {
      return req;
    }
    // Reject explicit male or v3 short speaker IDs on Bulbul v4
    if (req === 'aditya') {
      throw new Error('Speaker "aditya" is a male voice incompatible with authentic Aparna persona on Bulbul v4');
    }
    if (req && V3_SHORT_SPEAKERS_DISALLOWED_ON_V4.has(req)) {
      throw new Error(`v3 speaker identifier "${requestedSpeaker}" cannot be used with ${normModel}`);
    }
    // Map legacy short names (kavitha, meera, kavya, simran, aditi) if explicitly requested
    if (req === 'kavitha' || req === 'meera') return 'kavitha_te_conversation';
    if (req === 'kavya' || req === 'simran') return 'simran_en_customer';
    if (req === 'aditi') return 'ishita_enhi_customer';
    if (req && MALE_SPEAKERS.has(req)) {
      if (lang.startsWith('te')) return 'kavitha_te_conversation';
      if (lang.startsWith('hi')) return 'ishita_enhi_customer';
      return 'simran_en_customer';
    }

    // Default Aparna resolution based on target language
    if (!req || req === 'aparna' || req === 'default') {
      if (lang.startsWith('te')) return 'kavitha_te_conversation';
      if (lang.startsWith('hi')) return 'ishita_enhi_customer';
      return 'simran_en_customer';
    }

    // Allow custom structured personas with 2+ underscores (e.g. name_lang_style)
    if (req.includes('_') && req.split('_').length >= 3) {
      return req;
    }

    throw new Error(`Unsupported speaker identifier "${requestedSpeaker}" for Bulbul v4`);
  }

  // Bulbul v3 Legacy flat speaker names (aparnaVoiceRoute uses bulbul:v4-flash + resolveAparnaV4Speaker)
  if (req && req !== 'aditya') {
    return req;
  }
  if (lang.startsWith('te')) return 'kavitha';
  if (lang.startsWith('hi')) return 'shubh';
  if (lang.startsWith('ta') || lang.startsWith('kn')) return 'pavithra';
  return 'aditya';
}

/**
 * Validated official Sarvam streaming STT model: saaras:v4 (or saaras:v3).
 * Note: saaras:v4-realtime does not exist in Sarvam's official catalog.
 */
export function normalizeStreamingSttModel(raw?: string): string {
  const clean = cleanEnvString(raw);
  if (clean === 'saaras:v4' || clean === 'saaras:v3' || clean === 'saaras:v3-realtime') {
    return clean;
  }
  return 'saaras:v4';
}

export function readVoiceConfig(env: NodeJS.ProcessEnv = process.env): VoiceConfig {
  const sarvamApiKey = cleanEnvString(env.SARVAM_API_KEY) || null;
  const rawBaseUrl = cleanEnvString(env.SARVAM_API_BASE_URL) || 'https://api.sarvam.ai';
  const sarvamBaseUrl = rawBaseUrl.replace(/\/$/, '');
  const sarvamSttModel = normalizeSttModel(env.SARVAM_STT_MODEL);
  const sarvamSttLanguage = cleanEnvString(env.SARVAM_STT_LANGUAGE) || 'unknown';
  const sarvamTtsModel = normalizeTtsModel(env.SARVAM_TTS_MODEL);
  const isV4 = sarvamTtsModel.startsWith('bulbul:v4');
  const defaultSpeaker = isV4 ? 'aparna' : 'aditya';
  const sarvamTtsVoice = cleanEnvString(env.SARVAM_TTS_VOICE) || defaultSpeaker;
  const sarvamStreamingSttModel = normalizeStreamingSttModel(env.SARVAM_STREAMING_STT_MODEL);
  const providerModeRaw = cleanEnvString(env.FF_OB_VOICE_PROVIDER)?.toLowerCase();
  const voiceProviderMode =
    providerModeRaw === 'legacy' || providerModeRaw === 'sarvam' || providerModeRaw === 'auto'
      ? providerModeRaw
      : (sarvamApiKey ? 'auto' : 'legacy');
  const voiceStreamingRaw = cleanEnvString(env.FF_OB_VOICE_STREAMING);
  const voiceStreamingEnabled = voiceStreamingRaw !== undefined ? voiceStreamingRaw === 'true' : Boolean(sarvamApiKey);

  return {
    sarvamApiKey,
    sarvamBaseUrl,
    sarvamSttModel,
    sarvamSttLanguage,
    sarvamTtsModel,
    sarvamTtsVoice,
    sarvamStreamingSttModel,
    voiceProviderMode,
    voiceStreamingEnabled,
    ttsTimeoutMs: Number(cleanEnvString(env.VOICE_TTS_TIMEOUT_MS)) || 12000,
    sttTimeoutMs: Number(cleanEnvString(env.VOICE_STT_TIMEOUT_MS)) || 15000,
  };
}
