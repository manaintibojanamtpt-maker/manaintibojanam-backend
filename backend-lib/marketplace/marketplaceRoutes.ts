import { checkoutAttemptRef, rejectCheckoutAttempt } from './customerCheckoutAttempt.js';
import type { Express, Request, Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import rateLimit from 'express-rate-limit';
import {
  buildMarketplaceCheckoutPrepare,
  buildMarketplaceQuote,
  createCheckoutCorrelationId,
  enabledPaymentMethods,
  placeMarketplaceOrder,
  type MarketplacePlaceRequest,
  type MarketplaceQuoteRequest,
} from './projectCheckout.js';
import { signGuestOrderToken, verifyGuestOrderToken, parseGuestAuthorizationHeader } from '../guestOrderToken.js';
import { projectOrderSummary } from './projectMarketplaceOrders.js';
import { normalizeOrderStatus } from '../orders/canonicalOrderLifecycle.js';
import { resolveCurrentCanonicalStatus } from '../orders/canonicalStatusWriter.js';
import { normalizeCustomerEmail } from '../shared/resolveCustomerEmail.js';
import {
  loadActivePublicCouponsForTenant,
  projectPublicRestaurantOffers,
} from './projectPublicCoupons.js';
import {
  createMarketplaceContextToken,
  parseFirestoreMenuItem,
  parseFirestoreTenant,
  projectFoodMenuV1,
  type FirestoreCategoryRecord,
  type FirestoreMenuItemRecord,
} from './projectFoodMenuV1.js';
import { parseOwnerCategoryDoc } from './ownerCategoryNormalization.js';
import { queryMenuForTenant } from './menuTenantQuery.js';
import { projectRestaurantExperience } from './projectRestaurantExperience.js';
import {
  buildDiscoveryCollection,
  buildDiscoveryHome,
  loadMarketplaceRestaurants,
  parseDiscoveryRequest,
  type DiscoveryCollectionId,
} from './projectDiscovery.js';
import {
  extractTenantSyncRevision,
  isStoreOpenNow,
  mergeSyncRevisions,
  normalizeSyncTimestamp,
  resolveStoreTiming,
} from './tenantProjectionHelpers.js';
import { readPoolSyncRevision } from './tenantSyncService.js';
import {
  getMarketplaceOrderForUser,
  getMarketplaceTrackingForGuest,
  listMarketplaceOrdersForUser,
} from './projectMarketplaceOrders.js';
import { shadowReadOrder, isProjectionReadsEnabled, isShadowReadsEnabled } from '../orders/orderLifecycleProjection.js';
import { registerMarketplaceCustomerRoutes } from './marketplaceCustomerRoutes.js';
import { registerMarketplaceLocationRoutes } from './marketplaceLocationRoutes.js';
import { loadTenantBySlug, loadTenantDocBySlug } from './marketplaceTenantLoader.js';
import { registerMarketplaceMediaPublicRoute } from './ownerStorefrontMediaRoutes.js';
import { notifyOwnerUpiOrderPending } from './ownerOrdersRoutes.js';
import {
  projectFoodBestsellers,
  projectFoodCategories,
  projectFoodRecommended,
} from './projectFoodCollections.js';
import {
  buildLegacySearchResponse,
  buildMenuItemSearchResponse,
  buildSearchCollections,
  buildSearchPlatformResponse,
  buildSearchRecent,
  buildSearchSuggestions,
  buildSearchTrending,
  loadSearchContext,
  parseSearchQueryParams,
} from './projectSearch.js';
import { readPlatformHomeHeroConfig } from './platformHomeHeroConfig.js';

function success<T>(
  value: T,
  options?: { correlationId?: string; tenantSyncRevision?: string },
) {
  return {
    ok: true as const,
    value,
    meta: {
      correlationId: options?.correlationId ?? createMarketplaceContextToken(),
      ...(options?.tenantSyncRevision ? { tenantSyncRevision: options.tenantSyncRevision } : {}),
    },
  };
}

function sendMarketplaceJson(
  res: Response,
  payload: unknown,
  options?: { cacheMaxAgeSec?: number },
): void {
  if (options?.cacheMaxAgeSec != null && options.cacheMaxAgeSec > 0) {
    res.set(
      'Cache-Control',
      `public, max-age=${options.cacheMaxAgeSec}, stale-while-revalidate=60`,
    );
  } else {
    res.set('Cache-Control', 'no-store, max-age=0');
  }
  res.json(payload);
}

function notFound(message: string) {
  return {
    ok: false as const,
    error: { code: 'NOT_FOUND', message, retryable: false },
  };
}

type FirebaseVerifyMiddleware = (req: Request, res: Response, next: () => void) => void;

/** Reuses verifyFirebaseToken when Bearer is present; guests proceed without req.user. */
function optionalFirebaseAuth(verifyFirebaseToken: FirebaseVerifyMiddleware): FirebaseVerifyMiddleware {
  return (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return next();
    }
    verifyFirebaseToken(req, res, next);
  };
}

function resolveAuthenticatedUserId(req: Request): string | null {
  const user = (req as Request & { user?: { uid?: string } }).user;
  return typeof user?.uid === 'string' && user.uid.trim() ? user.uid.trim() : null;
}



