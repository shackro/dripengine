import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { test } from "node:test";
import { corsMiddleware } from "./cors.js";

test("allows a LAN admin catalog upload preflight", async () => {
  const origin = "http://192.168.0.100:5173";
  const previousOrigins = process.env.CORS_ORIGINS;
  process.env.CORS_ORIGINS = origin;
  const app = express();
  app.use(corsMiddleware);
  const server = app.listen(0, "127.0.0.1");

  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Test server did not expose a TCP address.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/ops/catalog/media`, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    assert.match(
      response.headers.get("access-control-allow-methods") ?? "",
      /(?:^|,)\s*POST\s*(?:,|$)/i,
    );
    assert.match(
      response.headers.get("access-control-allow-headers") ?? "",
      /authorization/i,
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    if (previousOrigins === undefined) delete process.env.CORS_ORIGINS;
    else process.env.CORS_ORIGINS = previousOrigins;
  }
});

test("allows the production Vercel frontend origin", async () => {
  const origin = "https://dripburger.vercel.app";
  const previousOrigins = process.env.CORS_ORIGINS;
  delete process.env.CORS_ORIGINS;
  const app = express();
  app.use(corsMiddleware);
  const server = app.listen(0, "127.0.0.1");

  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Test server did not expose a TCP address.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/auth/login`, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    if (previousOrigins === undefined) delete process.env.CORS_ORIGINS;
    else process.env.CORS_ORIGINS = previousOrigins;
  }
});
