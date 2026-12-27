import type WebSocket from "ws";
import type { PreparedCall } from "./callRegistry.js";
import { buildCallTools } from "./patient-tools.js";
import { hangupCall } from "./plivo.js";
import { SarvamSession } from "./sarvam/session.js";

/** One phone call: Plivo's media stream ↔ a Sarvam session. Both use mulaw 8 kHz. */

/** After the caller hangs up, how long the agent has to save an agreed booking. */
const SAVE_GRACE_MS = 10_000;
/** Plivo advises at most 16 KB of base64 per message. */
const MAX_AUDIO_BYTES = 8000;
const GOODBYE = "goodbye";

const CALLER_GONE =
  "(The call was cut and the caller can no longer hear you. If you had clearly agreed on an appointment that is not saved yet, call book_appointment now. Otherwise do nothing. Do not say anything.)";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function handleMediaStream(ws: WebSocket, call: PreparedCall) {
  const { patientId } = call;
  const callUuid = call.callUuid ?? "";
  let streamId = "";
  let session: SarvamSession | null = null;
  let userSpoke = false;
  let agentEnding = false;
  let finished = false;
  let onGoodbyePlayed: () => void = () => {};

  const send = (message: object) => {
    if (ws.readyState === ws.OPEN && streamId) ws.send(JSON.stringify(message));
  };

  const { tools, state } = buildCallTools({ patientId, onHangupRequested: () => void sayGoodbye() });

  // The agent called hangup_call: let the goodbye play to the end, then hang up.
  async function sayGoodbye() {
    if (agentEnding || !session) return;
    agentEnding = true;
    await Promise.race([session.allAudioSent(), sleep(15_000)]);
    const played = new Promise<void>((resolve) => (onGoodbyePlayed = resolve));
    send({ event: "checkpoint", streamId, name: GOODBYE });
    await Promise.race([played, sleep(session.playbackLeftMs() + 1500)]);
    await finish();
  }

  async function onCallerGone() {
    if (finished || agentEnding || !session) return finish();
    agentEnding = true;
    if (userSpoke && !state.bookingSaved) {
      await Promise.race([session.finishSilently(CALLER_GONE), sleep(SAVE_GRACE_MS)]);
    }
    await finish();
  }

  async function finish() {
    if (finished) return;
    finished = true;
    session?.close();
    if (ws.readyState === ws.OPEN) ws.close();
    // keepCallAlive="true": closing the stream alone would leave the caller in silence.
    if (callUuid) {
      await hangupCall(callUuid).catch((err) => console.error("[call]", (err as Error).message));
    }
    console.log(`[call] ${callUuid} ended — ${state.bookingSaved ? "booking saved" : "no booking"}`);
  }

  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    switch (msg.event) {
      case "start": {
        if (session || finished) return;
        streamId = msg.start?.streamId ?? "";
        if (!streamId || (msg.start?.callId && msg.start.callId !== callUuid)) {
          console.error(`[call] Stream does not belong to call ${callUuid}`);
          void finish();
          return;
        }
        console.log(`[call] ${callUuid} started`);
        session = new SarvamSession({
          apiKey: call.sarvamApiKey,
          settings: call.settings,
          systemPrompt: call.systemPrompt,
          input: { encoding: "mulaw", sampleRate: 8000 },
          output: { codec: "mulaw", sampleRate: 8000 },
          tools,
          callbacks: {
            onAudio: (audio) => {
              for (let i = 0; i < audio.length; i += MAX_AUDIO_BYTES) {
                const payload = audio.subarray(i, i + MAX_AUDIO_BYTES).toString("base64");
                send({
                  event: "playAudio",
                  media: { contentType: "audio/x-mulaw", sampleRate: 8000, payload },
                });
              }
            },
            onInterrupted: () => send({ event: "clearAudio", streamId }),
            onTurn: (turn) => {
              if (turn.role === "user") userSpoke = true;
            },
            onFatal: (err) => {
              console.error(`[call] ${callUuid}:`, err.message);
              void finish();
            },
          },
        });
        session.start();
        break;
      }
      case "media":
        if (msg.media?.payload) session?.sendAudio(Buffer.from(msg.media.payload, "base64"));
        break;
      case "playedStream":
        if (msg.name === GOODBYE) onGoodbyePlayed();
        break;
      case "stop":
        void onCallerGone();
        break;
    }
  });

  ws.on("close", () => void onCallerGone());
  ws.on("error", (err) => console.error("[call] Stream error:", err.message));
}
