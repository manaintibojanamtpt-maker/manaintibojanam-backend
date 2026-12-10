export type SamvaadLanguage = 'en' | 'te' | 'hi' | 'mr';

export type SamvaadStep =
  | 'language'
  | 'business_type'
  | 'city'
  | 'outlet_count'
  | 'pain_point'
  | 'value_pitch'
  | 'contact_identity'
  | 'mobile_number'
  | 'explicit_consent'
  | 'preferred_time'
  | 'submitted'
  | 'declined_end';

export const AUTOMATED_VOICE_CALL_CONSENT_VERSION = 'bhojanos_ai_call_v1';
export const AUTOMATED_VOICE_CALL_PURPOSE =
  'Automated BhojanOS AI sales qualification & demo follow-up call';

export interface SamvaadDraft {
  interactionId: string;
  language: SamvaadLanguage;
  channel: 'web_chat' | 'web_voice';
  businessType: string;
  city: string;
  outletCount: number;
  currentPos: string;
  primaryPainPoint: string;
  interestedFeatures: string[];
  customerName: string;
  businessName: string;
  mobileNumber: string;
  contactConsent: 'GRANTED' | 'DECLINED' | 'NOT_ASKED';
  automatedVoiceCallConsent: 'GRANTED' | 'DECLINED' | 'NOT_ASKED';
  contactPreference: 'WHATSAPP' | 'PHONE' | 'NOT_SPECIFIED';
  preferredContactTime: string;
}

export interface SamvaadPrompt {
  title: string;
  body: string;
  quickReplies?: { label: string; value: string }[];
  inputPlaceholder?: string;
}

export const SAMVAAD_LANGUAGES: { code: SamvaadLanguage; label: string; native: string }[] = [
  { code: 'en', label: 'English', native: 'English' },
  { code: 'te', label: 'Telugu', native: 'తెలుగు' },
  { code: 'hi', label: 'Hindi', native: 'हिन्दी' },
  { code: 'mr', label: 'Marathi', native: 'मराठी' },
];

export function mapLanguageToSarvamName(
  lang: SamvaadLanguage,
): 'English' | 'Telugu' | 'Hindi' | 'Marathi' {
  switch (lang) {
    case 'te':
      return 'Telugu';
    case 'hi':
      return 'Hindi';
    case 'mr':
      return 'Marathi';
    default:
      return 'English';
  }
}

const COPY: Record<
  SamvaadLanguage,
  {
    widgetTitle: string;
    widgetSubtitle: string;
    greeting: string;
    askBusinessType: string;
    askCity: string;
    askOutlets: string;
    askPainPoint: string;
    valuePitchPrefix: string;
    askDemoConfirm: string;
    askIdentity: string;
    askMobile: string;
    invalidMobile: string;
    askConsent: string;
    consentYes: string;
    consentNo: string;
    askPreferredTime: string;
    submittedMsg: string;
    declinedMsg: string;
  }
