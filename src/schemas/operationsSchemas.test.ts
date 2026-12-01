import assert from "node:assert/strict";
import test from "node:test";
import {
  appendDineInTabSchema,
  availabilitySchema,
  cmsApiSettingsSchema,
  darajaSettingsSchema,
  openDineInTabSchema,
  settleDineInTabSchema,
  staffAccessSchema,
  staffSchema,
} from "./operationsSchemas.js";

test("staff accounts accept usernames or work email addresses", () => {
  const account = {
    password: "secure-password-123",
    displayName: "Staff member",
    role: "cashier",
  };
  assert.equal(staffSchema.safeParse({ ...account, email: "admin42" }).success, true);
  assert.equal(staffSchema.safeParse({ ...account, email: "staff@example.com" }).success, true);
  assert.equal(staffSchema.safeParse({ ...account, email: "not a username!" }).success, false);
});

test("staff screen assignments require at least one supported work screen", () => {
  assert.equal(staffAccessSchema.safeParse({ role: "cashier", workScreens: ["staff", "kitchen"] }).success, true);
  assert.equal(staffAccessSchema.safeParse({ role: "cashier", workScreens: [] }).success, false);
  assert.equal(staffAccessSchema.safeParse({ role: "cashier", workScreens: ["admin"] }).success, false);
  assert.equal(staffAccessSchema.safeParse({ role: "admin", workScreens: ["admin"] }).success, true);
  assert.equal(staffAccessSchema.safeParse({ role: "admin", workScreens: ["admin", "staff"] }).success, false);
  assert.equal(staffSchema.safeParse({
    email: "cms-admin",
    password: "secure-password-123",
    displayName: "CMS Admin",
    role: "admin",
    workScreens: ["admin"],
  }).success, true);
  assert.equal(staffSchema.safeParse({
    email: "staff-user",
    password: "secure-password-123",
    displayName: "Staff User",
    role: "cashier",
    workScreens: ["admin"],
  }).success, false);
});

test("inventory updates accept non-negative stock counts and reject empty updates", () => {
  assert.equal(availabilitySchema.safeParse({ stockQuantity: 0, parLevel: 4 }).success, true);
  assert.equal(availabilitySchema.safeParse({ stockQuantity: -1 }).success, false);
  assert.equal(availabilitySchema.safeParse({}).success, false);
});

test("CMS settings require a secure Strapi API URL and optional token rotation", () => {
  assert.equal(cmsApiSettingsSchema.safeParse({
    apiBaseUrl: "https://cms.example.test/api",
    apiToken: "new-api-token",
  }).success, true);
  assert.equal(cmsApiSettingsSchema.safeParse({
    apiBaseUrl: "http://cms.example.test/api",
    apiToken: "new-api-token",
  }).success, false);
  assert.equal(cmsApiSettingsSchema.safeParse({
    apiBaseUrl: "https://cms.example.test/",
  }).success, false);
});

test("Daraja settings require the exact public callback route", () => {
  const settings = {
    shortcode: "174379",
    accountType: "paybill",
    environment: "sandbox",
    callbackUrl: "https://api.example.test/api/v1/payments/daraja/callback",
  };
  assert.equal(darajaSettingsSchema.safeParse(settings).success, true);
  assert.equal(
    darajaSettingsSchema.safeParse({ ...settings, callbackUrl: "https://api.example.test/" }).success,
    false,
  );
});

test("dine-in tab input accepts menu IDs and quantities, never client prices", () => {
  const valid = {
    tableId: "T-04",
    items: [{ dishId: "cms-dish-id", quantity: 2 }],
  };
  assert.equal(openDineInTabSchema.safeParse(valid).success, true);
  assert.equal(appendDineInTabSchema.safeParse({ items: valid.items }).success, true);
  assert.equal(
    openDineInTabSchema.safeParse({
      ...valid,
      items: [{ dishId: "cms-dish-id", quantity: 2, unit_price: 1 }],
    }).success,
    true,
  );
  const parsed = openDineInTabSchema.parse({
    ...valid,
    items: [{ dishId: "cms-dish-id", quantity: 2, unit_price: 1 }],
  });
  assert.equal("unit_price" in parsed.items[0]!, false);
});

test("dine-in settlement requires method-specific customer details", () => {
  assert.equal(settleDineInTabSchema.safeParse({ paymentMethod: "cash" }).success, true);
  assert.equal(settleDineInTabSchema.safeParse({ paymentMethod: "stk_push" }).success, false);
  assert.equal(
    settleDineInTabSchema.safeParse({
      paymentMethod: "manual_mpesa",
      paymentReference: "ABC12345",
    }).success,
    true,
  );
});
