import { hangupVobizCall } from "./vobiz.js";
import { hangupTwilioCall } from "./twilio.js";

/**
 * Hangup switch — the media-stream handler detects which provider carries
 * a given call from its start event, so this just routes to the right
 * provider's REST hangup call (used by the hangup_call tool).
 */

export type CallProvider = "vobiz" | "twilio";

/** Hangs up a live call on whichever provider carries it. */
export async function hangupCall(callId: string, provider: CallProvider): Promise<void> {
  if (provider === "twilio") return hangupTwilioCall(callId);
  return hangupVobizCall(callId);
}