> = {
  en: {
    widgetTitle: 'Talk to BhojanOS',
    widgetSubtitle: 'Discover how AI can simplify your restaurant operations.',
    greeting:
      "Namaste! Welcome to BhojanOS!\nI'm your AI assistant. BhojanOS is the AI-powered operating system for restaurants and cloud kitchens.\nI can help you explore menu management, orders, billing, sales insights and customer engagement.\nAre you running a restaurant, cloud kitchen or catering business?",
    askBusinessType: 'What type of food business do you run?',
    askCity: 'Which city are you operating in?',
    askOutlets: 'How many outlets or kitchen locations do you manage?',
    askPainPoint: 'What is your biggest operational challenge right now?',
    valuePitchPrefix:
      'BhojanOS gives you a zero-commission direct ordering storefront, unified KDS/POS, and automated WhatsApp & AI order capture.',
    askDemoConfirm:
      'Based on what you\'ve shared, BhojanOS could help simplify your restaurant operations. Would you like our onboarding team to arrange a short product demonstration?',
    askIdentity: 'Great! Share your name and restaurant / kitchen name (e.g., "Ramesh, Spice Hub").',
    askMobile: 'Please enter your 10-digit Indian mobile number (or E.164 with +91).',
    invalidMobile: 'Please enter a valid 10-digit mobile number starting with 6–9 (e.g., 9876543210).',
    askConsent:
      'May our BhojanOS onboarding team contact you about the product demonstration or onboarding?',
    consentYes: 'Yes, I agree to be contacted',
    consentNo: 'No, do not contact me',
    askPreferredTime: 'What would be a convenient time for our team to contact you?',
    submittedMsg:
      'Thank you for sharing your business details. I have noted your request for a BhojanOS demonstration. Our onboarding team will review your request.',
    declinedMsg:
      'Thank you for considering BhojanOS. I hope we can help your restaurant in the future. Please feel free to explore our website.',
  },
  te: {
    widgetTitle: 'BhojanOS తో మాట్లాడండి',
    widgetSubtitle: 'మీ రెస్టారెంట్ కార్యకలాపాలను AI ఎలా సులభతరం చేస్తుందో తెలుసుకోండి.',
    greeting:
      'నమస్కారం! నేను BhojanOS సేల్స్ & ఆన్‌బోర్డింగ్ అసిస్టెంట్‌ను. మీకు నచ్చిన భాషను ఎంచుకోండి.',
    askBusinessType: 'మీరు ఏ రకమైన ఫుడ్ బిజినెస్ నడుపుతున్నారు?',
    askCity: 'మీరు ఏ నగరంలో ఆపరేట్ చేస్తున్నారు?',
    askOutlets: 'మీకు ఎన్ని అవుట్‌లెట్లు లేదా కిచెన్‌లు ఉన్నాయి?',
    askPainPoint: 'ప్రస్తుతం మీకు ఎదురవుతున్న ప్రధాన సమస్య ఏమిటి?',
    valuePitchPrefix:
      'BhojanOS ద్వారా కమిషన్ లేని డైరెక్ట్ ఆర్డరింగ్, KDS/POS మరియు WhatsApp/AI ఆర్డర్ ఆటోమేషన్ పొందవచ్చు.',
    askDemoConfirm: 'మీ కిచెన్ కోసం 15 నిమిషాల లైవ్ డెమో చూడాలనుకుంటున్నారా?',
    askIdentity: 'మీ పేరు మరియు రెస్టారెంట్/కిచెన్ పేరును తెలియజేయండి (ఉదా: "రమేష్, స్పైస్ హబ్").',
    askMobile: 'దయచేసి మీ 10 అంకెల మొబైల్ నంబర్ ఇవ్వండి.',
    invalidMobile: 'దయచేసి సరైన 10 అంకెల భారతీయ మొబైల్ నంబర్ ఇవ్వండి.',
    askConsent:
      'డెమో మరియు ఆన్‌బోర్డింగ్ కోసం BhojanOS మిమ్మల్ని WhatsApp లేదా ఫోన్ ద్వారా సంప్రదించడానికి మీరు అంగీకరిస్తున్నారా?',
    consentYes: 'అవును, సంప్రదించవచ్చు',
    consentNo: 'వద్దు, సంప్రదించకండి',
    askPreferredTime: 'మిమ్మల్ని సంప్రదించడానికి ఏ సమయం అనుకూలంగా ఉంటుంది?',
    submittedMsg: 'ధన్యవాదాలు! మీ డెమో అభ్యర్థన నమోదైంది. మా బృందం త్వరలో సంప్రదిస్తుంది.',
    declinedMsg:
      'అర్థమైంది — మీ వివరాలు సేవ్ చేయబడలేదు. మీరు ఎప్పుడైనా bhojanos.com లో వివరాలు చూడవచ్చు.',
  },
  hi: {
    widgetTitle: 'BhojanOS से बात करें',
    widgetSubtitle: 'जानें कि AI आपके रेस्टोरेंट संचालन को कैसे आसान बना सकता है।',
    greeting:
      'नमस्ते! मैं BhojanOS सेल्स और ऑनबोर्डिंग असिस्टेंट हूँ। अपनी पसंदीदा भाषा चुनें।',
    askBusinessType: 'आप किस प्रकार का फ़ूड बिज़नेस चलाते हैं?',
    askCity: 'आप किस शहर में काम करते हैं?',
    askOutlets: 'आप कितने आउटलेट या किचन संभालते हैं?',
    askPainPoint: 'अभी आपकी सबसे बड़ी समस्या क्या है?',
    valuePitchPrefix:
      'BhojanOS आपको ज़ीरो-कमीशन डायरेक्ट ऑर्डरिंग, स्मार्ट POS/KDS और WhatsApp व AI ऑर्डर ऑटोमेशन देता है।',
    askDemoConfirm: 'क्या आप अपने किचन के लिए 15 मिनट का लाइव डेमो चाहेंगे?',
    askIdentity: 'कृपया अपना नाम और रेस्टोरेंट/किचन का नाम लिखें (जैसे: "रमेश, स्पाइस हब")।',
    askMobile: 'कृपया अपना 10 अंकों का मोबाइल नंबर दर्ज करें।',
    invalidMobile: 'कृपया 6–9 से शुरू होने वाला मान्य 10 अंकों का मोबाइल नंबर लिखें।',
    askConsent:
      'क्या आप डेमो और ऑनबोर्डिंग के लिए BhojanOS द्वारा WhatsApp या कॉल के माध्यम से संपर्क किए जाने की स्पष्ट सहमति देते हैं?',
    consentYes: 'हाँ, संपर्क करें',
    consentNo: 'नहीं, संपर्क न करें',
    askPreferredTime: 'आपसे बात करने के लिए कौन-सा समय सबसे अच्छा रहेगा?',
    submittedMsg: 'धन्यवाद! आपका डेमो अनुरोध दर्ज हो गया है। हमारी टीम जल्द ही आपसे संपर्क करेगी।',
    declinedMsg:
      'ठीक है — हमने आपका नंबर सेव नहीं किया है और कोई कॉल शेड्यूल नहीं की गई है।',
  },
  mr: {
    widgetTitle: 'BhojanOS शी बोला',
    widgetSubtitle: 'AI तुमच्या रेस्टॉरंटचे कामकाज कसे सोपे करू शकते ते पहा.',
    greeting:
      'नमस्कार! मी BhojanOS सेल्स आणि ऑनबोर्डिंग असिस्टंट आहे. तुमची भाषा निवडा.',
    askBusinessType: 'तुम्ही कोणत्या प्रकारचा फूड बिझनेस चालवता?',
    askCity: 'तुम्ही कोणत्या शहरात कार्यरत आहात?',
    askOutlets: 'तुमचे किती आउटलेट्स किंवा किचन्स आहेत?',
    askPainPoint: 'सध्या तुम्हाला कोणती मुख्य अडचण येत आहे?',
    valuePitchPrefix:
      'BhojanOS तुम्हाला झिरो-कमिशन डायरेक्ट ऑर्डरिंग, स्मार्ट POS/KDS आणि WhatsApp/AI ऑर्डर ऑटोमेशन देते.',
    askDemoConfirm: 'तुमच्या किचनसाठी 15 मिनिटांचा लाइव्ह डेमो हवा आहे का?',
    askIdentity: 'कृपया तुमचे नाव आणि रेस्टॉरंट/किचनचे नाव सांगा (उदा. "रमेश, स्पाइस हब").',
    askMobile: 'कृपया तुमचा 10 अंकी मोबाईल नंबर टाका.',
    invalidMobile: 'कृपया 6–9 ने सुरू होणारा वैध 10 अंकी मोबाईल नंबर टाका.',
    askConsent:
      'डेमो आणि ऑनबोर्डिंगसाठी BhojanOS ने तुमच्याशी WhatsApp किंवा फोनवर संपर्क साधावा यास तुमची स्पष्ट संमती आहे का?',
    consentYes: 'होय, संपर्क करा',
    consentNo: 'नाही, संपर्क करू नका',
    askPreferredTime: 'तुमच्याशी संपर्क साधण्यासाठी कोणती वेळ सोयीची आहे?',
    submittedMsg: 'धन्यवाद! तुमची डेमो विनंती नोंदवली गेली आहे. आमची टीम लवकरच संपर्क साधेल.',
    declinedMsg:
      'ठीक आहे — तुमचा नंबर जतन केला गेला नाही आणि कोणताही कॉल शेड्यूल केलेला नाही.',
  },
};

