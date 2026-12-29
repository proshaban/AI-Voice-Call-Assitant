import { randomBytes } from "crypto";
import type { SarvamSettings } from "./sarvam/settings.js";

/**
 * Hands a prepared call from the HTTP request that set it up to the WebSocket
 * that carries its audio. Each entry has a random one-time token, so calls at
 * the same moment never mix, and nobody can open a stream without a token.
 *
 * Single Node process only — swap for Redis with a TTL if you ever scale out.
 */

export type PreparedCall = {
  kind: "phone" | "browser";
  callUuid?: string;
  patientId: string;
  systemPrompt: string;
  /** Snapshot: changes in the admin panel apply from the next call. */
  settings: SarvamSettings;
  sarvamApiKey: string;
  /** Shown on the browser test page. */
  info?: Record<string, unknown>;
};

const TTL_MS = 2 * 60 * 1000;
const prepared = new Map<string, PreparedCall>();

export function registerCall(call: PreparedCall): string {
  const token = randomBytes(24).toString("base64url");
  prepared.set(token, call);
  setTimeout(() => prepared.delete(token), TTL_MS).unref();
  return token;
}

/** Returns the call once, then forgets the token. */
export function takeCall(token: unknown, kind: PreparedCall["kind"]): PreparedCall | null {
  if (typeof token !== "string") return null;
  const call = prepared.get(token);
  if (!call || call.kind !== kind) return null;
  prepared.delete(token);
  return call;
}
