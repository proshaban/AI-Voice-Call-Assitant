import type WebSocket from "ws";
import { prisma } from "./prisma.js";
import { startLiveSession, LiveTurn, LiveSessionHandle } from "./gemini.js";
import { buildCallTools, CallToolsState } from "./patient-tools.js";
import { buildInboundPrompt } from "./prompt.js";

/**
 * Local browser test session (ported from TSK Backend's monitor stream):
 * browser mic ↔ Gemini Live with the SAME prompt and tools as a real call —
 * no Vobiz/Twilio, no public URL needed. Audio protocol with the browser:
 *   browser → server: binary PCM16 @ 16kHz frames
 *   server → browser: binary PCM16 @ 24kHz frames + JSON events
 *     { type: "ready" | "interrupted" | "closed" | "error", ... }
 *     { type: "transcript", role: "user" | "model", text }
 * The patient's booking really is written to Postgres, so this tests the
 * full book_appointment loop end-to-end.
 */
export async function handleMonitorStream(
  ws: WebSocket,
  patientId: string,
  knownOverride?: boolean,
) {
  function sendJson(obj: object) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  }

  const patient = await prisma.patient.findUnique({ where: { id: patientId } });
  if (!patient) {
    sendJson({ type: "error", message: `Patient ${patientId} not found` });
    ws.close();
    return;
  }

  // knownOverride lets the test page force either branch (new caller vs.
  // returning/follow-up) regardless of whether this patient actually has a
  // booking on file yet — useful for testing the follow-up flow on a
  // freshly-created "first time caller" test patient.
  const isKnown = knownOverride ?? Boolean(patient.treatment);

  const systemPrompt = buildInboundPrompt({
    id: patient.id,
    name: patient.name,
    phone: patient.phone,
    treatment: patient.treatment,
    type: patient.type,
    nextDate: patient.nextDate,
    doctor: patient.doctor,
    isKnown,
  });

  let liveSession: LiveSessionHandle | null = null;
  let toolState: CallToolsState | null = null;
  const transcript: LiveTurn[] = [];
  let finished = false;

  // hangup_call in a test session just ends the browser session (small delay
  // so the goodbye audio finishes streaming to the browser first).
  function onHangupRequested() {
    setTimeout(() => finalize(), 2000);
  }

  const { tools, state } = buildCallTools({ patientId, onHangupRequested });
  toolState = state;

  try {
    liveSession = await startLiveSession(
      systemPrompt,
      {
        onAudio: (pcm24kBase64) => {
          if (ws.readyState === ws.OPEN) ws.send(Buffer.from(pcm24kBase64, "base64"));
        },
        onInterrupted: () => sendJson({ type: "interrupted" }),
        onTranscriptTurn: (turn) => {
          transcript.push(turn);
          sendJson({ type: "transcript", role: turn.role, text: turn.text });
        },
        onClose: () => finalize(),
        onError: (err) => {
          console.error("[monitor] Gemini Live error:", err);
          sendJson({ type: "error", message: (err as Error)?.message ?? "Gemini error" });
        },
      },
      tools,
    );
  } catch (err) {
    console.error("[monitor] Failed to start Gemini session:", err);
    sendJson({ type: "error", message: (err as Error).message });
    ws.close();
    return;
  }

  console.log(
    `[monitor] Test session started — patient ${patientId} (${patient.phone}), scenario: ${isKnown ? "follow-up" : "new"}`,
  );
  sendJson({
    type: "ready",
    patient: { name: patient.name, phone: patient.phone },
    scenario: isKnown ? "followup" : "new",
  });
  // Kick off the conversation — the agent speaks first, like on a real call.
  liveSession.sendText("The call just connected. Begin the conversation now.");

  ws.on("message", (raw, isBinary) => {
    if (!isBinary || !liveSession) return;
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    liveSession.sendAudioChunk(buf.toString("base64"));
  });

  ws.on("close", () => finalize());

  async function finalize() {
    if (finished) return;
    finished = true;

    liveSession?.close();
    sendJson({ type: "closed" });
    if (ws.readyState === ws.OPEN) ws.close();

    console.log(
      toolState?.bookingSaved
        ? `[monitor] Test call for patient ${patientId} saved by the agent`
        : `[monitor] Test call for patient ${patientId} ended without a booking`,
    );
  }
}
