import { resolveMenuItems } from "./menuCatalog.js";

export interface DishSelection {
  dishId: string;
  quantity: number;
  spiceLevel?: string;
  specialInstructions?: string;
  addons?: { dishId: string; quantity: number }[];
}

export interface ResolvedAddon {
  dishId: string;
  name: string;
  price: number;
  quantity: number;
}

export interface ResolvedOrderItem {
  dishId: string;
  cms_item_id: string;
  name: string;
  price: number;
  qty: number;
  spiceLevel: string | null;
  specialInstructions: string | null;
  addons: ResolvedAddon[];
}

export interface CatalogCheckoutItem {
  documentId: string;
  name: string;
  description: string;
  price: number | null;
  restaurantId: string;
  isAvailable: boolean;
  stockQuantity: number | null;
  parLevel: number | null;
  category: string | null;
}

type ResolveResult =
  | { success: true; items: ResolvedOrderItem[] }
  | { success: false; error: string };

export function resolveSelections(
  selections: DishSelection[],
  restaurantId: string,
  menuItems: Map<string, CatalogCheckoutItem>,
): ResolveResult {
  const resolved: ResolvedOrderItem[] = [];
  for (const selection of selections) {
    const menuItem = menuItems.get(selection.dishId);
    if (!menuItem) return { success: false, error: "A selected menu item was not found" };
    if (menuItem.restaurantId !== restaurantId) {
      return { success: false, error: "A selected menu item does not belong to this restaurant" };
    }
    if (!menuItem.isAvailable) {
      return { success: false, error: `${menuItem.name} is currently unavailable` };
    }
    if (menuItem.price === null) {
      return { success: false, error: `The price for ${menuItem.name} has not been set by the branch` };
    }

    const addons: ResolvedAddon[] = [];
    for (const addonSelection of selection.addons ?? []) {
      const addon = menuItems.get(addonSelection.dishId);
      if (!addon || addon.restaurantId !== restaurantId || !addon.isAvailable) {
        return { success: false, error: "A selected add-on is unavailable" };
      }
      if (addon.price === null) {
        return { success: false, error: `The price for ${addon.name} has not been set by the branch` };
      }
      addons.push({
        dishId: addon.documentId,
        name: addon.name,
        price: addon.price,
        quantity: addonSelection.quantity,
      });
    }
    resolved.push({
      dishId: menuItem.documentId,
      cms_item_id: menuItem.documentId,
      name: menuItem.name,
      price: menuItem.price,
      qty: selection.quantity,
      spiceLevel: selection.spiceLevel ?? null,
      specialInstructions: selection.specialInstructions ?? null,
      addons,
    });
  }
  return { success: true, items: resolved };
}

export async function resolveCheckoutItems(
  selections: DishSelection[],
  restaurantId: string,
): Promise<ResolveResult> {
  const ids = selections.flatMap((item) => [
    item.dishId,
    ...(item.addons ?? []).map((addon) => addon.dishId),
  ]);
  const menuItems = await resolveMenuItems(ids, restaurantId);
  return resolveSelections(selections, restaurantId, menuItems);
}

export async function resolveOrderItems(
  items: { cms_item_id: string; qty: number }[],
  restaurantId: string,
): Promise<ResolveResult> {
  return resolveCheckoutItems(
    items.map((item) => ({ dishId: item.cms_item_id, quantity: item.qty })),
    restaurantId,
  );
}
