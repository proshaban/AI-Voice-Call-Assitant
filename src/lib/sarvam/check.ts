import { sarvamHttpBase } from "./config.js";
import { isKnownVoice, SarvamSettings, SettingsError } from "./settings.js";

/** Small live requests that check a key or a voice with Sarvam. */

const post = (path: string, apiKey: string, body: object) =>
  fetch(`${sarvamHttpBase()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-subscription-key": apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });

async function errorText(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as any;
  return String(body?.error?.message ?? body?.message ?? res.statusText).slice(0, 300);
}

export async function checkSarvamKey(apiKey: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await post("/v1/chat/completions", apiKey, {
      model: "sarvam-105b",
      messages: [{ role: "user", content: "नमस्ते" }],
      reasoning_effort: null,
      max_tokens: 5,
    });
    return res.ok ? { ok: true } : { ok: false, error: `${res.status}: ${await errorText(res)}` };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/** Voices not in our list may be newer than it, so ask Sarvam before refusing one. */
export async function assertVoiceExists(tts: SarvamSettings["tts"], apiKey: string | null) {
  if (isKnownVoice(tts.speaker)) return;
  if (!apiKey) {
    throw new SettingsError(
      `tts.speaker: ${tts.speaker} is not in the voice list. Save the Sarvam key first so it can be checked.`,
    );
  }
  let res: Response;
  try {
    res = await post("/text-to-speech", apiKey, {
      text: "नमस्ते",
      model: tts.model,
      speaker: tts.speaker,
      language_code: tts.languageCode,
    });
  } catch (err) {
    throw new SettingsError(`tts.speaker: could not check ${tts.speaker}: ${(err as Error).message}`);
  }
  if (!res.ok) {
    throw new SettingsError(`tts.speaker: Sarvam refused ${tts.speaker} (${res.status}: ${await errorText(res)})`);
  }
}
