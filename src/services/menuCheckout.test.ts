import assert from "node:assert/strict";
import test from "node:test";
import { resolveSelections, type CatalogCheckoutItem } from "./menuCheckout.js";

const restaurantId = "11111111-1111-4111-8111-111111111111";

function item(overrides: Partial<CatalogCheckoutItem> = {}): CatalogCheckoutItem {
  return {
    documentId: "menu_burger",
    name: "Drip Burger",
    description: "House burger",
    price: 750,
    restaurantId,
    isAvailable: true,
    stockQuantity: null,
    parLevel: null,
    category: "Burgers",
    ...overrides,
  };
}

test("checkout prices products and add-ons from the PostgreSQL catalog", () => {
  const menu = new Map([
    ["menu_burger", item()],
    ["menu_fries", item({
      documentId: "menu_fries",
      name: "Fries",
      price: 250,
    })],
  ]);
  const result = resolveSelections([{
    dishId: "menu_burger",
    quantity: 2,
    addons: [{ dishId: "menu_fries", quantity: 1 }],
  }], restaurantId, menu);

  assert.equal(result.success, true);
  if (!result.success) return;
  assert.equal(result.items[0]?.price, 750);
  assert.equal(result.items[0]?.qty, 2);
  assert.equal(result.items[0]?.addons[0]?.price, 250);
});

test("checkout rejects missing, unavailable, and cross-restaurant products", () => {
  const unavailable = item({ isAvailable: false });
  const otherRestaurant = item({
    documentId: "other_restaurant_item",
    restaurantId: "22222222-2222-4222-8222-222222222222",
  });
  const menu = new Map([
    [unavailable.documentId, unavailable],
    [otherRestaurant.documentId, otherRestaurant],
  ]);

  assert.match(
    (resolveSelections([{ dishId: "missing", quantity: 1 }], restaurantId, menu) as { error: string }).error,
    /not found/,
  );
  assert.match(
    (resolveSelections([{ dishId: unavailable.documentId, quantity: 1 }], restaurantId, menu) as { error: string }).error,
    /unavailable/,
  );
  assert.match(
    (resolveSelections([{ dishId: otherRestaurant.documentId, quantity: 1 }], restaurantId, menu) as { error: string }).error,
    /does not belong/,
  );
});
