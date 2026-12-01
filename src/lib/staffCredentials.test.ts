import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createStaffAccessToken,
  getStaffIdFromAccessToken,
  hashStaffPassword,
  verifyStaffPassword,
} from "./staffCredentials.js";

test("staff password hashes verify only the original password", async () => {
  const hash = await hashStaffPassword("correct-horse-battery-staple");

  assert.equal(await verifyStaffPassword("correct-horse-battery-staple", hash), true);
  assert.equal(await verifyStaffPassword("wrong-password", hash), false);
  assert.equal(await verifyStaffPassword("anything", "invalid-hash"), false);
});

test("staff access tokens identify their subject and reject invalid tokens", async () => {
  process.env.STAFF_JWT_SECRET = "test-only-signing-secret-with-32-chars";

  const token = await createStaffAccessToken("staff-id");
  assert.equal(await getStaffIdFromAccessToken(token), "staff-id");
  assert.equal(await getStaffIdFromAccessToken("invalid-token"), null);
});
