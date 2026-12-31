import { randomBytes } from "crypto";
import type { Client } from "@prisma/client";
import type { AiCall } from "./aiCall.js";

/**
 * Hands a prepared call from the HTTP request that set it up to the WebSocket
 * that carries its audio. Each entry has a random one-time token, so calls at
 * the same moment never mix, and nobody can open a stream without a token.
 *
 * Single Node process only — swap for Redis with a TTL if you ever scale out.
 */

/** A call on Plivo's media stream. */
export type PhoneCall = {
  kind: "phone";
  callId: string;
  callUuid: string;
  /** Null when the number is hidden or foreign. */
  client: Client | null;
  /** The AI's part. Null when a team member placed the call, or the AI is turned off. */
  ai: AiCall | null;
  /** Team members whose portal rings first. */
  ringFor: string[];
};
/** A test call from the browser. */
export type BrowserCall = { kind: "browser"; ai: AiCall; info: Record<string, unknown> };
/** A team member's portal, for calls in the browser. */
export type AgentSocket = { kind: "agent"; userId: string };

export type Prepared = PhoneCall | BrowserCall | AgentSocket;

const TTL_MS = 2 * 60 * 1000;
const prepared = new Map<string, Prepared>();

export function registerCall(call: Prepared): string {
  const token = randomBytes(24).toString("base64url");
  prepared.set(token, call);
  setTimeout(() => prepared.delete(token), TTL_MS).unref();
  return token;
}

/** Returns the call once, then forgets the token. */
export function takeCall<K extends Prepared["kind"]>(token: unknown, kind: K): Extract<Prepared, { kind: K }> | null {
  if (typeof token !== "string") return null;
  const call = prepared.get(token);
  if (!call || call.kind !== kind) return null;
  prepared.delete(token);
  return call as Extract<Prepared, { kind: K }>;
}
