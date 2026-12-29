import { createHmac, timingSafeEqual } from "crypto";
import { getSecret } from "./secrets.js";

/** Plivo: answer XML, webhook signatures, calls and recordings. */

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

async function plivoRequest(method: string, path: string, body?: object): Promise<{ status: number; body: any }> {
  const creds = await getPlivoCreds();
  if (!creds) throw new Error("Plivo keys are not set");
  const res = await fetch(`${accountUrl(creds.authId)}/${path}`, {
    method,
    headers: { ...authHeader(creds), "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok && res.status !== 404) {
    throw new Error(`Plivo ${method} ${path.split("/")[0]} failed (${res.status}): ${text.slice(0, 300)}`);
  }
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // an empty reply
  }
  return { status: res.status, body: parsed };
}

/** Ends a live call. A call that is already over is fine. */
export async function hangupCall(callUuid: string): Promise<void> {
  await plivoRequest("DELETE", `Call/${encodeURIComponent(callUuid)}/`);
}

/** Takes back a call that was requested but has no CallUUID yet. */
export async function cancelCallRequest(requestUuid: string): Promise<void> {
  await plivoRequest("DELETE", `Request/${encodeURIComponent(requestUuid)}/`);
}

/** Rings a phone. The answer webhook, not this, says that someone picked up. */
export async function makeCall(opts: {
  callId: string;
  from: string;
  to: string;
  ringTimeout: number;
  timeLimit: number;
}): Promise<{ requestUuid: string | null }> {
  const hook = (name: string) => `${publicBaseUrl()}/api/calls/plivo/${name}?call=${opts.callId}`;
  const { status, body } = await plivoRequest("POST", "Call/", {
    from: opts.from.replace(/\D/g, ""),
    to: opts.to,
    answer_url: hook("answer"),
    answer_method: "POST",
    ring_url: hook("ring"),
    ring_method: "POST",
    hangup_url: hook("hangup"),
    hangup_method: "POST",
    ring_timeout: opts.ringTimeout,
    time_limit: opts.timeLimit,
  });
  if (status === 404) throw new Error("Plivo refused the call (404)");
  return { requestUuid: body?.request_uuid ?? null };
}

/** Records a live call. Plivo posts the file's URL to our webhook when it is ready. */
export async function startRecording(callUuid: string, callId: string): Promise<string | null> {
  const { body } = await plivoRequest("POST", `Call/${encodeURIComponent(callUuid)}/Record/`, {
    time_limit: 14400, // Plivo's default is 60 seconds
    file_format: "mp3",
    callback_url: `${publicBaseUrl()}/api/calls/plivo/recording?call=${callId}`,
    callback_method: "POST",
  });
  return typeof body?.url === "string" ? body.url : null;
}

/** For a recording whose webhook never came. */
export async function findRecording(callUuid: string): Promise<string | null> {
  const { body } = await plivoRequest("GET", `Recording/?call_uuid=${encodeURIComponent(callUuid)}`);
  return body?.objects?.[0]?.recording_url ?? null;
}

/** Opens a recording. Our Plivo login is only ever sent to Plivo itself. */
export async function fetchRecording(url: string, range?: string): Promise<globalThis.Response> {
  const target = new URL(url);
  const own = process.env.PLIVO_API_BASE ? new URL(process.env.PLIVO_API_BASE).host : null;
  const trusted = target.protocol === "https:" && /(^|\.)plivo\.com$/.test(target.hostname);
  if (!trusted && target.host !== own) throw new Error("This recording is not at Plivo");
  const creds = await getPlivoCreds();
  const get = (auth: boolean) =>
    fetch(url, {
      headers: { ...(auth && creds ? authHeader(creds) : {}), ...(range ? { Range: range } : {}) },
      signal: AbortSignal.timeout(120_000),
    });
  // Without "HTTP auth on recordings" the storage behind Plivo refuses a login it doesn't expect.
  const open = await get(false);
  if (open.status !== 401 && open.status !== 403) return open;
  await open.body?.cancel();
  return get(true);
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