export function createInitialSamvaadDraft(language: SamvaadLanguage = 'en'): SamvaadDraft {
  const rand = Math.random().toString(36).slice(2, 10);
  return {
    interactionId: `web_samvaad_${Date.now()}_${rand}`,
    language,
    channel: 'web_chat',
    businessType: '',
    city: '',
    outletCount: 1,
    currentPos: 'NOT_SPECIFIED',
    primaryPainPoint: '',
    interestedFeatures: [],
    customerName: '',
    businessName: '',
    mobileNumber: '',
    contactConsent: 'NOT_ASKED',
    automatedVoiceCallConsent: 'NOT_ASKED',
    contactPreference: 'NOT_SPECIFIED',
    preferredContactTime: 'Anytime',
  };
}

export function normalizeIndianMobile(input: string): string | null {
  const cleaned = input.replace(/[\s\-().]/g, '');
  if (/^\+91[6-9]\d{9}$/.test(cleaned)) return cleaned;
  if (/^91[6-9]\d{9}$/.test(cleaned)) return `+${cleaned}`;
  if (/^[6-9]\d{9}$/.test(cleaned)) return `+91${cleaned}`;
  if (/^\+[1-9]\d{7,14}$/.test(cleaned)) return cleaned;
  return null;
}

export function evaluateWebsiteConsent(input: string): 'GRANTED' | 'DECLINED' {
  const s = input.trim().toLowerCase();
  const declines = [
    'no',
    'nope',
    'nah',
    'decline',
    'declined',
    'do not',
    "don't",
    'not interested',
    'వద్దు',
    'नहीं',
    'नाही',
  ];
  if (declines.some((d) => s.includes(d))) return 'DECLINED';
  const grants = [
    'yes',
    'agree',
    'granted',
    'consent',
    'sure',
    'ok',
    'okay',
    'please call',
    'whatsapp me',
    'అవును',
    'हाँ',
    'हां',
    'होय',
  ];
  if (grants.some((g) => s.includes(g))) return 'GRANTED';
  return 'DECLINED';
}

