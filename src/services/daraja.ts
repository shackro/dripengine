import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { query } from "../lib/database.js";

export type DarajaEnvironment = "sandbox" | "production";
export type DarajaAccountType = "paybill" | "till";

export interface DarajaCredentials {
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
}

export interface DarajaSettings extends DarajaCredentials {
  restaurantId: string;
  shortcode: string;
  accountType: DarajaAccountType;
  environment: DarajaEnvironment;
  callbackUrl: string;
}

export interface DarajaSettingsMetadata {
  configured: boolean;
  shortcode: string;
  accountType: DarajaAccountType;
  environment: DarajaEnvironment;
  callbackUrl: string;
}

const BASE_URLS: Record<DarajaEnvironment, string> = {
  sandbox: "https://sandbox.safaricom.co.ke",
  production: "https://api.safaricom.co.ke",
};
const CALLBACK_PATH = "/api/v1/payments/daraja/callback";

function encryptionKey(): Buffer {
  const secret = process.env.STAFF_JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("STAFF_JWT_SECRET must contain at least 32 characters to encrypt Daraja credentials.");
  }
  return createHmac("sha256", secret).update("daraja-credentials:v1").digest();
}

export function encryptDarajaCredentials(
  credentials: DarajaCredentials,
  restaurantId: string,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(restaurantId));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(credentials), "utf8"),
    cipher.final(),
  ]);
  return [
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptDarajaCredentials(
  encrypted: string,
  restaurantId: string,
): DarajaCredentials {
  const [ivValue, tagValue, ciphertextValue] = encrypted.split(".");
  if (!ivValue || !tagValue || !ciphertextValue) {
    throw new Error("Stored Daraja credentials are invalid.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(ivValue, "base64url"),
  );
  decipher.setAAD(Buffer.from(restaurantId));
  decipher.setAuthTag(Buffer.from(tagValue, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertextValue, "base64url")),
    decipher.final(),
  ]).toString("utf8");
  const credentials = JSON.parse(plaintext) as Partial<DarajaCredentials>;
  if (
    typeof credentials.consumerKey !== "string"
    || typeof credentials.consumerSecret !== "string"
    || typeof credentials.passkey !== "string"
  ) {
    throw new Error("Stored Daraja credentials are invalid.");
  }
  return {
    consumerKey: credentials.consumerKey,
    consumerSecret: credentials.consumerSecret,
    passkey: credentials.passkey,
  };
}

export async function saveDarajaSettings(
  restaurantId: string,
  updatedBy: string,
  settings: Omit<DarajaSettings, "restaurantId">,
): Promise<void> {
  const credentials_encrypted = encryptDarajaCredentials({
    consumerKey: settings.consumerKey,
    consumerSecret: settings.consumerSecret,
    passkey: settings.passkey,
  }, restaurantId);
  await query(
    `insert into daraja_settings
       (restaurant_id, credentials_encrypted, shortcode, account_type, environment, callback_url, updated_by)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (restaurant_id) do update
       set credentials_encrypted = excluded.credentials_encrypted,
           shortcode = excluded.shortcode,
           account_type = excluded.account_type,
           environment = excluded.environment,
           callback_url = excluded.callback_url,
           updated_by = excluded.updated_by,
           updated_at = now()`,
    [
      restaurantId,
      credentials_encrypted,
      settings.shortcode,
      settings.accountType,
      settings.environment,
      settings.callbackUrl,
      updatedBy,
    ],
  );
}

export async function getDarajaSettingsMetadata(
  restaurantId: string,
): Promise<DarajaSettingsMetadata> {
  const { rows } = await query<{
    shortcode: string;
    account_type: DarajaAccountType;
    environment: DarajaEnvironment;
    callback_url: string;
  }>(
    `select shortcode, account_type, environment, callback_url
     from daraja_settings
     where restaurant_id = $1`,
    [restaurantId],
  );
  const stored = rows[0];
  return stored
    ? {
        configured: true,
        shortcode: stored.shortcode,
        accountType: stored.account_type,
        environment: stored.environment,
        callbackUrl: stored.callback_url,
      }
    : {
        configured: false,
        shortcode: "",
        accountType: "paybill",
        environment: "sandbox",
        callbackUrl: "",
      };
}

export async function getDarajaSettings(
  restaurantId: string,
): Promise<DarajaSettings | null> {
  const { rows } = await query<{
    restaurant_id: string;
    credentials_encrypted: string;
    shortcode: string;
    account_type: DarajaAccountType;
    environment: DarajaEnvironment;
    callback_url: string;
  }>(
    `select restaurant_id, credentials_encrypted, shortcode, account_type, environment, callback_url
     from daraja_settings
     where restaurant_id = $1`,
    [restaurantId],
  );
  const stored = rows[0];
  if (!stored) return null;
  return {
    ...decryptDarajaCredentials(stored.credentials_encrypted, stored.restaurant_id),
    restaurantId: stored.restaurant_id,
    shortcode: stored.shortcode,
    accountType: stored.account_type,
    environment: stored.environment,
    callbackUrl: stored.callback_url,
  };
}

