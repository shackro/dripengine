import assert from "node:assert/strict";
import { test } from "node:test";
import { createDatabasePoolConfig } from "./database.js";

test("production database connections enable TLS", () => {
  const config = createDatabasePoolConfig({
    DATABASE_URL: "postgresql://db.example/operations",
    NODE_ENV: "production",
  });

  assert.deepEqual(config.ssl, { rejectUnauthorized: false });
});

test("local database connections retain the default SSL behavior", () => {
  const config = createDatabasePoolConfig({
    DATABASE_URL: "postgresql://127.0.0.1/operations",
    NODE_ENV: "development",
  });

  assert.equal(config.ssl, undefined);
});

test("development connections to remote databases enable TLS", () => {
  const config = createDatabasePoolConfig({
    DATABASE_URL: "postgresql://db.example/operations",
    NODE_ENV: "development",
  });

  assert.deepEqual(config.ssl, { rejectUnauthorized: false });
});

test("database connection config still requires DATABASE_URL", () => {
  assert.throws(
    () => createDatabasePoolConfig({ NODE_ENV: "production" }),
    /DATABASE_URL is required for the operations database/,
  );
});