export function deriveFeaturesForPainPoint(painPoint: string): string[] {
  const lower = painPoint.toLowerCase();
  if (lower.includes('commission')) {
    return ['Zero-Commission Direct Storefront', 'Loyalty & Repeat Orders', 'UPI Direct Settlement'];
  }
  if (lower.includes('billing') || lower.includes('kot') || lower.includes('pos')) {
    return ['Smart POS & Kitchen Display (KDS)', 'GST Invoicing', 'Inventory Tracking'];
  }
  if (lower.includes('whatsapp') || lower.includes('voice')) {
    return ['WhatsApp & AI Order Capture', 'Automated Order Confirmations'];
  }
  if (lower.includes('multi')) {
    return ['Multi-Outlet Command Center', 'Central Menu & Pricing Control'];
  }
  return ['Direct Ordering Storefront', 'Smart KDS / POS', 'WhatsApp AI Assistant'];
}

export function getSamvaadCopy(language: SamvaadLanguage) {
  return COPY[language] || COPY.en;
}

export function getStepPrompt(step: SamvaadStep, draft: SamvaadDraft): SamvaadPrompt {
  const c = getSamvaadCopy(draft.language);
  switch (step) {
    case 'language':
      return {
        title: c.widgetTitle,
        body: c.greeting,
        quickReplies: SAMVAAD_LANGUAGES.map((l) => ({ label: l.native, value: l.code })),
      };
    case 'business_type':
      return {
        title: c.widgetTitle,
        body: c.askBusinessType,
        quickReplies: [
          { label: 'Cloud Kitchen', value: 'Cloud Kitchen' },
          { label: 'Restaurant', value: 'Restaurant' },
          { label: 'Catering', value: 'Catering' },
          { label: 'Cafe / Bakery', value: 'Cafe / Bakery' },
          { label: 'Multi-outlet Brand', value: 'Multi-outlet Brand' },
        ],
      };
    case 'city':
      return {
        title: c.widgetTitle,
        body: c.askCity,
        quickReplies: [
          { label: 'Hyderabad', value: 'Hyderabad' },
          { label: 'Bengaluru', value: 'Bengaluru' },
          { label: 'Mumbai', value: 'Mumbai' },
          { label: 'Pune', value: 'Pune' },
          { label: 'Delhi NCR', value: 'Delhi NCR' },
        ],
        inputPlaceholder: 'e.g., Hyderabad, Vijayawada, Pune...',
      };
    case 'outlet_count':
      return {
        title: c.widgetTitle,
        body: c.askOutlets,
        quickReplies: [
          { label: '1 Outlet', value: '1' },
          { label: '2–5 Outlets', value: '3' },
          { label: '6+ Outlets', value: '6' },
        ],
        inputPlaceholder: 'Enter number of outlets',
      };
    case 'pain_point':
      return {
        title: c.widgetTitle,
        body: c.askPainPoint,
        quickReplies: [
          { label: 'High aggregator commissions', value: 'High aggregator commissions' },
          { label: 'Manual billing & KOT errors', value: 'Manual billing & KOT errors' },
          { label: 'WhatsApp / phone order chaos', value: 'WhatsApp / phone order chaos' },
          { label: 'Multi-outlet visibility', value: 'Multi-outlet visibility' },
        ],
      };
    case 'value_pitch':
      return {
        title: c.widgetTitle,
        body: `${c.valuePitchPrefix} ${c.askDemoConfirm}`,
        quickReplies: [
          { label: 'Book a 15-min Demo', value: 'book_demo' },
          { label: 'Just exploring features', value: 'exploring' },
        ],
      };
    case 'contact_identity':
      return {
        title: c.widgetTitle,
        body: c.askIdentity,
        inputPlaceholder: 'Your Name, Business Name (e.g., Ramesh, Spice Hub)',
      };
    case 'mobile_number':
      return {
        title: c.widgetTitle,
        body: c.askMobile,
        inputPlaceholder: '10-digit mobile number (e.g., 9876543210)',
      };
    case 'explicit_consent':
      return {
        title: c.widgetTitle,
        body: c.askConsent,
        quickReplies: [
          { label: c.consentYes, value: 'GRANTED' },
          { label: c.consentNo, value: 'DECLINED' },
        ],
      };
    case 'preferred_time':
      return {
        title: c.widgetTitle,
        body: c.askPreferredTime,
        quickReplies: [
          { label: 'Morning (10am–1pm)', value: 'Morning (10am-1pm)' },
          { label: 'Afternoon (2pm–5pm)', value: 'Afternoon (2pm-5pm)' },
          { label: 'Evening (5pm–8pm)', value: 'Evening (5pm-8pm)' },
        ],
        inputPlaceholder: 'Preferred time window',
      };
    case 'submitted':
      return {
        title: c.widgetTitle,
        body: c.submittedMsg,
      };
    case 'declined_end':
      return {
        title: c.widgetTitle,
        body: c.declinedMsg,
      };
  }
}

