import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { SignJWT, jwtVerify } from "jose";

const scrypt = promisify(scryptCallback);
const KEY_LENGTH = 64;

function getTokenSecret(): Uint8Array {
  const secret = process.env.STAFF_JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("STAFF_JWT_SECRET must contain at least 32 characters.");
  }
  return new TextEncoder().encode(secret);
}

export async function hashStaffPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derivedKey = await scrypt(password, salt, KEY_LENGTH) as Buffer;
  return `scrypt$${salt.toString("hex")}$${derivedKey.toString("hex")}`;
}

export async function verifyStaffPassword(password: string, storedHash: string): Promise<boolean> {
  const [algorithm, saltHex, keyHex] = storedHash.split("$");
  if (algorithm !== "scrypt" || !saltHex || !keyHex || !/^[\da-f]+$/i.test(saltHex + keyHex)) {
    return false;
  }

  const salt = Buffer.from(saltHex, "hex");
  const expectedKey = Buffer.from(keyHex, "hex");
  if (!salt.length || expectedKey.length !== KEY_LENGTH) return false;

  const actualKey = await scrypt(password, salt, KEY_LENGTH) as Buffer;
  return timingSafeEqual(actualKey, expectedKey);
}

export async function createStaffAccessToken(staffId: string): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(staffId)
    .setIssuedAt()
    .setExpirationTime(process.env.STAFF_ACCESS_TOKEN_TTL ?? "8h")
    .sign(getTokenSecret());
}

export async function getStaffIdFromAccessToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, getTokenSecret(), {
      algorithms: ["HS256"],
    });
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}
