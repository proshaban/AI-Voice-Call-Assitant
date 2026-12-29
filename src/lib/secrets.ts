import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { prisma } from "./prisma.js";

/**
 * API credentials, set through the settings API and stored encrypted
 * (AES-256-GCM). The only key kept outside the database is
 * SETTINGS_ENCRYPTION_KEY. Plain values never leave the server.
 */

export const SECRET_NAMES = ["sarvamApiKey", "plivoAuthId", "plivoAuthToken"] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

export function encryptionKey(): Buffer {
  const key = Buffer.from(process.env.SETTINGS_ENCRYPTION_KEY ?? "", "base64");
  if (key.length !== 32) {
    throw new Error(
      "SETTINGS_ENCRYPTION_KEY must be 32 random bytes in base64 (create one with: openssl rand -base64 32)",
    );
  }
  return key;
}

function encrypt(name: string, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(name)); // a value can't be moved to another name
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

function decrypt(name: string, stored: string): string {
  const raw = Buffer.from(stored, "base64");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

export async function setSecret(name: SecretName, value: string): Promise<void> {
  const data = { ciphertext: encrypt(name, value), last4: value.slice(-4) };
  await prisma.secret.upsert({ where: { name }, create: { name, ...data }, update: data });
}

export async function getSecret(name: SecretName): Promise<string | null> {
  const row = await prisma.secret.findUnique({ where: { name } });
  if (!row) return null;
  try {
    return decrypt(name, row.ciphertext);
  } catch {
    throw new Error(
      `Stored ${name} can't be decrypted. SETTINGS_ENCRYPTION_KEY has changed: save the key again in the settings API.`,
    );
  }
}

/** What the settings API may show: whether each key is set, and its last 4 characters. */
export async function describeSecrets() {
  const rows = new Map((await prisma.secret.findMany()).map((r) => [r.name, r]));
  return Object.fromEntries(
    SECRET_NAMES.map((name) => {
      const row = rows.get(name);
      return [
        name,
        row ? { set: true, last4: row.last4, updatedAt: row.updatedAt } : { set: false },
      ];
    }),
  );
}
