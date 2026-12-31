import { createSign } from "crypto";
import { TOKEN_TTL_PHONE_MS } from "./auth.js";
import { prisma } from "./prisma.js";

/**
 * Push messages to the team's phones through Firebase Cloud Messaging. A message
 * only wakes the app; who is calling it learns from its own connection, so no
 * patient's name or number passes through Google.
 */

type Account = { project_id: string; client_email: string; private_key: string };

/** The service account's JSON file, from the Firebase console. */
const account = ((): Account | null => {
  const text = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (!text) return null;
  try {
    const a = JSON.parse(text) as Account;
    if (!a.project_id || !a.client_email || !a.private_key) throw new Error("incomplete");
    return { ...a, private_key: a.private_key.replace(/\\n/g, "\n") };
  } catch {
    console.error("[push] FIREBASE_SERVICE_ACCOUNT is not the JSON of a service account: phones are not woken");
    return null;
  }
})();
export const pushReady = account !== null;

const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
let access: { token: string; expires: number } | null = null;
let asking: Promise<string> | null = null;

async function askAccess(a: Account): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const scope = "https://www.googleapis.com/auth/firebase.messaging";
  const claim = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: a.client_email, scope, aud: GOOGLE_TOKEN, iat: now, exp: now + 3600 })}`;
  const assertion = `${claim}.${createSign("RSA-SHA256").update(claim).sign(a.private_key, "base64url")}`;
  const res = await fetch(GOOGLE_TOKEN, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Google refused the service account (${res.status})`);
  const reply = (await res.json()) as { access_token: string; expires_in: number };
  access = { token: reply.access_token, expires: Date.now() + (reply.expires_in - 300) * 1000 };
  return access.token;
}

/** Kept for almost an hour, so that a call does not wait for it. */
async function accessToken(a: Account): Promise<string> {
  if (access && access.expires > Date.now()) return access.token;
  asking ??= askAccess(a).finally(() => (asking = null));
  return asking;
}

/** Whether Google accepts the service account. */
export async function pushWorks(): Promise<boolean> {
  if (!account) return false;
  return accessToken(account).then(
    () => true,
    (err) => {
      console.error("[push]", (err as Error).message);
      return false;
    },
  );
}

async function send(a: Account, pushToken: string): Promise<void> {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${a.project_id}/messages:send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await accessToken(a)}`, "Content-Type": "application/json" },
    // Worthless once the ringing is over
    body: JSON.stringify({ message: { token: pushToken, data: { type: "call" }, android: { priority: "HIGH", ttl: "30s" } } }),
    signal: AbortSignal.timeout(8000),
  });
  if (res.ok) return;
  const reply = await res.text();
  // The app was removed from this phone, or got a new address
  if (reply.includes("UNREGISTERED")) await prisma.device.deleteMany({ where: { pushToken } });
  else throw new Error(`Firebase answered ${res.status}: ${reply.slice(0, 300)}`);
}

/** Phones whose login still works. */
const usable = async (userIds?: string[]) => {
  if (!pushReady) return [];
  const devices = await prisma.device.findMany({
    where: { userId: userIds && { in: userIds }, seenAt: { gt: new Date(Date.now() - TOKEN_TTL_PHONE_MS) }, user: { active: true } },
    select: { userId: true, pushToken: true, tokenVersion: true, user: { select: { tokenVersion: true } } },
  });
  return devices.filter((d) => d.tokenVersion === d.user.tokenVersion);
};

/** Members with a phone that can be woken. */
export const membersWithPhone = async () => [...new Set((await usable()).map((d) => d.userId))];

/** Their apps connect, and then hear of the call. Never holds up the call. */
export function wakePhones(userIds: string[]): void {
  if (!account || !userIds.length) return;
  usable(userIds)
    .then((devices) => Promise.all(devices.map((d) => send(account, d.pushToken).catch(logError))))
    .catch(logError);
}
const logError = (err: unknown) => console.error("[push]", (err as Error).message);