const MENU_DIETARY_CACHE_TTL_MS = 60_000;
const menuDietaryCache = new Map<
  string,
  { types: ('veg' | 'non-veg')[]; expiresAt: number }
>();

async function loadMenuDietaryTypes(
  db: Firestore,
  tenantId: string,
  tenantSlug?: string,
): Promise<('veg' | 'non-veg')[]> {
  const cacheKey = tenantId || tenantSlug || '';
  const cached = menuDietaryCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.types;
  }

  const snapshot = await queryMenuForTenant(db, tenantId, tenantSlug);
  const types: ('veg' | 'non-veg')[] = [];
  for (const doc of snapshot.docs) {
    const type = doc.data().type;
    types.push(type === 'veg' ? 'veg' : 'non-veg');
  }

  if (cacheKey) {
    menuDietaryCache.set(cacheKey, {
      types,
      expiresAt: Date.now() + MENU_DIETARY_CACHE_TTL_MS,
    });
  }
  return types;
}

async function loadMenuItems(
  db: Firestore,
  tenantId: string,
  tenantSlug?: string,
): Promise<{ items: FirestoreMenuItemRecord[]; menuSyncRevision?: string }> {
  const snapshot = await queryMenuForTenant(db, tenantId, tenantSlug);
  const items: FirestoreMenuItemRecord[] = [];
  let menuSyncRevision: string | undefined;
  for (const doc of snapshot.docs) {
    const raw = doc.data() as Record<string, unknown>;
    const revision = mergeSyncRevisions(
      menuSyncRevision,
      normalizeSyncTimestamp(raw.updatedAt),
    );
    if (revision) menuSyncRevision = revision;
    const parsed = parseFirestoreMenuItem(doc.id, raw);
    if (parsed) items.push(parsed);
  }
  return { items, menuSyncRevision };
}

async function loadManagedCategories(
  db: Firestore,
  tenantId: string,
  tenantSlug?: string,
): Promise<FirestoreCategoryRecord[]> {
  const keys = tenantSlug && tenantSlug !== tenantId ? [tenantId, tenantSlug] : [tenantId];
  const seen = new Set<string>();
  const categories: FirestoreCategoryRecord[] = [];
  for (const key of keys) {
    const snapshot = await db.collection('categories').where('tenantId', '==', key).get();
    for (const doc of snapshot.docs) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      const parsed = parseOwnerCategoryDoc(doc.id, doc.data() as Record<string, unknown>);
      if (!parsed) continue;
      categories.push({
        id: parsed.id,
        tenantId: parsed.tenantId,
        name: parsed.name,
        priority: parsed.priority,
        isActive: parsed.isActive,
        showOnHome: parsed.showOnHome,
        image: parsed.image || undefined,
      });
    }
  }
  return categories;
}

