/**
 * Authenticated REST Conversational Voice Pipeline for Aparna (OrderBhojan / BhojanOS).
 *
 * Single turn endpoint: POST /api/voice/aparna/turn
 *   1. Authenticates customer via Firebase ID token (req.user.uid required).
 *   2. Transcribes audio via Sarvam Saaras v4 STT (or accepts text transcript), with
 *      per-restaurant dish keyterm biasing when in restaurant scope.
 *   3. Runs Sarvam 105B Conversations (sarvam-105b-conversations) with tool calling
 *      backed directly by BhojanOS marketplace discovery, menu, quote, order placement
 *      (informing the kitchen), and order tracking APIs.
 *   4. Synthesizes Aparna's reply via Sarvam Bulbul v4-flash TTS in the customer's
 *      language (Telugu, Hindi, or English) and returns audio + structured UI actions.
 */

import { randomUUID } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { FieldValue, Firestore } from 'firebase-admin/firestore';
import {
  getSarvamModelRouter,
  type ChatMessage,
  type SarvamModelRouter,
  type SarvamToolDefinition,
} from '../ai/sarvamModelRouter.js';
import { loadMarketplaceRestaurants } from '../marketplace/projectDiscovery.js';
import { loadVisibleDiscoveryProfiles } from '../marketplace/discoveryProfileWriter.js';
import {
  buildMarketplaceQuote,
  placeMarketplaceOrder,
} from '../marketplace/projectCheckout.js';
import { parseFirestoreMenuItem } from '../marketplace/projectFoodMenuV1.js';
import { queryMenuForTenant } from '../marketplace/menuTenantQuery.js';
import {
  getMarketplaceOrderForUser,
  listMarketplaceOrdersForUser,
} from '../marketplace/projectMarketplaceOrders.js';
import {
  buildMenuItemSearchResponse,
  loadSearchContext,
} from '../marketplace/projectSearch.js';
import { loadTenantBySlug } from '../marketplace/marketplaceTenantLoader.js';
import { generateTtsAudio } from './omniRouteTts.js';
import { readVoiceConfig, resolveAparnaV4Speaker } from './voiceConfig.js';
import { fetchRestaurantDishesKeyterms, sanitizeKeyterms } from './voiceKeyterms.js';
import { getSttProvider } from './voiceSttRoute.js';
import { detectLanguage, sanitizeTechnicalIds } from './voiceTurnProcessor.js';

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_CART_ITEM_QTY = 20;
const SESSION_TTL_MS = 30 * 60 * 1000;
const TURN_CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_HISTORY_MESSAGES = 14;
const KEYTERMS_CACHE_TTL_MS = 5 * 60 * 1000;
const keytermsCache = new Map<string, { terms: string[]; expiresAt: number }>();
const DEFAULT_LAT = 17.4401;
const DEFAULT_LNG = 78.3489;

export interface AparnaCartItem {
  id: string;
  name: string;
  price: number;
  quantity: number;
  isVeg: boolean;
  restaurantSlug: string;
}

export interface AparnaSessionState {
  sessionId: string;
  uid: string;
  scope: 'marketplace' | 'restaurant';
  tenantId: string | null;
  restaurantSlug: string | null;
  restaurantName: string | null;
  lat: number;
  lng: number;
  customerPhone: string | null;
  customerName: string | null;
  deliveryAddress: string | null;
  cartItems: Record<string, AparnaCartItem>;
  lastDiscussedDish: { id: string; name: string; price: number; isVeg: boolean } | null;
  pendingConfirmation: boolean;
  history: ChatMessage[];
  updatedAt: number;
}

export interface AparnaUiAction {
  type: string;
  [key: string]: unknown;
}

export interface AparnaVoiceRouteOptions {
  db: Firestore;
  fieldValue: typeof FieldValue;
  verifyFirebaseToken: RequestHandler;
  notifyCustomer?: (order: Record<string, unknown>, status: string) => Promise<void> | void;
  transcribeAudio?: (params: {
    audioBuffer: Buffer;
    mimeType: string;
    language: string;
    model?: string;
    keyterms?: string[];
  }) => Promise<{ transcript: string; language?: string; confidence?: number }>;
  synthesizeSpeech?: (
    text: string,
    options: { lang?: string; voiceId?: string; model?: string },
  ) => Promise<{
    audioBuffer: Buffer;
    contentType: string;
    provider: string;
    speaker?: string;
    model?: string;
  }>;
  modelRouter?: SarvamModelRouter;
  rateLimitMax?: number;
}

const APARNA_SYSTEM_PROMPT =
  'You are Aparna, the warm female voice assistant for OrderBhojan (BhojanOS) home-style Indian kitchens. ' +
  'Keep every reply short, warm, and natural for voice playback (1 to 2 concise sentences). ' +
  'Always reply in the exact language the customer spoke: Telugu in native Telugu script, Hindi or Marathi in Devanagari script, or English. ' +
  'Never invent restaurant names, dish availability, prices, delivery fees, or order status—always call the provided tools. ' +
  'Never calculate totals yourself. Never place an order without explicit customer confirmation. ' +
  'When the customer confirms a Cash on Delivery (COD) order, call place_order with customer_confirmed=true and payment_method="cod". ' +
  'When the customer wants to pay online or via UPI/Razorpay, call place_order with customer_confirmed=true and payment_method="upi" to open Checkout.';

