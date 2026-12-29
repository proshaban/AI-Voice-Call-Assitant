import { sarvamHttpBase } from "./config.js";

/**
 * Transcribes a recording with Sarvam's batch API, which tells speakers apart
 * and takes files up to 2 hours. Same steps as Sarvam's own SDK.
 */

const POLL_MS = Number(process.env.SARVAM_BATCH_POLL_MS) || 5000;
const GIVE_UP_MS = 10 * 60_000;
const FILE = "call.mp3";
const JOBS = "/speech-to-text/job/v1";

export async function transcribeRecording(apiKey: string, audio: Buffer): Promise<string[]> {
  const api = async (method: string, path: string, body?: object): Promise<any> => {
    const res = await fetch(sarvamHttpBase() + JOBS + path, {
      method,
      headers: { "Content-Type": "application/json", "api-subscription-key": apiKey },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Sarvam batch ${path || "/"} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    return res.json();
  };

  const { job_id } = await api("POST", "", {
    job_parameters: { model: "saaras:v4", mode: "codemix", language_code: "unknown", with_diarization: true, num_speakers: 2 },
  });
  const { upload_urls } = await api("POST", "/upload-files", { job_id, files: [FILE] });
  const upload = await fetch(upload_urls[FILE].file_url, {
    method: "PUT",
    headers: { "x-ms-blob-type": "BlockBlob", "Content-Type": "audio/mpeg" },
    body: new Uint8Array(audio),
    signal: AbortSignal.timeout(120_000),
  });
  if (!upload.ok) throw new Error(`Sarvam batch upload failed (${upload.status})`);
  await api("POST", `/${job_id}/start`, {});

  const end = Date.now() + GIVE_UP_MS;
  let status: any;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    status = await api("GET", `/${job_id}/status`);
    const state = String(status.job_state).toLowerCase();
    if (state === "completed") break;
    if (state === "failed") throw new Error(`Sarvam batch job failed: ${status.error_message ?? "no reason given"}`);
    if (Date.now() > end) throw new Error("Sarvam batch job took too long");
  }
  const detail = status.job_details?.[0];
  const output = detail?.outputs?.[0]?.file_name;
  if (!output) throw new Error(`Sarvam batch gave no result: ${detail?.error_message ?? detail?.state ?? "unknown"}`);
  const { download_urls } = await api("POST", "/download-files", { job_id, files: [output] });
  const download = await fetch(download_urls[output].file_url, { signal: AbortSignal.timeout(60_000) });
  if (!download.ok) throw new Error(`Sarvam batch download failed (${download.status})`);
  const result = (await download.json()) as any;

  const entries: any[] = result.diarized_transcript?.entries ?? [];
  if (entries.length) return entries.map((e) => `Speaker ${Number(e.speaker_id) + 1 || e.speaker_id}: ${e.transcript}`);
  return result.transcript?.trim() ? [result.transcript.trim()] : [];
}
