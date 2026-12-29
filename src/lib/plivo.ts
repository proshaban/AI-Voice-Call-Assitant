import { createHmac, timingSafeEqual } from "crypto";
import { getSecret } from "./secrets.js";

/** Plivo: answer XML, webhook signatures and hangup. */

export type PlivoCreds = { authId: string; authToken: string };

export async function getPlivoCreds(): Promise<PlivoCreds | null> {
  const [authId, authToken] = await Promise.all([getSecret("plivoAuthId"), getSecret("plivoAuthToken")]);
  return authId && authToken ? { authId, authToken } : null;
}

export function publicBaseUrl(): string {
  const url = process.env.PUBLIC_BASE_URL;
  if (!url) throw new Error("Missing PUBLIC_BASE_URL env var (public https URL)");
  return url.replace(/\/$/, "");
}

/** Connects the call's audio to our WebSocket. The token says which call it is. */
export function buildAnswerXml(token: string): string {
  const wsBase = publicBaseUrl().replace(/^http/, "ws");
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Stream bidirectional="true" audioTrack="inbound" keepCallAlive="true" streamTimeout="3600" contentType="audio/x-mulaw;rate=8000">${wsBase}/api/calls/stream?token=${token}</Stream>
</Response>`;
}

export function buildHangupXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Hangup/>
</Response>`;
}

type Params = Record<string, unknown>;

/** Values in Plivo's order: keys sorted, then the values of a repeated key sorted. */
function sortedPairs(params: Params, separator: string): string[] {
  return Object.keys(params)
    .sort()
    .flatMap((key) =>
      [params[key]].flat().map(String).sort().map((value) => `${key}${separator}${value}`),
    );
}

/** Plivo's V3 signature of a POST webhook (same result as its own SDK). */
export function signPlivoPost(url: string, body: Params, nonce: string, authToken: string): string {
  const parsed = new URL(url);
  const query: Params = {};
  for (const key of new Set(parsed.searchParams.keys())) query[key] = parsed.searchParams.getAll(key);
  const queryText = sortedPairs(query, "=").join("&");
  const bodyText = sortedPairs(body, "").join("");

  let base = `${parsed.origin}${parsed.pathname}`;
  if (queryText || bodyText) base += `?${queryText}`;
  if (queryText && bodyText) base += ".";
  return createHmac("sha256", authToken).update(`${base}${bodyText}.${nonce}`).digest("base64");
}

export function isValidPlivoPost(
  url: string,
  body: Params,
  headers: { signature?: string; nonce?: string },
  authToken: string,
): boolean {
  if (!headers.signature || !headers.nonce) return false;
  const expected = Buffer.from(signPlivoPost(url, body, headers.nonce, authToken));
  return headers.signature.split(",").some((candidate) => {
    const given = Buffer.from(candidate.trim());
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

const accountUrl = (authId: string) =>
  `${(process.env.PLIVO_API_BASE || "https://api.plivo.com").replace(/\/$/, "")}/v1/Account/${encodeURIComponent(authId)}`;

const authHeader = ({ authId, authToken }: PlivoCreds) => ({
  Authorization: `Basic ${Buffer.from(`${authId}:${authToken}`).toString("base64")}`,
});

/** Ends a live call. A call that is already over is fine. */
export async function hangupCall(callUuid: string): Promise<void> {
  const creds = await getPlivoCreds();
  if (!creds) throw new Error("Plivo keys are not set");
  const res = await fetch(`${accountUrl(creds.authId)}/Call/${encodeURIComponent(callUuid)}/`, {
    method: "DELETE",
    headers: authHeader(creds),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Plivo hangup failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
}

export async function checkPlivoCreds(creds: PlivoCreds): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${accountUrl(creds.authId)}/`, {
      headers: authHeader(creds),
      signal: AbortSignal.timeout(15000),
    });
    return res.ok ? { ok: true } : { ok: false, error: `Plivo answered ${res.status}` };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
