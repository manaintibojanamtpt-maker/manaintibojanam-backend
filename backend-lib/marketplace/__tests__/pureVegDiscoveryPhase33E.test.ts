import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyDishDietaryFromRaw,
  extractMenuDietaryTypesFromDocs,
} from '../menuDietaryLoader.js';
import { resolveKitchenDietaryFromMenuTypes } from '../tenantProjectionHelpers.js';
import {
  applyDiscoveryFilters,
  buildDiscoveryCollection,
  projectRestaurantPublic,
} from '../projectDiscovery.js';
import { parseFirestoreTenant } from '../projectFoodMenuV1.js';
import {
  buildMenuItemSearchResponse,
  buildSearchPlatformResponse,
} from '../projectSearch.js';

describe('Phase 3.3E Track A — Strict Pure Veg Discovery & Search Integrity', () => {
  const coords = { lat: 18.5596, lng: 73.7799 };

  it('classifies Inti Bojanam Ghar Ka Khana Pune as pure_veg from active published veg items regardless of stale flags', () => {
    const rawTenant = {
      name: 'Inti bhojanam Ghar kha Khana pune',
      slug: 'inti-bhojanam-ghar-kha-khana-pune',
      isPureVeg: false, // stale/contradictory restaurant-level flag
      dietaryClassification: 'unknown',
      storeStatus: 'published',
    };
    const menuDocs = [
      { name: 'Idli (3)', isVeg: true, published: true, active: true },
      { name: 'Masala Dosa', dietary: 'veg', published: true, active: true },
      // Unpublished/inactive draft non-veg item must NOT poison pure_veg
      { name: 'Draft Chicken Curry', type: 'non-veg', published: false, active: false },
      { name: 'Deleted Mutton', type: 'non-veg', deleted: true },
    ];
    const menuTypes = extractMenuDietaryTypesFromDocs(menuDocs);
    const tenant = parseFirestoreTenant('obr_inti-bhojanam-ghar-kha-khana-pune', rawTenant);
    const projected = projectRestaurantPublic(tenant, rawTenant, coords, menuTypes);

    assert.equal(projected.dietaryClassification, 'pure_veg');
    assert.ok(projected.badges.includes('pure_veg'));

    const filtered = applyDiscoveryFilters([projected], { vegOnly: true });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].restaurantSlug, 'inti-bhojanam-ghar-kha-khana-pune');
  });

  it('classifies Mana Inti Bojanam as mixed and excludes it from vegOnly discovery, featured, and search even with stale pure_veg flags', async () => {
    const rawManaInti = {
      name: 'Mana Inti Bojanam',
      slug: 'mana-inti',
      isPureVeg: true, // stale/incorrect legacy flag
      dietaryClassification: 'pure_veg', // stale/incorrect legacy field
      storeStatus: 'published',
      cuisineTags: ['Pure Veg', 'Andhra Homestyle'],
    };
    const manaMenuDocs = [
      { name: 'Veg Meals', type: 'veg', published: true, active: true },
      { name: 'Chicken Biryani', type: 'non-veg', published: true, active: true },
    ];
    const manaTypes = extractMenuDietaryTypesFromDocs(manaMenuDocs);
    const manaTenant = parseFirestoreTenant('obr_mana-inti', rawManaInti);
    const manaProjected = projectRestaurantPublic(manaTenant, rawManaInti, coords, manaTypes);

    assert.equal(manaProjected.dietaryClassification, 'mixed');
    assert.equal(manaProjected.badges.includes('pure_veg'), false);

    // Pure veg discovery excludes Mana Inti
    assert.equal(applyDiscoveryFilters([manaProjected], { vegOnly: true }).length, 0);

    // Featured collection with vegOnly excludes Mana Inti
    const featured = buildDiscoveryCollection('featured', [manaProjected], {
      lat: coords.lat,
      lng: coords.lng,
      filters: { vegOnly: true },
    });
    assert.equal(featured.restaurants.length, 0);

    // Search platform response with vegOnly excludes Mana Inti and its items
    const searchPlatform = await buildSearchPlatformResponse(
      { q: 'mana inti', lat: coords.lat, lng: coords.lng, filters: { vegOnly: true } },
      {
        restaurants: [manaProjected],
        menuItems: [
          {
            id: 'm1',
            tenantId: 'obr_mana-inti',
            restaurantSlug: 'mana-inti',
            restaurantName: 'Mana Inti Bojanam',
            name: 'Chicken Biryani',
            category: 'Biryani',
            price: 250,
            isVeg: false,
          },
          {
            id: 'm2',
            tenantId: 'obr_mana-inti',
            restaurantSlug: 'mana-inti',
            restaurantName: 'Mana Inti Bojanam',
            name: 'Veg Biryani',
            category: 'Biryani',
            price: 180,
            isVeg: true,
          },
        ],
      },
    );
    assert.equal(searchPlatform.sections.find((s) => s.id === 'restaurants'), undefined);
    assert.equal(searchPlatform.sections.find((s) => s.id === 'foods'), undefined);

    // Menu item search with vegOnly excludes Chicken Biryani and non-pure-veg kitchens
    const menuSearch = await buildMenuItemSearchResponse(
      { q: 'biryani', lat: coords.lat, lng: coords.lng, filters: { vegOnly: true } },
      {
        restaurants: [manaProjected],
        menuItems: [
          {
            id: 'm1',
            tenantId: 'obr_mana-inti',
            restaurantSlug: 'mana-inti',
            restaurantName: 'Mana Inti Bojanam',
            name: 'Chicken Biryani',
            category: 'Biryani',
            price: 250,
            isVeg: false,
          },
          {
            id: 'm2',
            tenantId: 'obr_mana-inti',
            restaurantSlug: 'mana-inti',
            restaurantName: 'Mana Inti Bojanam',
            name: 'Veg Biryani',
            category: 'Biryani',
            price: 180,
            isVeg: true,
          },
        ],
      },
    );
    assert.equal(menuSearch.items.length, 0);
  });

  it('fails closed when dish classifications are missing or unrecognized, and handles pure non-veg kitchens', () => {
    assert.equal(classifyDishDietaryFromRaw({ name: 'Mystery Curry' }), 'unknown');
    assert.equal(resolveKitchenDietaryFromMenuTypes(['veg', 'unknown']), 'unknown');
    assert.equal(resolveKitchenDietaryFromMenuTypes(['non-veg', 'non-veg']), 'non_veg');

    const rawUnknown = { name: 'Unclassified Kitchen', slug: 'unknown-k', storeStatus: 'published' };
    const tenantUnknown = parseFirestoreTenant('t_unk', rawUnknown);
    const projUnknown = projectRestaurantPublic(tenantUnknown, rawUnknown, coords, ['veg', 'unknown']);
    assert.equal(projUnknown.dietaryClassification, 'unknown');
    assert.equal(applyDiscoveryFilters([projUnknown], { vegOnly: true }).length, 0);

    const rawNonVeg = { name: 'Grill House', slug: 'grill', storeStatus: 'published' };
    const tenantNonVeg = parseFirestoreTenant('t_nv', rawNonVeg);
    const projNonVeg = projectRestaurantPublic(tenantNonVeg, rawNonVeg, coords, ['non-veg']);
    assert.equal(projNonVeg.dietaryClassification, 'non_veg');
    assert.equal(applyDiscoveryFilters([projNonVeg], { vegOnly: true }).length, 0);
  });
});
