import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  decryptDarajaCredentials,
  encryptDarajaCredentials,
  normalizeKenyanPhone,
  requestStkPush,
  type DarajaSettings,
} from "./daraja.js";

test("encrypts Daraja credentials with restaurant-bound authenticated encryption", () => {
  const previousSecret = process.env.STAFF_JWT_SECRET;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-with-at-least-32-characters";
  try {
    const credentials = {
      consumerKey: "consumer-key",
      consumerSecret: "consumer-secret",
      passkey: "stk-passkey",
    };
    const encrypted = encryptDarajaCredentials(credentials, "restaurant-1");

    assert.deepEqual(decryptDarajaCredentials(encrypted, "restaurant-1"), credentials);
    assert.throws(() => decryptDarajaCredentials(encrypted, "restaurant-2"));
    assert.equal(encrypted.includes(credentials.consumerSecret), false);
  } finally {
    if (previousSecret === undefined) delete process.env.STAFF_JWT_SECRET;
    else process.env.STAFF_JWT_SECRET = previousSecret;
  }
});

test("normalizes Kenyan phone numbers and rejects invalid numbers", () => {
  assert.equal(normalizeKenyanPhone("0712 345 678"), "254712345678");
  assert.equal(normalizeKenyanPhone("+254 712 345 678"), "254712345678");
  assert.equal(normalizeKenyanPhone("112345678"), "254112345678");
  assert.throws(() => normalizeKenyanPhone("12345"), /valid Kenyan M-Pesa phone number/);
});

test("requests an STK push with the configured account type and callback URL", async () => {
  const settings: DarajaSettings = {
    restaurantId: "restaurant-1",
    consumerKey: "consumer-key",
    consumerSecret: "consumer-secret",
    passkey: "stk-passkey",
    shortcode: "123456",
    accountType: "till",
    environment: "sandbox",
    callbackUrl: "https://api.example.test/api/v1/payments/daraja/callback",
  };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchMock = mock.method(globalThis, "fetch", async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    calls.push({ url, init });
    return url.includes("/oauth/")
      ? new Response(JSON.stringify({ access_token: "access-token" }), { status: 200 })
      : new Response(JSON.stringify({
          MerchantRequestID: "merchant-1",
          CheckoutRequestID: "checkout-1",
          CustomerMessage: "Prompt sent",
        }), { status: 200 });
  });
  try {
    const result = await requestStkPush(settings, "order-id", 1250, "0712345678");
    const stkCall = calls[1];
    assert.equal(result.checkoutRequestId, "checkout-1");
    assert.equal(calls.length, 2);
    assert.equal(stkCall?.url, "https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest");
    const requestBody = JSON.parse(String(stkCall?.init?.body));
    assert.equal(requestBody.TransactionType, "CustomerBuyGoodsOnline");
    assert.equal(requestBody.Amount, 1250);
    assert.equal(requestBody.PhoneNumber, "254712345678");
    assert.equal(requestBody.CallBackURL, settings.callbackUrl);
    assert.match(
      Buffer.from(requestBody.Password, "base64").toString(),
      /^123456stk-passkey\d{14}$/,
    );
  } finally {
    fetchMock.mock.restore();
  }
});

test("shows safe provider error details when Daraja rejects an STK request", async () => {
  const settings: DarajaSettings = {
    restaurantId: "restaurant-1",
    consumerKey: "consumer-key",
    consumerSecret: "consumer-secret",
    passkey: "stk-passkey",
    shortcode: "123456",
    accountType: "paybill",
    environment: "sandbox",
    callbackUrl: "https://api.example.test/api/v1/payments/daraja/callback",
  };
  const fetchMock = mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => (
    String(input).includes("/oauth/")
      ? Response.json({ access_token: "access-token" })
      : Response.json({
          errorCode: "400.002.02",
          errorMessage: "Invalid BusinessShortCode",
        }, { status: 400 })
  ));
  try {
    await assert.rejects(
      requestStkPush(settings, "order-id", 1250, "0712345678"),
      /Daraja STK prompt failed \(HTTP 400\): code 400\.002\.02: Invalid BusinessShortCode\./,
    );
  } finally {
    fetchMock.mock.restore();
  }
});

test("rejects an incomplete callback URL before contacting Daraja", async () => {
  const settings: DarajaSettings = {
    restaurantId: "restaurant-1",
    consumerKey: "consumer-key",
    consumerSecret: "consumer-secret",
    passkey: "stk-passkey",
    shortcode: "123456",
    accountType: "paybill",
    environment: "sandbox",
    callbackUrl: "https://api.example.test/",
  };
  const fetchMock = mock.method(globalThis, "fetch", async () => {
    throw new Error("Daraja must not be contacted with an invalid callback URL.");
  });
  try {
    await assert.rejects(
      requestStkPush(settings, "order-id", 1250, "0712345678"),
      /callback URL must end with \/api\/v1\/payments\/daraja\/callback/,
    );
    assert.equal(fetchMock.mock.callCount(), 0);
  } finally {
    fetchMock.mock.restore();
  }
});
