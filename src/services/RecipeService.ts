import { Recipe, RecipeIngredient, MenuItem } from '../types';

export type DishRecipeResolution =
  | { status: 'mapped'; recipe: Recipe; costStatus: 'complete' | 'missing_ingredient_cost' }
  | { status: 'unmapped_recipe'; dishId: string; dishName: string };

export const getRecipes = async (tenantId: string): Promise<Recipe[]> => {
  if (!tenantId) return [];
  try {
    const { fetchOwnerRecipes } = await import('../lib/ownerRecipesApi');
    const response = await fetchOwnerRecipes(tenantId);
    return response.recipes ?? [];
  } catch (err) {
    console.error('Error fetching recipes:', err);
    return [];
  }
};

export const saveRecipe = async (
  tenantId: string,
  menuItemId: string,
  ingredients: RecipeIngredient[]
): Promise<boolean> => {
  if (!tenantId || !menuItemId) return false;
  try {
    const { saveOwnerRecipe } = await import('../lib/ownerRecipesApi');
    await saveOwnerRecipe(tenantId, menuItemId, ingredients);
    return true;
  } catch (err) {
    console.error('Error saving recipe:', err);
    return false;
  }
};

export const getRecipeForMenuItem = async (
  tenantId: string,
  menuItemId: string
): Promise<Recipe | null> => {
  if (!tenantId || !menuItemId) return null;
  try {
    const recipes = await getRecipes(tenantId);
    return recipes.find((recipe) => recipe.menuItemId === menuItemId) ?? null;
  } catch (err) {
    console.error('Error fetching recipe:', err);
    return null;
  }
};

/**
 * Resolves a menu item strictly against verified owner-configured recipes.
 * Never fabricates fallback ingredients (Phase 0 P1-1).
 */
export const resolveMenuItemRecipe = (
  menuItem: Pick<MenuItem, 'id' | 'name'>,
  configuredRecipes: Recipe[]
): DishRecipeResolution => {
  const recipe = configuredRecipes.find(
    (r) => r.menuItemId === menuItem.id && Array.isArray(r.ingredients) && r.ingredients.length > 0
  );
  if (!recipe) {
    return {
      status: 'unmapped_recipe',
      dishId: menuItem.id,
      dishName: menuItem.name,
    };
  }

  const hasMissingCost = recipe.ingredients.some(
    (ing: any) => typeof ing?.unitCost !== 'number' || ing.unitCost < 0
  );
  return {
    status: 'mapped',
    recipe,
    costStatus: hasMissingCost ? 'missing_ingredient_cost' : 'complete',
  };
};
