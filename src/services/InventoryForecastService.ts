import { getRecipes, resolveMenuItemRecipe } from './RecipeService';
import { Forecast, InventoryForecastRequirement, MenuItem, Recipe } from '../types';

export interface InventoryForecastSummary {
  requirements: InventoryForecastRequirement[];
  unmappedDishes: Array<{ dishId: string; dishName: string }>;
  mappedDishCount: number;
  totalActiveDishCount: number;
  coveragePercent: number;
}

/**
 * Pure computation of raw material requirements strictly from verified owner recipes.
 * Unmapped dishes are excluded from ingredient totals and reported explicitly (Phase 0 P1-1).
 */
export const computeInventoryForecastFromRecipes = (
  activeItems: MenuItem[],
  configuredRecipes: Recipe[],
  forecast: Pick<Forecast, 'expectedOrders'>
): InventoryForecastSummary => {
  if (!forecast || forecast.expectedOrders <= 0 || activeItems.length === 0) {
    return {
      requirements: [],
      unmappedDishes: [],
      mappedDishCount: 0,
      totalActiveDishCount: activeItems.length,
      coveragePercent: 0,
    };
  }

  const ingredientMap = new Map<string, InventoryForecastRequirement>();
  const unmappedDishes: Array<{ dishId: string; dishName: string }> = [];
  let mappedDishCount = 0;

  let totalWeight = 0;
  activeItems.forEach((item) => {
    totalWeight += item.isPopular || item.isBestSeller ? 3 : 1;
  });

  activeItems.forEach((item) => {
    const resolution = resolveMenuItemRecipe(item, configuredRecipes);
    if (resolution.status === 'unmapped_recipe') {
      unmappedDishes.push({ dishId: resolution.dishId, dishName: resolution.dishName });
      return;
    }

    mappedDishCount += 1;
    const weight = item.isPopular || item.isBestSeller ? 3 : 1;
    const expectedItemSales = Math.round(forecast.expectedOrders * (weight / totalWeight));
    if (expectedItemSales <= 0) return;

    resolution.recipe.ingredients.forEach((ing) => {
      const key = `${ing.ingredient.toLowerCase()}::${ing.unit.toLowerCase()}`;
      const requiredQty = ing.quantity * expectedItemSales;

      if (ingredientMap.has(key)) {
        const existing = ingredientMap.get(key)!;
        existing.quantityRequired += requiredQty;
      } else {
        ingredientMap.set(key, {
          ingredient: ing.ingredient,
          quantityRequired: requiredQty,
          unit: ing.unit,
          riskLevel: 'Low',
          reasoning: `Mapped recipe requirement for ~${expectedItemSales} units of ${item.name}.`,
        });
      }
    });
  });

  const requirements = Array.from(ingredientMap.values()).map((item) => {
    if (item.quantityRequired > 5000 && item.unit === 'grams') {
      item.riskLevel = 'Critical';
    } else if (item.quantityRequired > 2000 && item.unit === 'grams') {
      item.riskLevel = 'High';
    } else if (item.quantityRequired > 5 && item.unit === 'kg') {
      item.riskLevel = 'High';
    }
    return item;
  });

  const coveragePercent = Math.round((mappedDishCount / activeItems.length) * 100);
  return {
    requirements,
    unmappedDishes,
    mappedDishCount,
    totalActiveDishCount: activeItems.length,
    coveragePercent,
  };
};

export const generateInventoryForecastWithDetails = async (
  tenantId: string,
  forecast: Forecast
): Promise<InventoryForecastSummary> => {
  if (!tenantId || !forecast || forecast.expectedOrders === 0) {
    return {
      requirements: [],
      unmappedDishes: [],
      mappedDishCount: 0,
      totalActiveDishCount: 0,
      coveragePercent: 0,
    };
  }

  try {
    const { fetchOwnerMenuItems } = await import('../lib/ownerMenuApi');
    const { items } = await fetchOwnerMenuItems(tenantId);
    const activeItems = (items ?? []).filter((item) => item.isActive !== false) as MenuItem[];
    if (activeItems.length === 0) {
      return {
        requirements: [],
        unmappedDishes: [],
        mappedDishCount: 0,
        totalActiveDishCount: 0,
        coveragePercent: 0,
      };
    }

    const configuredRecipes = await getRecipes(tenantId);
    return computeInventoryForecastFromRecipes(activeItems, configuredRecipes, forecast);
  } catch (error) {
    console.error('Error generating inventory forecast:', error);
    return {
      requirements: [],
      unmappedDishes: [],
      mappedDishCount: 0,
      totalActiveDishCount: 0,
      coveragePercent: 0,
    };
  }
};

export const generateInventoryForecast = async (
  tenantId: string,
  forecast: Forecast
): Promise<InventoryForecastRequirement[]> => {
  const summary = await generateInventoryForecastWithDetails(tenantId, forecast);
  return summary.requirements;
};