async function persistCustomerNotificationEmail(
  db: Firestore,
  userId: string | null | undefined,
  email: string | null | undefined,
): Promise<void> {
  const normalized = normalizeCustomerEmail(email);
  if (!userId || !normalized) return;
  await db.collection('users').doc(userId).set(
    {
      notificationEmail: normalized,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
}

export function registerMarketplaceRoutes(
  app: Express,
  db: Firestore,
  deps?: {
    verifyFirebaseToken?: (req: Request, res: Response, next: () => void) => void;
    sendWhatsAppNotification?: (to: string, message: string) => Promise<void>;
    notifyCustomer?: (order: Record<string, unknown>, status: string) => Promise<void>;
  },
): void {
  registerMarketplaceMediaPublicRoute(app, db);
  const prefix = '/api/marketplace';
  const verifyFirebaseToken = deps?.verifyFirebaseToken;

  const guestTrackingLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: {
      ok: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many tracking requests. Try again in a minute.',
        retryable: true,
      },
    },
    standardHeaders: true,
    legacyHeaders: false,
  });

  async function discoveryPool(req: Request) {
    const params = parseDiscoveryRequest(new URL(req.originalUrl, 'http://localhost'));
    const { restaurants, poolSyncRevision } = await loadMarketplaceRestaurants(db, {
      lat: params.lat,
      lng: params.lng,
    });
    return { params, pool: restaurants, poolSyncRevision };
  }

  const DISCOVERY_CACHE_MAX_AGE_SEC = Number(process.env.DISCOVERY_HTTP_CACHE_MAX_AGE_SEC || 60);

  const registerDiscoveryRoute = (path: string, collectionId?: DiscoveryCollectionId) => {
    app.get(path, async (req: Request, res: Response) => {
      try {
        const { params, pool, poolSyncRevision } = await discoveryPool(req);
        if (collectionId) {
          return sendMarketplaceJson(
            res,
            success(
              { collection: buildDiscoveryCollection(collectionId, pool, params) },
              { tenantSyncRevision: poolSyncRevision },
            ),
            { cacheMaxAgeSec: DISCOVERY_CACHE_MAX_AGE_SEC },
          );
        }
        return sendMarketplaceJson(
          res,
          success(buildDiscoveryHome(pool, params), { tenantSyncRevision: poolSyncRevision }),
          { cacheMaxAgeSec: DISCOVERY_CACHE_MAX_AGE_SEC },
        );
      } catch (error: unknown) {
        const status = (error as { statusCode?: number }).statusCode ?? 500;
        const code = (error as { code?: string }).code ?? 'INTERNAL';
        const message = error instanceof Error ? error.message : 'Failed to load discovery';
        res.status(status).json({ ok: false, error: { code, message, retryable: status >= 500 } });
      }
    });
  };

  registerDiscoveryRoute(`${prefix}/discovery`);
  registerDiscoveryRoute(`${prefix}/discover`);
  registerDiscoveryRoute(`${prefix}/discovery/nearby`, 'nearby');
  registerDiscoveryRoute(`${prefix}/discovery/featured`, 'featured');
  registerDiscoveryRoute(`${prefix}/discovery/trending`, 'trending');
  registerDiscoveryRoute(`${prefix}/discovery/cloud-kitchens`, 'cloud-kitchens');
  registerDiscoveryRoute(`${prefix}/discovery/top-rated`, 'top-rated');
  registerDiscoveryRoute(`${prefix}/discovery/offers`, 'offers');
  app.get(`${prefix}/discovery/:collectionId`, async (req: Request, res: Response) => {
    try {
      const { params, pool, poolSyncRevision } = await discoveryPool(req);
      const collectionId = String(req.params.collectionId) as DiscoveryCollectionId;
      return sendMarketplaceJson(
        res,
        success(
          { collection: buildDiscoveryCollection(collectionId, pool, params) },
          { tenantSyncRevision: poolSyncRevision },
        ),
        { cacheMaxAgeSec: DISCOVERY_CACHE_MAX_AGE_SEC },
      );
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const code = (error as { code?: string }).code ?? 'INTERNAL';
      const message = error instanceof Error ? error.message : 'Failed to load discovery collection';
      res.status(status).json({ ok: false, error: { code, message, retryable: status >= 500 } });
    }
  });

  app.get(`${prefix}/health`, (_req: Request, res: Response) => {
    sendMarketplaceJson(
      res,
      success({
        status: 'ok',
        version: '1.0.0-sprint19',
        environment: process.env.NODE_ENV === 'production' ? 'production' : 'development',
        source: 'firestore',
      }),
    );
  });

  app.get(`${prefix}/platform/home-hero`, async (_req: Request, res: Response) => {
    try {
      const config = await readPlatformHomeHeroConfig(db);
      // Short TTL so superadmin OrderBhojan home-hero edits reach customers quickly.
      sendMarketplaceJson(res, success(config), { cacheMaxAgeSec: 60 });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load home hero config';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/sync/revision`, async (_req: Request, res: Response) => {
    try {
      const poolSyncRevision = await readPoolSyncRevision(db);
      sendMarketplaceJson(
        res,
        success({
          poolSyncRevision: poolSyncRevision ?? null,
          polledAt: new Date().toISOString(),
        }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to read sync revision';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/sync/revision/:slug`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const loaded = await loadTenantBySlug(db, slug);
      if (!loaded) {
        return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      }
      const poolSyncRevision = await readPoolSyncRevision(db);
      sendMarketplaceJson(
        res,
        success({
          slug,
          tenantSyncRevision: extractTenantSyncRevision(loaded.raw) ?? null,
          poolSyncRevision: poolSyncRevision ?? null,
          polledAt: new Date().toISOString(),
        }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to read tenant sync revision';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/restaurants/:slug/menu`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const loaded = await loadTenantBySlug(db, slug);
      if (!loaded) {
        return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      }

      const [items, managedCategories] = await Promise.all([
        loadMenuItems(db, loaded.tenant.id, loaded.tenant.slug),
        loadManagedCategories(db, loaded.tenant.id, loaded.tenant.slug),
      ]);
      const contextToken = createMarketplaceContextToken();
      const rawMenu = projectFoodMenuV1(loaded.tenant, items.items, contextToken, managedCategories);
      const vegOnly = req.query.vegOnly === 'true';
      const MAX_MENU_INLINE_DATA_URL_CHARS = 16_384;
      const sanitizeMenuImageUrl = (url?: string): string => {
        if (!url) return '';
        if (url.startsWith('data:image') && url.length > MAX_MENU_INLINE_DATA_URL_CHARS) {
          return '';
        }
        return url;
      };
      const filteredItems = (vegOnly
        ? rawMenu.items.filter((food) => food.metadata.dietary === 'veg')
        : rawMenu.items
      ).map((food) => {
        const cleanUrl = sanitizeMenuImageUrl(food.media.hero.url);
        return cleanUrl === food.media.hero.url
          ? food
          : { ...food, media: { ...food.media, hero: { ...food.media.hero, url: cleanUrl } } };
      });
      const menu = { ...rawMenu, items: filteredItems };
      const paymentMethods = enabledPaymentMethods(loaded.raw);
      const tenantSyncRevision = mergeSyncRevisions(
        extractTenantSyncRevision(loaded.raw),
        items.menuSyncRevision,
      );

      if (req.query.schemaVersion === '1.0') {
        return sendMarketplaceJson(
          res,
          success({ ...menu, paymentMethods }, { tenantSyncRevision }),
        );
      }

      const legacyItems = menu.items.map((food) => ({
        foodId: food.foodId,
        slug: food.slug,
        name: food.name,
        description: food.description,
        image: food.media.hero.url,
        price: food.pricing.regularPrice.amount,
        offerPrice: food.pricing.sellingPrice?.amount,
        currency: food.pricing.regularPrice.currency,
        category: menu.categories.find((c) => c.categoryId === food.categoryId)?.name ?? food.categoryId,
        categoryId: food.categoryId,
        rating: food.metadata.rating,
        dietary: food.metadata.dietary === 'veg' ? 'veg' : food.metadata.dietary === 'egg' ? 'egg' : 'nonVeg',
        preparationTime: food.metadata.preparationMinutes,
        availability: food.availability.status === 'available',
        ownerLabels: food.labels.map((l) => ({ kind: l.kind, displayText: l.displayText })),
        ownerOfferDisplayText: food.offer?.displayText,
        contractSource: true,
        variants: food.variants.map((v) => ({
          id: v.variantId,
          kind: v.kind,
          label: v.displayName,
          price: v.absolutePrice?.amount ?? food.pricing.regularPrice.amount + v.priceDelta.amount,
        })),
        addons: food.addonGroups.flatMap((group) =>
          group.options.map((option) => ({
            id: option.optionId,
            kind: option.kind,
            label: option.displayName,
            price: option.pricing.price.amount,
            maxQuantity: option.maxQuantity,
          })),
        ),
        chefNote: food.story?.chefNote,
        ingredients: food.story?.ingredients,
        cookingStyle: food.story?.cookingStyle,
        servingSize: food.story?.servingSize,
        popularPairing: food.story?.popularPairingLabel,
        spiceLevel:
          food.metadata.spiceLevel === 'mild'
            ? 'mild'
            : food.metadata.spiceLevel === 'medium'
              ? 'medium'
              : food.metadata.spiceLevel === 'hot'
                ? 'hot'
                : food.metadata.spiceLevel === 'extra_hot'
                  ? 'extraHot'
                  : undefined,
        nutritionSummary: food.nutrition?.summary,
        allergenSummary: food.allergens?.summary,
      }));

      return sendMarketplaceJson(
        res,
        success(
          {
            slug: menu.slug,
            restaurantName: menu.restaurantName,
            categories: menu.categories.map((c) => ({
              id: c.categoryId,
              slug: c.slug,
              name: c.name,
              itemCount: c.itemCount,
            })),
            items: legacyItems,
            featuredIds: menu.featuredFoodIds,
            todaysSpecialIds: menu.todaysSpecialFoodIds,
            contextToken,
            paymentMethods,
          },
          { tenantSyncRevision },
        ),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load menu';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/restaurants/:slug/payment-methods`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const loaded = await loadTenantBySlug(db, slug);
      if (!loaded) {
        return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      }
      sendMarketplaceJson(
        res,
        success({
          slug: loaded.tenant.slug,
          paymentMethods: enabledPaymentMethods(loaded.raw),
        }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load payment methods';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/restaurants/:slug/store-operations`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const loaded = await loadTenantBySlug(db, slug);
      if (!loaded) {
        return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      }
      const timing = resolveStoreTiming(loaded.tenant, loaded.raw);
      sendMarketplaceJson(
        res,
        success(
          {
            slug: loaded.tenant.slug,
            tenantId: loaded.tenant.id,
            storeOperations: loaded.raw.storeOperations ?? {},
            acceptingOrders: isStoreOpenNow(timing),
            storeStatus: typeof loaded.raw.storeStatus === 'string' ? loaded.raw.storeStatus : 'draft',
          },
          { tenantSyncRevision: extractTenantSyncRevision(loaded.raw) },
        ),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load store operations';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/restaurants/:slug`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const loaded = await loadTenantBySlug(db, slug);
      if (!loaded) {
        return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      }
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      const customerCoords =
        Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined;
      const menuTypes = await loadMenuDietaryTypes(db, loaded.tenant.id, loaded.tenant.slug);
      const promoCoupons = await loadActivePublicCouponsForTenant(db, loaded.tenant.id);
      const payload = projectRestaurantExperience({
        tenant: loaded.tenant,
        raw: loaded.raw,
        contextToken: createMarketplaceContextToken(),
        customerCoords,
        menuTypes,
        promoCoupons,
      });
      sendMarketplaceJson(
        res,
        success(payload, { tenantSyncRevision: extractTenantSyncRevision(loaded.raw) }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load restaurant';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/restaurants/:slug/gallery`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const loaded = await loadTenantBySlug(db, slug);
      if (!loaded) {
        return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      }
      const images =
        loaded.tenant.marketplace?.gallery?.map((item) => ({
          id: item.galleryId,
          url: item.url,
          caption: item.caption,
        })) ?? [];
      sendMarketplaceJson(
        res,
        success({ slug, images }, { tenantSyncRevision: extractTenantSyncRevision(loaded.raw) }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load gallery';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/restaurants/:slug/offers`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const loaded = await loadTenantBySlug(db, slug);
      if (!loaded) {
        return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      }
      const promoCoupons = await loadActivePublicCouponsForTenant(db, loaded.tenant.id);
      const offers = projectPublicRestaurantOffers(loaded.tenant.marketplace?.offers, promoCoupons);
      sendMarketplaceJson(
        res,
        success({ slug, offers, promoCodes: promoCoupons }, { tenantSyncRevision: extractTenantSyncRevision(loaded.raw) }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load offers';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/restaurants/:slug/highlights`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const loaded = await loadTenantBySlug(db, slug);
      if (!loaded) {
        return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      }
      sendMarketplaceJson(
        res,
        success(
          { slug, highlights: loaded.tenant.marketplace?.highlights ?? [] },
          { tenantSyncRevision: extractTenantSyncRevision(loaded.raw) },
        ),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load highlights';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  async function loadProjectedMenu(slug: string) {
    const loaded = await loadTenantBySlug(db, slug);
    if (!loaded) return null;
    const menuItems = await loadMenuItems(db, loaded.tenant.id, loaded.tenant.slug);
    const managedCategories = await loadManagedCategories(db, loaded.tenant.id, loaded.tenant.slug);
    const menu = projectFoodMenuV1(
      loaded.tenant,
      menuItems.items,
      createMarketplaceContextToken(),
      managedCategories,
    );
    return { loaded, menu, menuSyncRevision: menuItems.menuSyncRevision };
  }

  app.get(`${prefix}/restaurants/:slug/categories`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const projected = await loadProjectedMenu(slug);
      if (!projected) return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      sendMarketplaceJson(
        res,
        success(projectFoodCategories(slug, projected.menu), {
          tenantSyncRevision: mergeSyncRevisions(
            extractTenantSyncRevision(projected.loaded.raw),
            projected.menuSyncRevision,
          ),
        }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load categories';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/restaurants/:slug/recommended`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const projected = await loadProjectedMenu(slug);
      if (!projected) return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      sendMarketplaceJson(
        res,
        success(projectFoodRecommended(slug, projected.menu, projected.loaded.tenant), {
          tenantSyncRevision: mergeSyncRevisions(
            extractTenantSyncRevision(projected.loaded.raw),
            projected.menuSyncRevision,
          ),
        }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load recommended items';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/restaurants/:slug/bestsellers`, async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug);
      const projected = await loadProjectedMenu(slug);
      if (!projected) return res.status(404).json(notFound(`Restaurant not found: ${slug}`));
      sendMarketplaceJson(
        res,
        success(projectFoodBestsellers(slug, projected.menu), {
          tenantSyncRevision: mergeSyncRevisions(
            extractTenantSyncRevision(projected.loaded.raw),
            projected.menuSyncRevision,
          ),
        }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load bestsellers';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/search`, async (req: Request, res: Response) => {
    try {
      const url = new URL(req.originalUrl, 'http://localhost');
      const params = parseSearchQueryParams(url);
      const context = await loadSearchContext(db, { lat: params.lat, lng: params.lng });
      if (url.searchParams.get('legacy') === 'true') {
        return sendMarketplaceJson(
          res,
          success(await buildLegacySearchResponse(params.q, context), {
            tenantSyncRevision: context.poolSyncRevision,
          }),
        );
      }
      return sendMarketplaceJson(
        res,
        success(await buildSearchPlatformResponse(params, context), {
          tenantSyncRevision: context.poolSyncRevision,
        }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to search marketplace';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/search/menu-items`, async (req: Request, res: Response) => {
    try {
      const url = new URL(req.originalUrl, 'http://localhost');
      const params = parseSearchQueryParams(url);
      const context = await loadSearchContext(db, { lat: params.lat, lng: params.lng });
      return sendMarketplaceJson(
        res,
        success(await buildMenuItemSearchResponse(params, context), {
          tenantSyncRevision: context.poolSyncRevision,
        }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to search menu items';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/search/suggestions`, async (req: Request, res: Response) => {
    try {
      const url = new URL(req.originalUrl, 'http://localhost');
      const lat = Number(url.searchParams.get('lat') ?? '17.4401');
      const lng = Number(url.searchParams.get('lng') ?? '78.3489');
      const q = url.searchParams.get('q') ?? '';
      const context = await loadSearchContext(db, { lat, lng });
      sendMarketplaceJson(
        res,
        success(await buildSearchSuggestions(q, context), { tenantSyncRevision: context.poolSyncRevision }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load search suggestions';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/search/trending`, async (req: Request, res: Response) => {
    try {
      const url = new URL(req.originalUrl, 'http://localhost');
      const lat = Number(url.searchParams.get('lat') ?? '17.4401');
      const lng = Number(url.searchParams.get('lng') ?? '78.3489');
      const context = await loadSearchContext(db, { lat, lng });
      sendMarketplaceJson(
        res,
        success(buildSearchTrending(context), { tenantSyncRevision: context.poolSyncRevision }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load search trending';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/search/recent`, async (_req: Request, res: Response) => {
    sendMarketplaceJson(res, success(buildSearchRecent()));
  });

  app.get(`${prefix}/search/collections`, async (req: Request, res: Response) => {
    try {
      const url = new URL(req.originalUrl, 'http://localhost');
      const lat = Number(url.searchParams.get('lat') ?? '17.4401');
      const lng = Number(url.searchParams.get('lng') ?? '78.3489');
      const context = await loadSearchContext(db, { lat, lng });
      sendMarketplaceJson(
        res,
        success(buildSearchCollections(context), { tenantSyncRevision: context.poolSyncRevision }),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load search collections';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.post(`${prefix}/quote`, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as MarketplaceQuoteRequest;
      const { quote } = await buildMarketplaceQuote(db, body);
      sendMarketplaceJson(res, success(quote, { correlationId: createCheckoutCorrelationId() }));
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const message = error instanceof Error ? error.message : 'Failed to build quote';
      res.status(status).json({ ok: false, error: { code: 'QUOTE_FAILED', message, retryable: status >= 500 } });
    }
  });

  app.post(`${prefix}/checkout/prepare`, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as MarketplaceQuoteRequest;
      const prepared = await buildMarketplaceCheckoutPrepare(db, body);

      sendMarketplaceJson(
        res,
        success(
          {
            paymentMethods: prepared.paymentMethods,
            quote: prepared.quote,
            scheduling: prepared.scheduling,
          },
          { correlationId: createCheckoutCorrelationId() },
        ),
      );
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      const message = error instanceof Error ? error.message : 'Failed to prepare checkout';
      res.status(status).json({ ok: false, error: { code: 'PREPARE_FAILED', message, retryable: status >= 500 } });
    }
  });

  app.post(
    `${prefix}/checkout/place`,
    verifyFirebaseToken ? optionalFirebaseAuth(verifyFirebaseToken) : (_req, _res, next) => next(),
    async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as MarketplacePlaceRequest;
        const { userId: _clientUserId, ...checkoutBody } = body;
        const placeRequest: MarketplacePlaceRequest = {
          ...checkoutBody,
          userId: resolveAuthenticatedUserId(req),
        };
        const result = await placeMarketplaceOrder(db, FieldValue, placeRequest);
        await persistCustomerNotificationEmail(db, placeRequest.userId, placeRequest.notificationEmail ?? placeRequest.userEmail);
        if (result.kind === 'cod') {
          const orderDoc = await db.collection('orders').doc(result.orderId).get();
          if (orderDoc.exists) {
            void deps?.notifyCustomer?.(
              { id: orderDoc.id, ...orderDoc.data() },
              String(orderDoc.data()?.status || 'PLACED'),
            );
          }
        } else if (result.kind === 'upi') {
          const orderDoc = await db.collection('orders').doc(result.orderId).get();
          if (orderDoc.exists) {
            void notifyOwnerUpiOrderPending(
              db,
              { id: orderDoc.id, ...orderDoc.data() },
              deps?.sendWhatsAppNotification,
            );
          }
        }
      const value =
        result.kind === 'razorpay'
          ? {
              draftId: result.draftId,
              orderNumber: result.orderNumber,
              paymentMethod: 'razorpay',
              quote: result.quote,
              amountInPaise: result.amountInPaise,
            }
          : result.kind === 'upi'
            ? {
                orderId: result.orderId,
                orderNumber: result.orderNumber,
                paymentMethod: 'upi',
                upiUrl: result.upiUrl,
                paymentStatus: result.paymentStatus,
                amount: result.quote.grandTotal,
                expiresAt: result.expiresAt,
              }
            : {
                orderId: result.orderId,
                orderNumber: result.orderNumber,
                paymentMethod: 'cod',
              };
      if (result.guestTrackingToken) {
        (value as Record<string, unknown>).guestTrackingToken = result.guestTrackingToken;
      }
      sendMarketplaceJson(res, success(value, { correlationId: createCheckoutCorrelationId() }));
      } catch (error: unknown) {
        const status = (error as { statusCode?: number }).statusCode ?? 500;
        const message = error instanceof Error ? error.message : 'Failed to place order';
        if ([400, 409].includes(status) && req.body?.clientAttemptId && resolveAuthenticatedUserId(req)) {
          // CAS cannot overwrite a committed result, including a concurrent winner.
          await rejectCheckoutAttempt(db, resolveAuthenticatedUserId(req)!, req.body.clientAttemptId).catch(() => {});
        }
        res.status(status).json({ ok: false, error: { code: 'PLACE_FAILED', message, retryable: status >= 500 } });
      }
    },
  );

  if (verifyFirebaseToken) {
    app.get(`${prefix}/checkout/capabilities`, verifyFirebaseToken, (_req, res) => {
      sendMarketplaceJson(res, success({ contract: 'customer-checkout-v1' }));
    });
    app.get(`${prefix}/checkout/attempts/:attemptId`, verifyFirebaseToken, async (req: any, res: Response) => {
      try {
        const record = await checkoutAttemptRef(db, req.user.uid, String(req.params.attemptId)).get();
        if (!record.exists) return res.status(404).json({ ok: false, error: { code: 'ATTEMPT_UNKNOWN', message: 'Attempt outcome is unknown. Do not place another order yet.', retryable: false } });
        if (record.data()?.rejected) return sendMarketplaceJson(res, success({ state: 'failed' }));
        const result = record.data()!.result;
        const orderId = result.orderId || result.draftId;
        const order = await db.collection('orders').doc(orderId).get();
        const draft = !order.exists ? await db.collection('order_drafts').doc(orderId).get() : order;
        const raw = draft.data();
        if (!raw || raw.userId !== req.user.uid) return res.status(409).json({ ok: false, error: { code: 'ATTEMPT_UNKNOWN', message: 'Order status is unavailable', retryable: false } });
        const payment = String(raw.paymentStatus || '').toLowerCase();
        const status = String(raw.status || '').toLowerCase();
        const paid = ['paid', 'verified', 'success', 'captured'].includes(payment);
        const terminal = ['cancelled', 'canceled', 'failed', 'expired'].includes(status);
        // Payment failure alone does not close an order or prove a late payment impossible.
        const state = paid ? 'confirmed' : terminal ? (status === 'expired' ? 'expired' : 'failed') : result.kind === 'cod' ? 'confirmed' : 'pending';
        sendMarketplaceJson(res, success({ state, orderId, orderNumber: result.orderNumber, paymentMethod: result.kind, paymentStatus: payment, expiresAt: result.expiresAt }));
      } catch (error: any) {
        res.status(error.statusCode || 500).json({ ok: false, error: { code: 'RECOVERY_FAILED', message: error.message, retryable: false } });
      }
    });
    app.get(`${prefix}/orders`, verifyFirebaseToken, async (req: any, res: Response) => {
      try {
        const orders = await listMarketplaceOrdersForUser(db, req.user.uid);
        sendMarketplaceJson(res, success({ orders }));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to load orders';
        res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
      }
    });

    app.get(`${prefix}/orders/:orderId`, verifyFirebaseToken, async (req: any, res: Response) => {
      try {
        const orderId = String(req.params.orderId);
        const userId = req.user.uid;

        if (isProjectionReadsEnabled()) {
          // Use shadow read: compare projection vs authoritative, record metrics
          const { data } = await shadowReadOrder(db, orderId, req.user.uid);
          if (!data) {
            return res.status(404).json(notFound('Order not found'));
          }
          // Verify ownership
          if (String(data.userId ?? '') !== req.user.uid) {
            return res.status(404).json(notFound('Order not found'));
          }
          const tenantId = String(data.tenantId ?? '');
          const tenantDoc = tenantId ? await db.collection('tenants').doc(tenantId).get() : null;
          const displayName = tenantDoc?.exists ? String(tenantDoc.data()?.name ?? tenantId) : tenantId;
          sendMarketplaceJson(res, success(projectOrderSummary(orderId, data, displayName)));
        } else {
          const order = await getMarketplaceOrderForUser(db, String(req.params.orderId), req.user.uid, FieldValue);
          if (!order) {
            return res.status(404).json(notFound('Order not found'));
          }
          sendMarketplaceJson(res, success(order.summary));
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to load order';
        res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
      }
    });

    app.get(`${prefix}/orders/:orderId/tracking`, verifyFirebaseToken, async (req: any, res: Response) => {
      try {
        const order = await getMarketplaceOrderForUser(db, String(req.params.orderId), req.user.uid, FieldValue);
        if (!order) {
          return res.status(404).json(notFound('Order not found'));
        }
        sendMarketplaceJson(res, success(order.tracking));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to load tracking';
        res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
      }
    });

    app.post(`${prefix}/orders/:orderId/feedback`, verifyFirebaseToken, async (req: any, res: Response) => {
      try {
        const orderId = String(req.params.orderId ?? '').trim();
        const rating = Number(req.body?.rating);
        const feedback = typeof req.body?.feedback === 'string' ? req.body.feedback.trim() : '';
        if (!orderId || !Number.isFinite(rating) || rating < 1 || rating > 5) {
          return res.status(400).json({
            ok: false,
            error: { code: 'INVALID', message: 'rating between 1 and 5 is required', retryable: false },
          });
        }

        const orderRef = db.collection('orders').doc(orderId);
        const orderSnap = await orderRef.get();
        if (!orderSnap.exists) {
          return res.status(404).json(notFound('Order not found'));
        }
        const orderData = orderSnap.data() as Record<string, unknown>;
        if (String(orderData.userId ?? '') !== req.user.uid) {
          return res.status(403).json({
            ok: false,
            error: { code: 'FORBIDDEN', message: 'Not your order', retryable: false },
          });
        }
        const canonicalStatus = resolveCurrentCanonicalStatus(orderData);
        if (canonicalStatus !== 'COMPLETED' && normalizeOrderStatus(orderData.status) !== 'COMPLETED') {
          return res.status(400).json({
            ok: false,
            error: { code: 'INVALID', message: 'Feedback is only allowed after delivery', retryable: false },
          });
        }
        if (orderData.reviewed === true || orderData.feedbackStatus === 'SUBMITTED') {
          return res.status(409).json({
            ok: false,
            error: { code: 'ALREADY_SUBMITTED', message: 'Feedback already submitted for this order', retryable: false },
          });
        }

        const tenantId = String(orderData.tenantId ?? '').trim();
        let tenantRatingUpdate: Record<string, unknown> | undefined;
        if (tenantId) {
          const tenantSnap = await db.collection('tenants').doc(tenantId).get();
          if (tenantSnap.exists) {
            const tenantData = tenantSnap.data() as Record<string, unknown>;
            const marketplace =
              tenantData.marketplace && typeof tenantData.marketplace === 'object'
                ? (tenantData.marketplace as Record<string, unknown>)
                : {};
            const prevCount = Number(marketplace.ratingCount ?? 0);
            const prevRating = Number(marketplace.rating ?? 0);
            const newCount = prevCount + 1;
            const newRating =
              prevCount === 0 ? rating : (prevRating * prevCount + rating) / newCount;
            tenantRatingUpdate = {
              marketplace: {
                ...marketplace,
                rating: Math.round(newRating * 10) / 10,
                ratingCount: newCount,
              },
              updatedAt: FieldValue.serverTimestamp(),
            };
          }
        }

        const batch = db.batch();
        batch.update(orderRef, {
          rating,
          feedback: feedback || null,
          reviewed: true,
          feedbackStatus: 'SUBMITTED',
          feedbackSubmittedAt: FieldValue.serverTimestamp(),
        });
        batch.set(db.collection('reviews').doc(), {
          orderId,
          userId: req.user.uid,
          rating,
          feedback: feedback || null,
          items: Array.isArray(orderData.items) ? orderData.items : [],
          tenantId: orderData.tenantId ?? null,
          createdAt: FieldValue.serverTimestamp(),
        });
        if (tenantId && tenantRatingUpdate) {
          batch.set(db.collection('tenants').doc(tenantId), tenantRatingUpdate, { merge: true });
        }
        await batch.commit();

        const updated = await getMarketplaceOrderForUser(db, orderId, req.user.uid, FieldValue);
        sendMarketplaceJson(res, success(updated?.tracking ?? null));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to submit feedback';
        res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
      }
    });
  }

  app.post(`${prefix}/orders/:orderId/guest-token`, guestTrackingLimiter, async (req: Request, res: Response) => {
    try {
      const orderId = String(req.params.orderId ?? '').trim();
      const phoneDigits = String(req.body?.phone ?? '').replace(/\D/g, '');
      const orderNumberInput = String(req.body?.orderNumber ?? '').trim().replace(/^#/, '');
      const attemptIdInput = String(req.body?.clientAttemptId ?? '').trim();
      if (!orderId || phoneDigits.length < 10 || (!orderNumberInput && !attemptIdInput)) {
        return res.status(400).json({
          ok: false,
          error: { code: 'INVALID', message: 'orderId, 10-digit phone, and either orderNumber or clientAttemptId are required.', retryable: false },
        });
      }
      const snap = await db.collection('orders').doc(orderId).get();
      if (!snap.exists) return res.status(404).json(notFound('Order not found'));
      const data = (snap.data() ?? {}) as Record<string, unknown>;
      if (data.userId) {
        return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'Sign in required for authenticated orders.', retryable: false } });
      }
      const storedPhone = String(data.phone ?? data.customerPhone ?? '').replace(/\D/g, '');
      const storedOrderNumber = String(data.orderNumber ?? '').trim().replace(/^#/, '');
      const storedAttemptId = String(data.customerAttemptId ?? '').trim();
      const phoneMatches = storedPhone.length >= 10 && storedPhone.slice(-10) === phoneDigits.slice(-10);
      const proofMatches = (Boolean(orderNumberInput) && Boolean(storedOrderNumber) && storedOrderNumber === orderNumberInput) || (Boolean(attemptIdInput) && Boolean(storedAttemptId) && storedAttemptId === attemptIdInput);
      if (!phoneMatches || !proofMatches) return res.status(404).json(notFound('Order not found'));
      const minted = signGuestOrderToken(orderId);
      await db.collection('orders').doc(orderId).update({ guestTrackingToken: minted.token, guestTrackingTokenExpiresAt: minted.expiresAt.toISOString() });
      return sendMarketplaceJson(res, success({ guestTrackingToken: minted.token, expiresAt: minted.expiresAt.toISOString() }));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to recover guest token';
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  app.get(`${prefix}/orders/:orderId/guest-tracking`, guestTrackingLimiter, async (req: Request, res: Response) => {
    try {
      const guestToken = parseGuestAuthorizationHeader(req.headers.authorization);
      if (!guestToken) {
        return res.status(401).json({
          ok: false,
          error: { code: 'GUEST_TOKEN_REQUIRED', message: 'A valid guest token is required for tracking.', retryable: false },
        });
      }
      const orderId = String(req.params.orderId ?? '').trim();
      try {
        verifyGuestOrderToken(guestToken, orderId);
      } catch (err) {
        const code = err instanceof Error && 'code' in err ? String((err as Record<string, unknown>).code) : 'INVALID_TOKEN';
        return res.status(401).json({
          ok: false,
          error: { code, message: 'Invalid or expired guest token.', retryable: false },
        });
      }
      const phone = String(req.query.phone ?? '').trim();
      if (!phone) {
        return res.status(400).json({
          ok: false,
          error: { code: 'INVALID', message: 'phone query parameter is required', retryable: false },
        });
      }
      const tracking = await getMarketplaceTrackingForGuest(db, orderId, phone, FieldValue);
      if (!tracking) {
        return res.status(404).json(notFound('Order not found'));
      }
      sendMarketplaceJson(res, success(tracking));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load tracking';
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message, retryable: true } });
    }
  });

  registerMarketplaceCustomerRoutes(app, db, FieldValue, verifyFirebaseToken);
  registerMarketplaceLocationRoutes(app, db);
}