export async function publicDarajaSettingsForBranch(branchId: string): Promise<{
  stkPushEnabled: boolean;
  shortcode: string | null;
  accountType: DarajaAccountType | null;
}> {
  const { rows } = await query<{ restaurant_id: string }>(
    "select restaurant_id from branches where id = $1",
    [branchId],
  );
  const branch = rows[0];
  if (!branch) return { stkPushEnabled: false, shortcode: null, accountType: null };
  const settings = await getDarajaSettings(branch.restaurant_id);
  return {
    stkPushEnabled: settings !== null,
    shortcode: settings?.shortcode ?? null,
    accountType: settings?.accountType ?? null,
  };
}

export function normalizeKenyanPhone(phone: string): string {
  const digits = phone.replace(/[\s()+-]/g, "");
  const normalized = digits.startsWith("0")
    ? `254${digits.slice(1)}`
    : digits.startsWith("7") || digits.startsWith("1") ? `254${digits}` : digits;
  if (!/^254[17]\d{8}$/.test(normalized)) {
    throw new Error("Enter a valid Kenyan M-Pesa phone number.");
  }
  return normalized;
}

async function responseJson(response: Response, description: string): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`${description} returned an invalid response (HTTP ${response.status}).`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`${description} failed (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    const responseBody = body as Record<string, unknown>;
    const errorCode = [
      responseBody.errorCode,
      responseBody.error,
      responseBody.code,
    ].find((value): value is string => (
      typeof value === "string" && value.trim().length > 0
    ));
    const errorMessage = [
      responseBody.errorMessage,
      responseBody.error_description,
      responseBody.ResponseDescription,
      responseBody.message,
    ].find((value): value is string => (
      typeof value === "string" && value.trim().length > 0
    ));
    const safeCode = errorCode?.replace(/[\r\n]/g, " ").slice(0, 80);
    const safeMessage = errorMessage?.replace(/[\r\n]/g, " ").slice(0, 240);
    const details = [
      safeCode ? `code ${safeCode}` : "",
      safeMessage,
    ].filter(Boolean).join(": ");
    throw new Error(
      `${description} failed (HTTP ${response.status})${details ? `: ${details}` : ""}.`,
    );
  }
  return body as Record<string, unknown>;
}

function darajaTimestamp(now = new Date()): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(now).replace(/\D/g, "");
}

export async function requestStkPush(
  settings: DarajaSettings,
  orderId: string,
  amount: number,
  phone: string,
): Promise<{
  merchantRequestId: string;
  checkoutRequestId: string;
  customerMessage: string;
}> {
  let callbackUrl: URL;
  try {
    callbackUrl = new URL(settings.callbackUrl);
  } catch {
    throw new Error("Daraja callback URL must be a valid public HTTPS URL.");
  }
  if (
    callbackUrl.protocol !== "https:"
    || !callbackUrl.pathname.replace(/\/+$/, "").endsWith(CALLBACK_PATH)
  ) {
    throw new Error(`Daraja callback URL must end with ${CALLBACK_PATH}.`);
  }

  const baseUrl = BASE_URLS[settings.environment];
  const authorization = Buffer.from(
    `${settings.consumerKey}:${settings.consumerSecret}`,
  ).toString("base64");
  const tokenBody = await responseJson(
    await fetch(`${baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${authorization}` },
      signal: AbortSignal.timeout(15000),
    }),
    "Daraja authentication",
  );
  if (typeof tokenBody.access_token !== "string") {
    throw new Error("Daraja authentication did not return an access token.");
  }

  const timestamp = darajaTimestamp();
  const password = Buffer.from(
    `${settings.shortcode}${settings.passkey}${timestamp}`,
  ).toString("base64");
  const amountKes = Math.round(amount);
  if (!Number.isSafeInteger(amountKes) || amountKes < 1) {
    throw new Error("Order total must be at least KES 1 to request an M-Pesa prompt.");
  }

  const pushBody = await responseJson(
    await fetch(`${baseUrl}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenBody.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        BusinessShortCode: settings.shortcode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: settings.accountType === "till"
          ? "CustomerBuyGoodsOnline"
          : "CustomerPayBillOnline",
        Amount: amountKes,
        PartyA: normalizeKenyanPhone(phone),
        PartyB: settings.shortcode,
        PhoneNumber: normalizeKenyanPhone(phone),
        CallBackURL: settings.callbackUrl,
        AccountReference: orderId.replaceAll("-", "").slice(0, 12).toUpperCase(),
        TransactionDesc: "Drip Burgers order",
      }),
      signal: AbortSignal.timeout(20000),
    }),
    "Daraja STK prompt",
  );
  if (
    typeof pushBody.MerchantRequestID !== "string"
    || typeof pushBody.CheckoutRequestID !== "string"
  ) {
    const message = typeof pushBody.errorMessage === "string"
      ? pushBody.errorMessage
      : "Daraja did not accept the STK prompt request.";
    throw new Error(message);
  }
  return {
    merchantRequestId: pushBody.MerchantRequestID,
    checkoutRequestId: pushBody.CheckoutRequestID,
    customerMessage: typeof pushBody.CustomerMessage === "string"
      ? pushBody.CustomerMessage
      : "M-Pesa prompt sent. Enter your PIN to complete payment.",
  };
}