export function buildWebsiteLeadPayload(draft: SamvaadDraft) {
  if (draft.contactConsent !== 'GRANTED') {
    throw new Error('Explicit contact consent is required before creating a lead.');
  }
  const normalizedMobile = normalizeIndianMobile(draft.mobileNumber);
  if (!normalizedMobile) {
    throw new Error('A valid mobile number is required.');
  }
  const temperature =
    draft.outletCount >= 3 || draft.primaryPainPoint.toLowerCase().includes('commission')
      ? 'HOT'
      : 'WARM';

  return {
    customerName: draft.customerName.trim() || 'Website Visitor',
    businessName: draft.businessName.trim() || 'Food Business',
    businessType: draft.businessType || 'Restaurant',
    city: draft.city || 'India',
    outletCount: draft.outletCount || 1,
    currentPos: draft.currentPos || 'NOT_SPECIFIED',
    primaryPainPoint: draft.primaryPainPoint || 'Direct ordering & operations',
    interestedFeatures:
      draft.interestedFeatures.length > 0
        ? draft.interestedFeatures
        : deriveFeaturesForPainPoint(draft.primaryPainPoint),
    mobileNumber: normalizedMobile,
    contactPreference: draft.contactPreference,
    contactConsent: 'GRANTED' as const,
    automatedVoiceCallConsent:
      draft.automatedVoiceCallConsent === 'GRANTED' ? ('GRANTED' as const) : ('DECLINED' as const),
    automatedVoiceCallConsentSource:
      draft.channel === 'web_voice' ? 'website_voice_recovery_form' : 'website_samvaad_chat',
    automatedVoiceCallConsentTextVersion: AUTOMATED_VOICE_CALL_CONSENT_VERSION,
    automatedVoiceCallPurpose: AUTOMATED_VOICE_CALL_PURPOSE,
    preferredContactTime: draft.preferredContactTime || 'Anytime',
    leadTemperature: temperature as 'HOT' | 'WARM' | 'NURTURE' | 'NOT_QUALIFIED' | 'UNASSESSED',
    leadSummary: `${draft.businessType || 'Restaurant'} (${draft.outletCount} outlet${draft.outletCount > 1 ? 's' : ''}) in ${draft.city || 'India'} — pain point: ${draft.primaryPainPoint || 'operations'}`,
    callSummary: `Website Samvaad (${draft.language}) conversation completed via ${draft.channel}. Consent explicitly granted.`,
    interactionId: draft.interactionId,
    source: 'bhojanos_website',
    channel: draft.channel,
    language: draft.language,
  };
}