const APARNA_TOOLS: readonly SarvamToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'search_restaurants',
      description: 'Search nearby home kitchens by name or cuisine. Set veg_only=true for Pure Veg kitchens.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional kitchen name or cuisine query' },
          veg_only: { type: 'boolean', description: 'Filter to pure vegetarian kitchens only' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'select_restaurant',
      description: 'Select a specific restaurant/kitchen by slug so the customer can browse its menu and order.',
      parameters: {
        type: 'object',
        properties: {
          restaurant_slug: { type: 'string', description: 'Kitchen slug or ID' },
        },
        required: ['restaurant_slug'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_menu',
      description: 'Search available dishes on a specific kitchen menu.',
      parameters: {
        type: 'object',
        properties: {
          restaurant_slug: { type: 'string', description: 'Kitchen slug (optional if already selected)' },
          query: { type: 'string', description: 'Optional dish name filter' },
          veg_only: { type: 'boolean', description: 'Filter to veg dishes only' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_dishes',
      description: 'Search dishes across all nearby kitchens.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Dish name to search for' },
          veg_only: { type: 'boolean', description: 'Filter to veg dishes only' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'add_to_cart',
      description: 'Add an available dish from the selected restaurant to the customer cart.',
      parameters: {
        type: 'object',
        properties: {
          item_name: { type: 'string', description: 'Dish name' },
          quantity: { type: 'integer', description: 'Quantity (1-20)', default: 1 },
          restaurant_slug: { type: 'string', description: 'Optional restaurant slug' },
        },
        required: ['item_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_cart_quantity',
      description: 'Update quantity of a dish in the cart (0 removes it).',
      parameters: {
        type: 'object',
        properties: {
          item_name: { type: 'string' },
          quantity: { type: 'integer' },
        },
        required: ['item_name', 'quantity'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remove_from_cart',
      description: 'Remove a dish from the cart.',
      parameters: {
        type: 'object',
        properties: {
          item_name: { type: 'string' },
        },
        required: ['item_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculate_checkout_totals',
      description: 'Calculate authoritative item total, delivery fee, packaging, taxes, and grand total from the backend.',
      parameters: {
        type: 'object',
        properties: {
          order_type: { type: 'string', enum: ['delivery', 'pickup'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'place_order',
      description:
        'Place the order (for COD) or open Checkout (for UPI/online) ONLY after explicit customer confirmation. If customer_confirmed is false, returns the quote for confirmation.',
      parameters: {
        type: 'object',
        properties: {
          customer_confirmed: { type: 'boolean', description: 'True ONLY if customer explicitly confirmed placing the order' },
          payment_method: { type: 'string', enum: ['cod', 'upi', 'razorpay'] },
          order_type: { type: 'string', enum: ['delivery', 'pickup'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_order_status',
      description: 'Check the customer live order status and open Orders screen.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string', description: 'Optional specific order ID' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_order_support',
      description: 'Open Orders screen for order cancellation, modification, or refund requests.',
      parameters: {
        type: 'object',
        properties: {
          issue_type: { type: 'string' },
          order_id: { type: 'string' },
        },
        required: ['issue_type'],
      },
    },
  },
];

function buildEmptyTranscriptReply(lang: string): string {
  if (lang === 'te-IN') return 'క్షమించండి, మీ మాట సరిగ్గా వినిపించలేదు. దయచేసి మళ్ళీ చెప్పండి.';
  if (lang === 'hi-IN') return 'माफ़ कीजिए, आपकी आवाज़ साफ़ नहीं सुनाई दी। कृपया दोबारा बोलें।';
  return "Sorry, I didn't catch that. Could you please say it again?";
}

function buildFallbackReply(lang: string): string {
  if (lang === 'te-IN') return 'క్షమించండి, ఇప్పుడు కనెక్ట్ చేయడంలో సమస్య ఉంది. దయచేసి మళ్ళీ ప్రయత్నించండి.';
  if (lang === 'hi-IN') return 'माफ़ कीजिए, अभी कनेक्ट करने में दिक्कत आ रही है। कृपया फिर से कोशिश करें।';
  return 'Sorry, I had trouble processing that. Please try again.';
}

const INDIC_TRANSLIT_MAP: Record<string, string> = {
  // Devanagari consonants & vowels
  'अ': 'a', 'आ': 'a', 'इ': 'i', 'ई': 'i', 'उ': 'u', 'ऊ': 'u', 'ए': 'e', 'ऐ': 'e', 'ओ': 'o', 'औ': 'o',
  'ा': 'a', 'ि': 'i', 'ी': 'i', 'ु': 'u', 'ू': 'u', 'े': 'e', 'ै': 'e', 'ो': 'o', 'ौ': 'o', '्': '',
  'क': 'k', 'ख': 'k', 'ग': 'g', 'घ': 'g', 'च': 'c', 'छ': 'c', 'ज': 'j', 'झ': 'j',
  'ट': 't', 'ठ': 't', 'ड': 'd', 'ढ': 'd', 'ण': 'n',
  'त': 't', 'थ': 't', 'द': 'd', 'ध': 'd', 'न': 'n',
  'प': 'p', 'फ': 'f', 'ब': 'b', 'भ': 'b', 'म': 'm',
  'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 's', 'ष': 's', 'स': 's', 'ह': 'h',
  'ं': 'n', 'ँ': 'n',
  // Telugu consonants & vowels
  'అ': 'a', 'ఆ': 'a', 'ఇ': 'i', 'ఈ': 'i', 'ఉ': 'u', 'ఊ': 'u', 'ఎ': 'e', 'ఏ': 'e', 'ఐ': 'e', 'ఒ': 'o', 'ఓ': 'o', 'ఔ': 'o',
  'ా': 'a', 'ి': 'i', 'ీ': 'i', 'ు': 'u', 'ూ': 'u', 'ె': 'e', 'ే': 'e', 'ై': 'e', 'ొ': 'o', 'ో': 'o', 'ౌ': 'o', '్': '',
  'క': 'k', 'ఖ': 'k', 'గ': 'g', 'ఘ': 'g', 'చ': 'c', 'ఛ': 'c', 'జ': 'j', 'ఝ': 'j',
  'ట': 't', 'ఠ': 't', 'డ': 'd', 'ఢ': 'd', 'ణ': 'n',
  'త': 't', 'థ': 't', 'ద': 'd', 'ధ': 'd', 'న': 'n',
  'ప': 'p', 'ఫ': 'f', 'బ': 'b', 'భ': 'b', 'మ': 'm',
  'య': 'y', 'ర': 'r', 'ల': 'l', 'ళ': 'l', 'వ': 'v', 'శ': 's', 'ష': 's', 'స': 's', 'హ': 'h',
  'ం': 'n',
};

function transliterateIndicToLatin(input: string): string {
  let out = '';
  for (const ch of input) {
    out += INDIC_TRANSLIT_MAP[ch] ?? ch;
  }
  return out;
}

/** Normalize Indic/English phonetic spelling variations (e.g. ka/kha, bojanam/bhojanam, Telugu/Devanagari). */
export function normalizePhoneticToken(token: string): string {
  return transliterateIndicToLatin(token)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/kh/g, 'k')
    .replace(/gh/g, 'g')
    .replace(/bh/g, 'b')
    .replace(/ph/g, 'f')
    .replace(/th/g, 't')
    .replace(/dh/g, 'd')
    .replace(/ch/g, 'c')
    .replace(/sh/g, 's')
    .replace(/aa/g, 'a')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u');
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] =
        a[i - 1] === b[j - 1]
          ? prev
          : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}

export function scoreRestaurantMatch(
  displayName: string,
  cuisines: readonly string[],
  rawQuery: string,
): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 1;
  const nameLower = displayName.toLowerCase();
  if (nameLower === q) return 1.0;
  if (nameLower.includes(q)) return 0.95;

  const qTokens = q
    .split(/\s+/)
    .map(normalizePhoneticToken)
    .filter((t) => t.length > 0);
  if (qTokens.length === 0) return 0;

  const targetTokens = `${displayName} ${cuisines.join(' ')}`
    .toLowerCase()
    .split(/\s+/)
    .map(normalizePhoneticToken)
    .filter((t) => t.length > 0);

  if (targetTokens.length === 0) return 0;

  let matchedWeight = 0;
  for (const qt of qTokens) {
    let bestTokenScore = 0;
    for (const tt of targetTokens) {
      if (tt === qt) {
        bestTokenScore = 1;
        break;
      }
      if (tt.includes(qt) || qt.includes(tt)) {
        bestTokenScore = Math.max(bestTokenScore, 0.85);
        continue;
      }
      const dist = levenshtein(qt, tt);
      const maxLen = Math.max(qt.length, tt.length);
      if ((maxLen >= 4 && dist <= 1) || (maxLen >= 6 && dist <= 2)) {
        bestTokenScore = Math.max(bestTokenScore, 1 - dist / maxLen);
      }
    }
    matchedWeight += bestTokenScore;
  }

  return matchedWeight / qTokens.length;
}

export function createAparnaVoiceRoute(options: AparnaVoiceRouteOptions): Router {
  const router = Router();
  const sessions = new Map<string, AparnaSessionState>();
  const processedTurns = new Map<string, { payload: Record<string, unknown>; expiresAt: number }>();

  const pruneSessions = () => {
    const now = Date.now();
    const cutoff = now - SESSION_TTL_MS;
    for (const [k, s] of sessions.entries()) {
      if (s.updatedAt < cutoff) sessions.delete(k);
    }
    for (const [tk, tv] of processedTurns.entries()) {
      if (tv.expiresAt < now) processedTurns.delete(tk);
    }
  };

  const turnLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: options.rateLimitMax ?? 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => `${req.user?.uid || 'anon'}:${ipKeyGenerator(req.ip || '127.0.0.1')}`,
    message: {
      success: false,
      code: 'APARNA_RATE_LIMITED',
      error: 'Too many voice turns. Please wait a moment.',
    },
  });

  const loadAvailableMenu = async (tenantId: string, tenantSlug?: string) => {
    const snap = await queryMenuForTenant(options.db, tenantId, tenantSlug);
    const items: Array<{ id: string; name: string; price: number; isVeg: boolean; isAvailable: boolean }> = [];
    for (const doc of snap.docs) {
      const parsed = parseFirestoreMenuItem(doc.id, doc.data() as Record<string, unknown>);
      if (!parsed || parsed.isAvailable === false) continue;
      items.push({
        id: parsed.id,
        name: parsed.name,
        price: parsed.price,
        isVeg: parsed.type === 'veg',
        isAvailable: parsed.isAvailable,
      });
    }
    return items;
  };

  const executeTool = async (
    toolName: string,
    args: Record<string, unknown>,
    session: AparnaSessionState,
    uiActions: AparnaUiAction[],
  ): Promise<Record<string, unknown>> => {
    const requireRestaurant = (requestedSlug?: string): Record<string, unknown> | null => {
      if (session.scope !== 'restaurant' || !session.tenantId) {
        return {
          ok: false,
          code: 'MARKETPLACE_READONLY_SCOPE',
          error: 'Please select a restaurant first before adding items or placing an order.',
        };
      }
      const reqSlug = (requestedSlug || '').trim();
      const lockedSlug = (session.restaurantSlug || session.tenantId).trim();
      if (reqSlug && reqSlug !== session.tenantId && reqSlug !== lockedSlug) {
        return {
          ok: false,
          code: 'CROSS_TENANT_FORBIDDEN',
          error: `This session is locked to ${session.restaurantName || lockedSlug}. Switch restaurants to order from ${reqSlug}.`,
        };
      }
      return null;
    };

    switch (toolName) {
      case 'search_restaurants': {
        const query = String(args.query ?? '').trim();
        const vegOnly = args.veg_only === true;

        const { restaurants: geoRestaurants } = await loadMarketplaceRestaurants(options.db, {
          lat: session.lat,
          lng: session.lng,
        });

        let pool = geoRestaurants.map((r) => ({
          id: r.restaurantId,
          slug: r.restaurantSlug || r.restaurantId,
          name: r.displayName,
          cuisines: [...r.cuisines],
          isPureVeg: r.dietaryClassification === 'pure_veg',
          isOpen: r.isOpen,
          rating: r.rating,
        }));

        // If geo-radius pool is empty (e.g. missing/default coordinates) or query has no hit,
        // widen to all visible marketplace discovery_profiles (same source as Home screen).
        if (pool.length === 0 || (query && !pool.some((r) => scoreRestaurantMatch(r.name, r.cuisines, query) >= 0.45))) {
          const profiles = await loadVisibleDiscoveryProfiles(options.db).catch(() => []);
          const seen = new Set(pool.map((p) => p.id));
          for (const { tenantId, profile } of profiles) {
            if (seen.has(tenantId)) continue;
            seen.add(tenantId);
            pool.push({
              id: tenantId,
              slug: profile.slug || tenantId,
              name: profile.displayName || profile.slug || tenantId,
              cuisines: Array.isArray(profile.cuisines) ? [...profile.cuisines] : [],
              isPureVeg: profile.dietaryClassification === 'pure_veg',
              isOpen: profile.isOpen !== false,
              rating: profile.rating,
            });
          }
        }

        if (vegOnly) {
          pool = pool.filter((r) => r.isPureVeg);
          uiActions.push({ type: 'filter_veg', vegOnly: true });
        }

        if (query) {
          const scored = pool
            .map((r) => ({
              restaurant: r,
              score: scoreRestaurantMatch(r.name, r.cuisines, query),
            }))
            .sort((a, b) => b.score - a.score);

          console.info(
            JSON.stringify({
              event: 'aparna_search_restaurants_scored',
              query,
              poolCount: pool.length,
              candidates: scored.slice(0, 6).map((s) => ({
                id: s.restaurant.id,
                slug: s.restaurant.slug,
                name: s.restaurant.name,
                score: Number(s.score.toFixed(3)),
              })),
            }),
          );

          const matchedScored = scored.filter((entry) => entry.score >= 0.45);

          if (matchedScored.length === 0) {
            return {
              ok: true,
              vegOnly,
              restaurants: [],
              message: `No matching marketplace kitchen found for "${query}".`,
            };
          }

          const top = matchedScored[0];
          const secondScore = matchedScored[1]?.score ?? 0;
          const isUnambiguous =
            matchedScored.length === 1 || (top.score >= 0.65 && top.score - secondScore >= 0.15);

          if (isUnambiguous) {
            const matched = top.restaurant;
            session.scope = 'restaurant';
            session.tenantId = matched.id;
            session.restaurantSlug = matched.slug;
            session.restaurantName = matched.name;
            uiActions.push({
              type: 'select_restaurant',
              slug: matched.slug,
              tenantId: matched.id,
              name: matched.name,
            });
            const menuItems = await loadAvailableMenu(matched.id, matched.slug).catch(() => []);
            return {
              ok: true,
              selected: true,
              ambiguous: false,
              restaurantId: matched.id,
              restaurantSlug: matched.slug,
              restaurantName: matched.name,
              restaurants: [matched],
              menuPreview: menuItems.slice(0, 12),
            };
          }

          return {
            ok: true,
            ambiguous: true,
            vegOnly,
            restaurants: matchedScored.slice(0, 5).map((s) => s.restaurant),
            message: 'Multiple kitchens matched. Ask the customer which one they would like to open.',
          };
        }

        return {
          ok: true,
          vegOnly,
          restaurants: pool.slice(0, 8),
        };
      }

      case 'select_restaurant': {
        const rawSlug = String(args.restaurant_slug ?? '').trim();
        if (!rawSlug) return { ok: false, error: 'restaurant_slug is required.' };
        const loaded = await loadTenantBySlug(options.db, rawSlug);
        if (!loaded) {
          return { ok: false, error: `Restaurant not found: ${rawSlug}` };
        }
        session.scope = 'restaurant';
        session.tenantId = loaded.tenant.id;
        session.restaurantSlug = loaded.tenant.slug || loaded.tenant.id;
        const rawName =
          typeof loaded.raw?.displayName === 'string'
            ? loaded.raw.displayName
            : typeof loaded.raw?.name === 'string'
              ? loaded.raw.name
              : typeof loaded.raw?.businessName === 'string'
                ? loaded.raw.businessName
                : '';
        session.restaurantName =
          loaded.tenant.displayName ||
          rawName.trim() ||
          session.restaurantName ||
          loaded.tenant.slug ||
          loaded.tenant.id;
        uiActions.push({
          type: 'select_restaurant',
          slug: session.restaurantSlug,
          tenantId: session.tenantId,
          name: session.restaurantName,
        });
        return {
          ok: true,
          selected: true,
          restaurantSlug: session.restaurantSlug,
          restaurantName: session.restaurantName,
        };
      }

      case 'search_menu': {
        const targetSlug = String(args.restaurant_slug ?? session.restaurantSlug ?? session.tenantId ?? '').trim();
        if (!targetSlug) {
          return { ok: false, error: 'Please specify or select a kitchen first.' };
        }
        const loaded = await loadTenantBySlug(options.db, targetSlug);
        if (!loaded) {
          return { ok: false, error: `Restaurant not found: ${targetSlug}` };
        }
        const items = await loadAvailableMenu(loaded.tenant.id, loaded.tenant.slug);
        const q = String(args.query ?? '').trim();
        const vegOnly = args.veg_only === true;
        const vegFiltered = items.filter((item) => !vegOnly || item.isVeg);
        const matched = q
          ? vegFiltered
              .map((item) => ({
                item,
                score: scoreRestaurantMatch(item.name, [], q),
              }))
              .filter((e) => e.score >= 0.6)
              .sort((a, b) => b.score - a.score)
              .map((e) => e.item)
          : vegFiltered;
        if (q && matched.length > 0) {
          session.lastDiscussedDish = {
            id: matched[0].id,
            name: matched[0].name,
            price: matched[0].price,
            isVeg: matched[0].isVeg,
          };
        }
        uiActions.push({
          type: 'open_kitchen',
          slug: loaded.tenant.slug || loaded.tenant.id,
          name: loaded.tenant.displayName,
        });
        return {
          ok: true,
          restaurantSlug: loaded.tenant.slug || loaded.tenant.id,
          restaurantName: loaded.tenant.displayName,
          items: matched.slice(0, 15),
        };
      }

      case 'search_dishes': {
        const q = String(args.query ?? '').trim();
        if (!q) return { ok: false, error: 'query is required.' };
        const vegOnly = args.veg_only === true;
        const context = await loadSearchContext(options.db, session.lat, session.lng);
        const response = await buildMenuItemSearchResponse(q, context, 10, { vegOnly });
        return {
          ok: true,
          items: response.items.slice(0, 10).map((item) => ({
            id: item.foodId,
            name: item.name,
            price: item.price,
            isVeg: item.isVeg,
            restaurantSlug: item.restaurantSlug,
            restaurantName: item.restaurantName,
          })),
        };
      }

      case 'add_to_cart': {
        const scopeErr = requireRestaurant(args.restaurant_slug as string | undefined);
        if (scopeErr) return scopeErr;
        const rawItemName = String(args.item_name ?? '').trim();
        const itemName = rawItemName || session.lastDiscussedDish?.name || '';
        const qty = Number(args.quantity ?? 1);
        if (!itemName) return { ok: false, error: 'item_name is required.' };
        if (!Number.isInteger(qty) || qty < 1 || qty > MAX_CART_ITEM_QTY) {
          return { ok: false, error: `Quantity must be a whole number between 1 and ${MAX_CART_ITEM_QTY}.` };
        }
        const menu = await loadAvailableMenu(session.tenantId!, session.restaurantSlug || undefined);
        const qLower = itemName.toLowerCase();
        const dish =
          menu.find((m) => m.name.toLowerCase() === qLower) ||
          menu.find((m) => m.name.toLowerCase().includes(qLower)) ||
          menu.find((m) => qLower.includes(m.name.toLowerCase())) ||
          menu
            .map((m) => ({ item: m, score: scoreRestaurantMatch(m.name, [], itemName) }))
            .filter((e) => e.score >= 0.6)
            .sort((a, b) => b.score - a.score)[0]?.item;
        if (!dish) {
          return { ok: false, error: `${itemName} is not currently available at ${session.restaurantName || session.restaurantSlug}.` };
        }
        const existing = session.cartItems[dish.id];
        const newQty = (existing?.quantity ?? 0) + qty;
        if (newQty > MAX_CART_ITEM_QTY) {
          return { ok: false, error: `Maximum ${MAX_CART_ITEM_QTY} units allowed per item.` };
        }
        const slug = session.restaurantSlug || session.tenantId!;
        session.cartItems[dish.id] = {
          id: dish.id,
          name: dish.name,
          price: dish.price,
          quantity: newQty,
          isVeg: dish.isVeg,
          restaurantSlug: slug,
        };
        uiActions.push({
          type: 'cart_add',
          restaurantSlug: slug,
          restaurantName: session.restaurantName || slug,
          itemId: dish.id,
          itemName: dish.name,
          unitPrice: dish.price,
          isVeg: dish.isVeg,
          quantity: qty,
        });
        return { ok: true, added: dish.name, quantity: newQty, unitPrice: dish.price };
      }

      case 'update_cart_quantity': {
        const scopeErr = requireRestaurant();
        if (scopeErr) return scopeErr;
        const qLower = String(args.item_name ?? '').trim().toLowerCase();
        const qty = Number(args.quantity);
        if (!Number.isInteger(qty) || qty < 0 || qty > MAX_CART_ITEM_QTY) {
          return { ok: false, error: `Quantity must be between 0 and ${MAX_CART_ITEM_QTY}.` };
        }
        const targetId = Object.keys(session.cartItems).find((id) =>
          session.cartItems[id].name.toLowerCase().includes(qLower),
        );
        if (!targetId) return { ok: false, error: `${args.item_name} is not in your cart.` };
        if (qty === 0) {
          const removed = session.cartItems[targetId];
          delete session.cartItems[targetId];
          uiActions.push({ type: 'cart_remove', itemId: targetId });
          return { ok: true, removed: removed.name };
        }
        session.cartItems[targetId].quantity = qty;
        uiActions.push({ type: 'cart_update', itemId: targetId, quantity: qty });
        return { ok: true, item: session.cartItems[targetId] };
      }

      case 'remove_from_cart': {
        const scopeErr = requireRestaurant();
        if (scopeErr) return scopeErr;
        const qLower = String(args.item_name ?? '').trim().toLowerCase();
        const targetId = Object.keys(session.cartItems).find((id) =>
          session.cartItems[id].name.toLowerCase().includes(qLower),
        );
        if (!targetId) return { ok: false, error: `${args.item_name} is not in your cart.` };
        const removed = session.cartItems[targetId];
        delete session.cartItems[targetId];
        uiActions.push({ type: 'cart_remove', itemId: targetId });
        return { ok: true, removed: removed.name };
      }

      case 'calculate_checkout_totals': {
        const scopeErr = requireRestaurant();
        if (scopeErr) return scopeErr;
        const cartList = Object.values(session.cartItems);
        if (cartList.length === 0) {
          return { ok: false, error: 'Your cart is currently empty.' };
        }
        const orderType = args.order_type === 'pickup' ? 'pickup' : 'delivery';
        const { quote } = await buildMarketplaceQuote(options.db, {
          restaurantId: session.tenantId!,
          orderType,
          customerLat: session.lat,
          customerLng: session.lng,
          lines: cartList.map((item) => ({ itemId: item.id, quantity: item.quantity })),
        });
        return { ok: true, quote };
      }

      case 'place_order': {
        const scopeErr = requireRestaurant();
        if (scopeErr) return scopeErr;
        const cartList = Object.values(session.cartItems);
        if (cartList.length === 0) {
          return { ok: false, error: 'Your cart is empty.' };
        }
        const confirmed = args.customer_confirmed === true;
        const orderType = args.order_type === 'pickup' ? 'pickup' : 'delivery';
        const paymentMethod =
          args.payment_method === 'razorpay'
            ? 'razorpay'
            : args.payment_method === 'upi'
              ? 'upi'
              : 'cod';

        const { quote } = await buildMarketplaceQuote(options.db, {
          restaurantId: session.tenantId!,
          orderType,
          customerLat: session.lat,
          customerLng: session.lng,
          lines: cartList.map((item) => ({ itemId: item.id, quantity: item.quantity })),
        });

        if (!confirmed) {
          session.pendingConfirmation = true;
          return {
            ok: true,
            requiresExplicitConfirmation: true,
            quote: {
              itemTotal: quote.itemTotal,
              deliveryFee: quote.deliveryFee,
              packagingFee: quote.packagingFee,
              taxAmount: quote.taxAmount,
              grandTotal: quote.grandTotal,
              deliveryServiceable: quote.deliveryServiceable,
            },
            message: 'Please confirm if you want to place this order.',
          };
        }

        if (orderType === 'delivery' && quote.deliveryServiceable === false) {
          return {
            ok: false,
            error: 'Delivery is outside this kitchen service radius. Please switch to pickup or another kitchen.',
          };
        }

        // For online payments (UPI/Razorpay) or missing phone/address, hand off to Checkout safely
        if (paymentMethod !== 'cod' || !session.customerPhone) {
          session.pendingConfirmation = false;
          uiActions.push({
            type: 'navigate_checkout',
            restaurantSlug: session.restaurantSlug || session.tenantId,
          });
          return {
            ok: true,
            navigatedToCheckout: true,
            grandTotal: quote.grandTotal,
            note: 'Opening Checkout so the customer can complete address and payment.',
          };
        }

        const result = await placeMarketplaceOrder(options.db, options.fieldValue, {
          restaurantId: session.tenantId!,
          userId: session.uid,
          customerName: session.customerName || 'Customer',
          phone: session.customerPhone,
          deliveryAddress: session.deliveryAddress || 'Customer Delivery Address',
          customerLat: session.lat,
          customerLng: session.lng,
          orderType,
          paymentMethod: 'cod',
          lines: cartList.map((item) => ({ itemId: item.id, quantity: item.quantity })),
        });

        if (result.kind === 'cod') {
          const orderDoc = await options.db.collection('orders').doc(result.orderId).get();
          if (orderDoc.exists) {
            void options.notifyCustomer?.(
              { id: orderDoc.id, ...orderDoc.data() },
              String(orderDoc.data()?.status || 'PLACED'),
            );
          }
          session.cartItems = {};
          session.pendingConfirmation = false;
          uiActions.push({ type: 'cart_clear' });
          uiActions.push({
            type: 'order_placed',
            orderId: result.orderId,
            orderNumber: result.orderNumber,
          });
          uiActions.push({ type: 'open_orders', orderId: result.orderId });
          return {
            ok: true,
            placed: true,
            orderId: result.orderId,
            orderNumber: result.orderNumber,
            paymentMethod: 'cod',
            grandTotal: quote.grandTotal,
            kitchenNotified: true,
          };
        }

        return { ok: true, result };
      }

      case 'get_order_status': {
        const orderId = String(args.order_id ?? '').trim();
        uiActions.push({ type: 'open_orders', orderId });
        if (orderId) {
          const order = await getMarketplaceOrderForUser(options.db, session.uid, orderId);
          if (!order) return { ok: false, error: 'Order not found for your account.' };
          return { ok: true, order };
        }
        const orders = await listMarketplaceOrdersForUser(options.db, session.uid, 5);
        return { ok: true, orders };
      }

      case 'request_order_support': {
        const orderId = String(args.order_id ?? '').trim();
        uiActions.push({ type: 'open_orders', orderId });
        return {
          ok: true,
          automatedMutationSupported: false,
          message:
            'Order modifications, cancellations, and refunds require kitchen or support confirmation. Opening your Orders screen.',
        };
      }

      default:
        return { ok: false, error: `Unknown tool: ${toolName}` };
    }
  };

  router.post('/aparna/turn', options.verifyFirebaseToken, turnLimiter, async (req: any, res) => {
    const startedAt = Date.now();
    const requestId =
      (typeof req.correlationId === 'string' && req.correlationId.trim()) ||
      randomUUID();
    let stage = 'auth';
    const logStage = (s: string, extra: Record<string, unknown> = {}) => {
      console.info(
        JSON.stringify({
          event: 'aparna_voice_stage',
          requestId,
          stage: s,
          elapsedMs: Date.now() - startedAt,
          ...extra,
        }),
      );
    };

    const uid = typeof req.user?.uid === 'string' ? req.user.uid.trim() : '';
    if (!uid) {
      logStage('auth_failed', { status: 401 });
      return res.status(401).json({
        success: false,
        requestId,
        code: 'UNAUTHORIZED',
        error: 'Valid Firebase authentication is required.',
      });
    }
    logStage('auth_ok', { uid });

    try {
      pruneSessions();
      const body = req.body || {};
      const rawTurnId =
        (typeof body.turnId === 'string' && body.turnId.trim()) ||
        (typeof req.headers?.['x-turn-id'] === 'string' && req.headers['x-turn-id'].trim()) ||
        '';
      const turnCacheKey = rawTurnId ? `${uid}:${rawTurnId.slice(0, 80)}` : '';
      if (turnCacheKey) {
        const cachedTurn = processedTurns.get(turnCacheKey);
        if (cachedTurn && cachedTurn.expiresAt > Date.now()) {
          logStage('turn_idempotency_hit', { turnId: rawTurnId });
          return res.status(200).json({ ...cachedTurn.payload, idempotentReplay: true });
        }
      }
      const rawSessionId =
        typeof body.sessionId === 'string' && body.sessionId.trim()
          ? body.sessionId.trim().slice(0, 80)
          : randomUUID();
      const sessionKey = `${uid}:${rawSessionId}`;

      const reqScope =
        typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : '';
      const reqTenantId =
        typeof body.tenantId === 'string' ? body.tenantId.trim() : '';
      const reqSlug =
        typeof body.restaurantSlug === 'string' ? body.restaurantSlug.trim() : '';
      const requestedKitchen = reqTenantId || reqSlug;

      let session = sessions.get(sessionKey);
      if (!session) {
        session = {
          sessionId: rawSessionId,
          uid,
          scope: requestedKitchen ? 'restaurant' : 'marketplace',
          tenantId: requestedKitchen || null,
          restaurantSlug: requestedKitchen || null,
          restaurantName:
            typeof body.restaurantName === 'string' && body.restaurantName.trim()
              ? body.restaurantName.trim()
              : null,
          lat: typeof body.lat === 'number' && Number.isFinite(body.lat) ? body.lat : DEFAULT_LAT,
          lng: typeof body.lng === 'number' && Number.isFinite(body.lng) ? body.lng : DEFAULT_LNG,
          customerPhone:
            typeof body.customerPhone === 'string' && body.customerPhone.trim()
              ? body.customerPhone.trim()
              : typeof req.user?.phone_number === 'string'
                ? req.user.phone_number
                : null,
          customerName:
            typeof body.customerName === 'string' && body.customerName.trim()
              ? body.customerName.trim()
              : typeof req.user?.name === 'string'
                ? req.user.name
                : null,
          deliveryAddress:
            typeof body.deliveryAddress === 'string' && body.deliveryAddress.trim()
              ? body.deliveryAddress.trim()
              : null,
          cartItems: {},
          lastDiscussedDish: null,
          pendingConfirmation: false,
          history: [],
          updatedAt: Date.now(),
        };
        sessions.set(sessionKey, session);
      } else {
        session.updatedAt = Date.now();
        if (typeof body.lat === 'number' && Number.isFinite(body.lat)) session.lat = body.lat;
        if (typeof body.lng === 'number' && Number.isFinite(body.lng)) session.lng = body.lng;
        if (typeof body.customerPhone === 'string' && body.customerPhone.trim()) {
          session.customerPhone = body.customerPhone.trim();
        }
        if (typeof body.deliveryAddress === 'string' && body.deliveryAddress.trim()) {
          session.deliveryAddress = body.deliveryAddress.trim();
        }
      }

      // Keep restaurant context in sync if client navigated to a restaurant
      if (requestedKitchen && requestedKitchen !== session.tenantId && requestedKitchen !== session.restaurantSlug) {
        const loaded = await loadTenantBySlug(options.db, requestedKitchen);
        if (loaded) {
          session.scope = 'restaurant';
          session.tenantId = loaded.tenant.id;
          session.restaurantSlug = loaded.tenant.slug || loaded.tenant.id;
          session.restaurantName = loaded.tenant.displayName || loaded.tenant.slug || loaded.tenant.id;
        }
      } else if (body.resetScope === true && reqScope === 'marketplace' && !requestedKitchen && session.scope !== 'marketplace') {
        session.scope = 'marketplace';
        session.tenantId = null;
        session.restaurantSlug = null;
        session.restaurantName = null;
      }

      // Sync client cart items if provided
      if (Array.isArray(body.cartItems)) {
        const nextCart: Record<string, AparnaCartItem> = {};
        for (const rawItem of body.cartItems) {
          if (!rawItem || typeof rawItem !== 'object') continue;
          const id = String(rawItem.itemId || rawItem.id || '').trim();
          const name = String(rawItem.name || '').trim();
          const qty = Number(rawItem.quantity ?? 1);
          const price = Number(rawItem.price ?? rawItem.unitPrice ?? 0);
          if (!id || !name || !Number.isFinite(qty) || qty < 1) continue;
          nextCart[id] = {
            id,
            name,
            price: Number.isFinite(price) ? price : 0,
            quantity: Math.min(MAX_CART_ITEM_QTY, Math.round(qty)),
            isVeg: rawItem.isVeg !== false,
            restaurantSlug: String(rawItem.restaurantSlug || session.restaurantSlug || session.tenantId || ''),
          };
        }
        session.cartItems = nextCart;
      }

      const preferredLang =
        typeof body.preferredLanguage === 'string' && body.preferredLanguage.trim()
          ? body.preferredLanguage.trim()
          : 'unknown';

      let transcript = typeof body.transcript === 'string' ? body.transcript.trim() : '';
      let sttLanguage: string | undefined;

      if (!transcript && typeof body.audioBase64 === 'string' && body.audioBase64.trim()) {
        stage = 'stt';
        const audioBuffer = Buffer.from(body.audioBase64.trim(), 'base64');
        if (audioBuffer.length === 0) {
          return res.status(400).json({
            success: false,
            requestId,
            code: 'STT_INVALID_AUDIO',
            error: 'Audio buffer cannot be empty.',
          });
        }
        if (audioBuffer.length > MAX_AUDIO_BYTES) {
          return res.status(413).json({
            success: false,
            requestId,
            code: 'STT_AUDIO_TOO_LARGE',
            error: 'Audio clip exceeds 10 MB limit.',
          });
        }

        const mimeType = typeof body.mimeType === 'string' && body.mimeType.trim()
          ? body.mimeType.trim()
          : 'audio/wav';
        logStage('stt_start', { audioBytes: audioBuffer.length, mimeType, preferredLang });

        let keyterms: string[] = [];
        if (session.tenantId) {
          const cachedKt = keytermsCache.get(session.tenantId);
          if (cachedKt && cachedKt.expiresAt > Date.now()) {
            keyterms = cachedKt.terms;
          } else {
            keyterms = await fetchRestaurantDishesKeyterms(options.db, session.tenantId, 40).catch(() => []);
            keytermsCache.set(session.tenantId, {
              terms: keyterms,
              expiresAt: Date.now() + KEYTERMS_CACHE_TTL_MS,
            });
          }
        }
        const sanitized = sanitizeKeyterms(keyterms, 50, 64);

        const sttResult = options.transcribeAudio
          ? await options.transcribeAudio({
              audioBuffer,
              mimeType,
              language: preferredLang,
              model: 'saaras:v4',
              keyterms: sanitized.length > 0 ? sanitized : undefined,
            })
          : await (async () => {
              const cfg = readVoiceConfig();
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), cfg.sttTimeoutMs);
              try {
                return await getSttProvider().transcribe(
                  {
                    audioBuffer,
                    mimeType,
                    language: preferredLang,
                    mode: 'transcribe',
                    model: 'saaras:v4',
                    keyterms: sanitized.length > 0 ? sanitized : undefined,
                  },
                  controller.signal,
                );
              } finally {
                clearTimeout(timer);
              }
            })();

        transcript = (sttResult.transcript || '').trim();
        sttLanguage = sttResult.language;
        logStage('stt_done', { sttLanguage, transcriptChars: transcript.length, transcript });
      }

      if (!transcript && typeof body.audioBase64 !== 'string') {
        return res.status(400).json({
          success: false,
          requestId,
          code: 'INVALID_INPUT',
          error: 'Either audioBase64 or transcript is required.',
        });
      }

      const detectedLang = detectLanguage(transcript, sttLanguage || (preferredLang !== 'unknown' ? preferredLang : undefined));
      const includeAudio = body.includeAudio !== false;

      if (!transcript) {
        const retryReply = buildEmptyTranscriptReply(detectedLang);
        let audioPayload: Record<string, unknown> = {};
        if (includeAudio) {
          const retrySpeaker = resolveAparnaV4Speaker(detectedLang);
          const tts = await (options.synthesizeSpeech
            ? options.synthesizeSpeech(retryReply, {
                lang: detectedLang,
                voiceId: retrySpeaker,
                model: 'bulbul:v4-flash',
              })
            : generateTtsAudio(retryReply, {
                lang: detectedLang,
                voiceId: retrySpeaker,
                model: 'bulbul:v4-flash',
              })
          ).catch(() => null);
          if (tts && tts.audioBuffer.length > 0) {
            audioPayload = {
              audioBase64: tts.audioBuffer.toString('base64'),
              audioContentType: tts.contentType,
              ttsProvider: tts.provider,
              ttsModel: tts.model,
              speaker: tts.speaker,
            };
          }
        }
        return res.status(200).json({
          success: true,
          emptyTranscript: true,
          sessionId: session.sessionId,
          transcript: '',
          language: detectedLang,
          reply: retryReply,
          scope: session.scope,
          tenantId: session.tenantId,
          restaurantName: session.restaurantName,
          cartItems: Object.values(session.cartItems),
          uiActions: [],
          latencyMs: Date.now() - startedAt,
          ...audioPayload,
        });
      }

      const contextNote =
        `[Session context: scope=${session.scope}, ` +
        `restaurant=${session.restaurantName ? `${session.restaurantName} (${session.restaurantSlug})` : 'none'}, ` +
        `cartItems=${Object.values(session.cartItems).map((i) => `${i.quantity}x ${i.name} (₹${i.price})`).join(', ') || 'empty'}, ` +
        `detectedLanguage=${detectedLang}]`;

      const messages: ChatMessage[] = [
        { role: 'system', content: `${APARNA_SYSTEM_PROMPT}\n${contextNote}` },
        ...session.history.slice(-MAX_HISTORY_MESSAGES),
        { role: 'user', content: transcript },
      ];

      stage = 'llm';
      logStage('llm_start', { detectedLang, scope: session.scope, tenantId: session.tenantId });
      const routerInstance = options.modelRouter ?? getSarvamModelRouter();
      const uiActions: AparnaUiAction[] = [];
      let finalReply = '';

      for (let step = 0; step < 4; step++) {
        const llmRes = await routerInstance.complete({
          role: 'VOICE_CONVERSATION',
          messages,
          tools: APARNA_TOOLS,
          toolChoice: 'auto',
          temperature: 0.25,
          maxTokens: 350,
          tenantId: session.tenantId || undefined,
          customerId: uid,
          strictLive: true,
        });

        const msg = llmRes.message;
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          messages.push({
            role: 'assistant',
            content: msg.content ?? null,
            tool_calls: msg.tool_calls,
          });
          for (const call of msg.tool_calls) {
            stage = `tool:${call.function.name}`;
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = call.function.arguments ? JSON.parse(call.function.arguments) : {};
            } catch {
              parsedArgs = {};
            }
            logStage('tool_call', { tool: call.function.name, toolCallId: call.id, args: parsedArgs });
            const toolResult = await executeTool(call.function.name, parsedArgs, session, uiActions);
            logStage('tool_done', { tool: call.function.name, toolCallId: call.id, ok: toolResult.ok !== false, selected: toolResult.selected, count: Array.isArray(toolResult.restaurants) ? toolResult.restaurants.length : Array.isArray(toolResult.items) ? toolResult.items.length : undefined });
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              name: call.function.name,
              content: JSON.stringify(toolResult),
            });
          }
          stage = 'llm';
          continue;
        }

        finalReply = sanitizeTechnicalIds((msg.content || '').trim());
        break;
      }

      if (!finalReply) {
        finalReply = buildFallbackReply(detectedLang);
      }
      logStage('llm_done', { replyChars: finalReply.length, uiActionsCount: uiActions.length });

      const replyLang = detectLanguage(finalReply, detectedLang);
      session.history.push(
        { role: 'user', content: transcript },
        { role: 'assistant', content: finalReply },
      );
      if (session.history.length > MAX_HISTORY_MESSAGES) {
        session.history = session.history.slice(-MAX_HISTORY_MESSAGES);
      }

      let audioPayload: Record<string, unknown> = {};
      if (includeAudio) {
        stage = 'tts';
        const aparnaSpeaker = resolveAparnaV4Speaker(replyLang);
        logStage('tts_start', { replyLang, speaker: aparnaSpeaker, model: 'bulbul:v4-flash' });
        const tts = await (options.synthesizeSpeech
          ? options.synthesizeSpeech(finalReply, {
              lang: replyLang,
              voiceId: aparnaSpeaker,
              model: 'bulbul:v4-flash',
            })
          : generateTtsAudio(finalReply, {
              lang: replyLang,
              voiceId: aparnaSpeaker,
              model: 'bulbul:v4-flash',
            }));
        if (!tts || !tts.audioBuffer || tts.audioBuffer.length === 0) {
          throw Object.assign(new Error('TTS synthesized empty audio payload'), {
            statusCode: 502,
            code: 'TTS_EMPTY_AUDIO',
          });
        }
        audioPayload = {
          audioBase64: tts.audioBuffer.toString('base64'),
          audioContentType: tts.contentType,
          ttsProvider: tts.provider,
          ttsModel: tts.model,
          speaker: tts.speaker,
        };
        logStage('tts_done', {
          speaker: tts.speaker,
          model: tts.model,
          audioBytes: tts.audioBuffer.length,
        });
      }

      const responsePayload: Record<string, unknown> = {
        success: true,
        requestId,
        sessionId: session.sessionId,
        transcript,
        language: replyLang,
        reply: finalReply,
        scope: session.scope,
        tenantId: session.tenantId,
        restaurantSlug: session.restaurantSlug,
        restaurantName: session.restaurantName,
        cartItems: Object.values(session.cartItems),
        uiActions,
        latencyMs: Date.now() - startedAt,
        ...audioPayload,
      };
      if (turnCacheKey) {
        processedTurns.set(turnCacheKey, {
          payload: responsePayload,
          expiresAt: Date.now() + TURN_CACHE_TTL_MS,
        });
      }
      return res.status(200).json(responsePayload);
    } catch (err: any) {
      const statusCode = err?.statusCode || 502;
      console.error(
        JSON.stringify({
          event: 'aparna_voice_error',
          requestId,
          stage,
          statusCode,
          code: err?.code || 'APARNA_TURN_FAILED',
          message: err?.message || 'Voice turn failed',
          elapsedMs: Date.now() - startedAt,
        }),
      );
      return res.status(statusCode).json({
        success: false,
        requestId,
        stage,
        code: err?.code || 'APARNA_TURN_FAILED',
        error: err?.message || 'Voice turn failed',
      });
    }
  });

  return router;
}
