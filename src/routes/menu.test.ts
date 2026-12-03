import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { closeDatabasePool } from "../lib/database.js";
import { errorHandler } from "../middleware/errorHandler.js";
import { publicMenuRouter } from "./menu.js";

test("public catalog validates restaurant scope and reports database failures", async () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
  const app = express();
  app.use("/api/v1", publicMenuRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");

  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}/api/v1/menu`;
    const invalid = await fetch(`${origin}?restaurantId=not-a-uuid`);
    assert.equal(invalid.status, 400);

    const unavailable = await fetch(`${origin}?restaurantId=11111111-1111-4111-8111-111111111111`);
    assert.equal(unavailable.status, 500);
    assert.deepEqual(await unavailable.json(), { error: "Internal server error" });
  } finally {
    server.close();
    await once(server, "close");
    await closeDatabasePool();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }
});
