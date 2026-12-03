import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { verifyCmsApiConnection } from "./cmsMenu.js";

test("verifies the CMS menu endpoint and sends a normalized Bearer token", async () => {
  let requestUrl = "";
  let requestHeaders: Headers | undefined;
  const fetchMock = mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requestUrl = String(input);
    requestHeaders = new Headers(init?.headers);
    return Response.json({ data: [] });
  });
  try {
    await verifyCmsApiConnection("https://cms.example.test/api/", "Bearer example-token");
    assert.match(requestUrl, /^https:\/\/cms\.example\.test\/api\/menu-items\?/);
    assert.equal(requestHeaders?.get("authorization"), "Bearer example-token");
  } finally {
    fetchMock.mock.restore();
  }
});

test("does not accept a CMS token rejected by Strapi", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => (
    Response.json({ error: { message: "Unauthorized" } }, { status: 401 })
  ));
  try {
    await assert.rejects(
      verifyCmsApiConnection("https://cms.example.test/api", "example-token"),
      /Strapi returned HTTP 401/,
    );
  } finally {
    fetchMock.mock.restore();
  }
});

test("reports safe network error codes when the CMS cannot be reached", async () => {
  const cause = Object.assign(new Error("DNS lookup failed"), { code: "ENOTFOUND" });
  const fetchError = Object.assign(new TypeError("fetch failed"), { cause });
  const fetchMock = mock.method(globalThis, "fetch", async () => {
    throw fetchError;
  });
  try {
    await assert.rejects(
      verifyCmsApiConnection("https://cms.example.test/api", "example-token"),
      /network error ENOTFOUND/,
    );
  } finally {
    fetchMock.mock.restore();
  }
});
