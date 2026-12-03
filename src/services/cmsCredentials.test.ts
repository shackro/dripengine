import assert from "node:assert/strict";
import test from "node:test";
import {
  decryptCmsApiToken,
  encryptCmsApiToken,
  normalizeCmsApiToken,
  resolveCmsApiBaseUrl,
} from "./cmsCredentials.js";

test("uses the production CMS API as the default and preserves explicit overrides", () => {
  assert.equal(resolveCmsApiBaseUrl(undefined), "https://dripbgcms.onrender.com/api");
  assert.equal(resolveCmsApiBaseUrl(" https://cms.example.com/api/ "), "https://cms.example.com/api");
});

test("normalizes pasted Bearer prefixes without changing raw Strapi tokens", () => {
  assert.equal(normalizeCmsApiToken("Bearer example-token"), "example-token");
  assert.equal(normalizeCmsApiToken("  example-token  "), "example-token");
  assert.equal(normalizeCmsApiToken("  "), null);
});

test("encrypts CMS tokens with authenticated encryption bound to a restaurant", () => {
  const previousSecret = process.env.STAFF_JWT_SECRET;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-with-at-least-32-characters";
  try {
    const token = "strapi-secret-api-token";
    const encrypted = encryptCmsApiToken(token, "restaurant-1");

    assert.equal(decryptCmsApiToken(encrypted, "restaurant-1"), token);
    assert.throws(() => decryptCmsApiToken(encrypted, "restaurant-2"));
    assert.equal(encrypted.includes(token), false);
  } finally {
    if (previousSecret === undefined) delete process.env.STAFF_JWT_SECRET;
    else process.env.STAFF_JWT_SECRET = previousSecret;
  }
});
