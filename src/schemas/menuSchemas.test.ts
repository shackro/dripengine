import assert from "node:assert/strict";
import test from "node:test";
import {
  hasImageSignature,
  isValidImageType,
  menuItemSchema,
} from "./menuSchemas.js";

test("accepts only supported image formats whose bytes match the MIME type", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x01]);
  const webp = Buffer.from("RIFF0000WEBP", "ascii");

  assert.equal(isValidImageType("image/png"), true);
  assert.equal(isValidImageType("image/svg+xml"), false);
  assert.equal(hasImageSignature("image/png", png), true);
  assert.equal(hasImageSignature("image/jpeg", jpeg), true);
  assert.equal(hasImageSignature("image/webp", webp), true);
  assert.equal(hasImageSignature("image/png", jpeg), false);
});

test("menu item validation rejects invalid price, stock, and oversized gallery lists", () => {
  const item = {
    name: "Test burger",
    price: 500,
    stockQuantity: 4,
    galleryMediaIds: [],
  };
  assert.equal(menuItemSchema.safeParse(item).success, true);
  assert.equal(menuItemSchema.safeParse({ ...item, price: -1 }).success, false);
  assert.equal(menuItemSchema.safeParse({ ...item, stockQuantity: -1 }).success, false);
  assert.equal(
    menuItemSchema.safeParse({
      ...item,
      galleryMediaIds: [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
      ],
    }).success,
    false,
  );
});
