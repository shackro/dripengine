import assert from "node:assert/strict";
import test from "node:test";
import { calculateOrderTotal, normalizeOrder } from "./orderPlacement.js";

test("order total includes add-on quantity for every parent item", () => {
  const total = calculateOrderTotal([
    {
      dishId: "main",
      cms_item_id: "main",
      name: "Main",
      price: 250,
      qty: 2,
      spiceLevel: null,
      specialInstructions: null,
      addons: [{ dishId: "side", name: "Side", price: 40, quantity: 2 }],
    },
  ]);
  assert.equal(total, 660);
});

test("stored orders normalize to the guest/staff response shape", () => {
  const order = normalizeOrder({
    id: "order-id",
    created_at: "2026-01-01T10:00:00Z",
    updated_at: "2026-01-01T10:05:00Z",
    fulfillment: "dine_in",
    table_id: "table-1",
    total: "100.00",
    status: "pending",
    payment_status: "pending",
    items: [{ cms_item_id: "dish", name: "Dish", price: 100, qty: 1 }],
  });
  assert.deepEqual(order.items[0]?.addons, []);
  assert.equal(order.total, 100);
  assert.equal(order.tableId, "table-1");
  assert.equal(order.fulfillment, "dine-in");
  assert.equal(order.paymentStatus, "pending");
});
