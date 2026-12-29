import type WebSocket from "ws";
import type { BrowserCall } from "./callRegistry.js";
import { buildCallTools } from "./patient-tools.js";
import { SarvamSession } from "./sarvam/session.js";

/**
 * Browser test call: the same prompt, settings and tools as a phone call, so
 * bookings really are saved. It leaves no record in `calls` and no summary. Audio protocol:
 *   browser → server: binary PCM16 @ 16 kHz
 *   server → browser: binary PCM16 @ 24 kHz, plus JSON events
 *     { type: "ready" | "transcript" | "interrupted" | "closed" | "error", ... }
 */
export function handleMonitorStream(ws: WebSocket, call: BrowserCall) {
  let finished = false;
  let oddByte: Buffer = Buffer.alloc(0);

  const sendJson = (message: object) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };

  const { tools } = buildCallTools({
    call: call.ai,
    callId: null,
    onHangupRequested: () => {
      void (async () => {
        await session.allAudioSent();
        setTimeout(finish, session.playbackLeftMs() + 500);
      })();
    },
  });

  const session = new SarvamSession({
    apiKey: call.ai.apiKey,
    settings: call.ai.settings,
    systemPrompt: call.ai.systemPrompt,
    input: { encoding: "linear16", sampleRate: 16000 },
    output: { codec: "linear16", sampleRate: 24000 },
    tools,
    callbacks: {
      onAudio: (audio) => {
        // Keep 16-bit samples whole, however Sarvam cuts its chunks.
        const all = oddByte.length ? Buffer.concat([oddByte, audio]) : audio;
        const even = all.length - (all.length % 2);
        oddByte = Buffer.from(all.subarray(even));
        if (even && ws.readyState === ws.OPEN) ws.send(all.subarray(0, even));
      },
      onInterrupted: () => {
        oddByte = Buffer.alloc(0);
        sendJson({ type: "interrupted" });
      },
      onTurn: (turn) => sendJson({ type: "transcript", role: turn.role, text: turn.text }),
      onFatal: (err) => {
        console.error("[test-call]", err.message);
        sendJson({ type: "error", message: err.message });
        finish();
      },
    },
  });

  function finish() {
    if (finished) return;
    finished = true;
    session.close();
    sendJson({ type: "closed" });
    if (ws.readyState === ws.OPEN) ws.close();
  }

  ws.on("message", (raw, isBinary) => {
    if (isBinary) session.sendAudio(Buffer.from(raw as Buffer));
  });
  ws.on("close", finish);
  ws.on("error", (err) => console.error("[test-call] Stream error:", err.message));

  sendJson({ type: "ready", ...call.info });
  session.start();
}
