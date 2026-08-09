import { unlinkCallId } from "./callRegistry.js";

/**
 * Vobiz telephony provider (default) — inbound only. Plivo-compatible REST
 * API for hangup + the answer/hangup XML for the bidirectional mulaw/8k
 * media stream that connects to our /api/calls/stream WebSocket.
 */

const VOBIZ_API_BASE = "https://api.vobiz.ai/api/v1";

function creds() {
  const authId = process.env.VOBIZ_AUTH_ID;
  const authToken = process.env.VOBIZ_AUTH_TOKEN;
  if (!authId || !authToken) {
    throw new Error("Missing Vobiz env vars: VOBIZ_AUTH_ID, VOBIZ_AUTH_TOKEN");
  }
  return { authId, authToken };
}

function publicBaseUrl(): string {
  const url = process.env.PUBLIC_BASE_URL;
  if (!url) throw new Error("Missing PUBLIC_BASE_URL env var (public https URL)");
  return url.replace(/\/$/, "");
}

/**
 * Answer webhook response — connects the call audio to our WebSocket.
 * keepCallAlive="true" means closing the WS does NOT end the call; the only
 * way to hang up from our side is the REST hangupVobizCall() below.
 */
export function buildVobizAnswerXml(phone: string, callUuid: string): string {
  const wsHost = publicBaseUrl().replace(/^https?:\/\//, "");
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Stream
    bidirectional="true"
    audioTrack="inbound"
    contentType="audio/x-mulaw;rate=8000"
    keepCallAlive="true"
    extraHeaders="phone=${phone},callUuid=${callUuid}">wss://${wsHost}/api/calls/stream</Stream>
</Response>`;
}

export function buildVobizHangupXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Hangup/>
</Response>`;
}

/** Ends a live call from the server side (used by the hangup_call tool). */
export async function hangupVobizCall(callUuid: string): Promise<void> {
  const { authId, authToken } = creds();
  const res = await fetch(`${VOBIZ_API_BASE}/Account/${authId}/Call/${callUuid}/`, {
    method: "DELETE",
    headers: { "X-Auth-ID": authId, "X-Auth-Token": authToken },
  });
  if (!res.ok && res.status !== 404) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`Failed to end Vobiz call ${callUuid} (${res.status}): ${detail}`);
  }
}

/** Hangup webhook bookkeeping — just releases the call-id registry entry. */
export async function handleVobizHangup(callUuid: string): Promise<void> {
  unlinkCallId(callUuid);
}
