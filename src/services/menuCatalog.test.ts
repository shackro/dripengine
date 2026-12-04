import assert from "node:assert/strict";
import test from "node:test";
import { fallbackMenuImageUrl } from "./menuCatalog.js";

test("menu image fallbacks use a matching online photo for categories missing catalog media", () => {
  assert.match(fallbackMenuImageUrl("Drip Crunch Chicken"), /photo-1606755962773/);
  assert.match(fallbackMenuImageUrl("Shakes"), /photo-1572490122747/);
  assert.match(fallbackMenuImageUrl("Waffles"), /photo-1562376552/);
});

test("menu image fallback handles case-insensitive categories and uncategorized items", () => {
  assert.match(fallbackMenuImageUrl("HOT DRINKS"), /photo-1495474472287/);
  assert.match(fallbackMenuImageUrl("Minute maid"), /photo-1544145945/);
  assert.match(fallbackMenuImageUrl(null), /photo-1504674900247/);
});
