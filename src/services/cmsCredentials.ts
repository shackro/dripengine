import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { query } from "../lib/database.js";

export interface CmsApiCredentials {
  apiBaseUrl: string;
  apiToken: string | null;
}

export interface CmsApiSettingsMetadata {
  configured: boolean;
  tokenConfigured: boolean;
  apiBaseUrl: string;
  source: "database" | "environment" | "none";
  updatedAt: string | null;
}

const DEFAULT_CMS_API_URL = "https://dripbgcms.onrender.com/api";

export function normalizeCmsApiToken(token: string | null | undefined): string | null {
  const trimmed = token?.trim() ?? "";
  const normalized = trimmed.replace(/^Bearer\s+/i, "").trim();
  return normalized || null;
}

function encryptionKey(): Buffer {
  const secret = process.env.STAFF_JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("STAFF_JWT_SECRET must contain at least 32 characters to encrypt CMS credentials.");
  }
  return createHmac("sha256", secret).update("cms-api-token:v1").digest();
}

export function encryptCmsApiToken(token: string, restaurantId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(restaurantId));
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptCmsApiToken(encrypted: string, restaurantId: string): string {
  const [ivValue, tagValue, ciphertextValue] = encrypted.split(".");
  if (!ivValue || !tagValue || !ciphertextValue) {
    throw new Error("Stored CMS credentials are invalid.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(ivValue, "base64url"),
  );
  decipher.setAAD(Buffer.from(restaurantId));
  decipher.setAuthTag(Buffer.from(tagValue, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextValue, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export function resolveCmsApiBaseUrl(configuredUrl: string | undefined): string {
  return (configuredUrl?.trim() || DEFAULT_CMS_API_URL).replace(/\/+$/, "");
}

function environmentApiBaseUrl(): string {
  return resolveCmsApiBaseUrl(process.env.CMS_API_URL ?? process.env.CMS_BASE_URL);
}

export async function getCmsApiCredentials(restaurantId: string): Promise<CmsApiCredentials> {
  const { rows } = await query<{
    restaurant_id: string;
    api_base_url: string;
    api_token_encrypted: string;
  }>(
    `select restaurant_id, api_base_url, api_token_encrypted
     from cms_api_settings
     where restaurant_id = $1`,
    [restaurantId],
  );
  const stored = rows[0];
  if (stored) {
    return {
      apiBaseUrl: stored.api_base_url.replace(/\/+$/, ""),
      apiToken: normalizeCmsApiToken(
        decryptCmsApiToken(stored.api_token_encrypted, stored.restaurant_id),
      ),
    };
  }
  return {
    apiBaseUrl: environmentApiBaseUrl(),
    apiToken: normalizeCmsApiToken(process.env.STRAPI_API_TOKEN),
  };
}

export async function getCmsApiSettingsMetadata(
  restaurantId: string,
): Promise<CmsApiSettingsMetadata> {
  const { rows } = await query<{
    api_base_url: string;
    updated_at: string | Date;
  }>(
    `select api_base_url, updated_at
     from cms_api_settings
     where restaurant_id = $1`,
    [restaurantId],
  );
  const stored = rows[0];
  const apiBaseUrl = (stored?.api_base_url ?? environmentApiBaseUrl()).replace(/\/+$/, "");
  const tokenConfigured = stored
    ? true
    : Boolean(normalizeCmsApiToken(process.env.STRAPI_API_TOKEN));
  return {
    configured: Boolean(apiBaseUrl),
    tokenConfigured,
    apiBaseUrl,
    source: stored ? "database" : tokenConfigured || apiBaseUrl ? "environment" : "none",
    updatedAt: stored ? new Date(stored.updated_at).toISOString() : null,
  };
}

export async function saveCmsApiSettings(
  restaurantId: string,
  updatedBy: string,
  apiBaseUrl: string,
  apiToken?: string,
): Promise<void> {
  const { rows } = await query<{
    api_token_encrypted: string;
  }>(
    `select api_token_encrypted
     from cms_api_settings
     where restaurant_id = $1`,
    [restaurantId],
  );
  const storedToken = rows[0]?.api_token_encrypted;
  const previousToken = storedToken
    ? decryptCmsApiToken(storedToken, restaurantId)
    : process.env.STRAPI_API_TOKEN;
  const token = apiToken === undefined
    ? normalizeCmsApiToken(previousToken)
    : normalizeCmsApiToken(apiToken);
  if (!token) {
    throw new Error("Enter a Strapi API token before saving CMS settings.");
  }

  await query(
    `insert into cms_api_settings
       (restaurant_id, api_base_url, api_token_encrypted, updated_by)
     values ($1, $2, $3, $4)
     on conflict (restaurant_id) do update
       set api_base_url = excluded.api_base_url,
           api_token_encrypted = excluded.api_token_encrypted,
           updated_by = excluded.updated_by,
           updated_at = now()`,
    [restaurantId, apiBaseUrl.replace(/\/+$/, ""), encryptCmsApiToken(token, restaurantId), updatedBy],
  );
}
