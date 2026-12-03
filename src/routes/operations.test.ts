import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { closeDatabasePool } from "../lib/database.js";
import { errorHandler } from "../middleware/errorHandler.js";
import { publicPromotionsRouter } from "./operations.js";

test("public promotions reports database failures instead of returning an empty list", async () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";

  const app = express();
  app.use("/api/v1/promotions", publicPromotionsRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");

  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/promotions`);

    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Internal server error" });
  } finally {
    server.close();
    await once(server, "close");
    await closeDatabasePool();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }
});