export interface VoiceDraftValidationResult {
  valid: boolean;
  errors: string[];
  normalizedMobile: string | null;
}

export function validateVoiceConfirmationDraft(
  draft: SamvaadDraft,
): VoiceDraftValidationResult {
  const errors: string[] = [];
  if (draft.customerName.trim().length < 2) {
    errors.push('Your name is required (at least 2 characters).');
  }
  if (draft.businessName.trim().length < 2) {
    errors.push('Restaurant or business name is required (at least 2 characters).');
  }
  const normalizedMobile = normalizeIndianMobile(draft.mobileNumber);
  if (!normalizedMobile) {
    errors.push('A valid 10-digit Indian mobile number (or E.164) is required.');
  }
  if (draft.contactConsent !== 'GRANTED') {
    errors.push('Please explicitly confirm consent to be contacted.');
  }
  return {
    valid: errors.length === 0,
    errors,
    normalizedMobile,
  };
}

export function buildVoiceCompletionPayload(
  draft: SamvaadDraft,
  interactionId?: string | null,
) {
  const validation = validateVoiceConfirmationDraft(draft);
  if (!validation.valid) {
    throw new Error(validation.errors[0]);
  }
  const resolvedInteractionId =
    (typeof interactionId === 'string' && interactionId.trim()) || draft.interactionId;

  return buildWebsiteLeadPayload({
    ...draft,
    channel: 'web_voice',
    interactionId: resolvedInteractionId,
  });
}

export function prepareVoiceEndRecoveryState(
  latestDraft: SamvaadDraft,
  interactionId?: string | null,
): {
  draft: SamvaadDraft;
  shouldShowConfirmation: boolean;
} {
  const resolvedInteractionId =
    (typeof interactionId === 'string' && interactionId.trim()) || latestDraft.interactionId;
  return {
    draft: {
      ...latestDraft,
      channel: 'web_voice',
      interactionId: resolvedInteractionId,
    },
    shouldShowConfirmation: true,
  };
}

export async function postWebsiteSamvaadLead(
  apiBaseUrl: string,
  payload: Record<string, unknown>,
): Promise<{ success: true; leadId: string; status: string; duplicate?: boolean }> {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const res = await fetch(`${base}/api/public/samvaad/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409 && data?.duplicate === true && typeof data?.leadId === 'string') {
    return {
      success: true,
      duplicate: true,
      leadId: data.leadId as string,
      status: String(data.status || 'NEW'),
    };
  }
  if (!res.ok || data.success === false) {
    throw new Error(data.error || 'Unable to register demo request.');
  }
  return data as { success: true; leadId: string; status: string };
}
