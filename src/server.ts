import "dotenv/config";
import { createServer } from "http";
import { parse } from "url";
import { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { handleMediaStream } from "./lib/callSession.js";
import { handleMonitorStream } from "./lib/monitorSession.js";

const port = parseInt(process.env.PORT || "3000", 10);

const app = createApp();
const server = createServer(app);

// Express handles all normal HTTP routes. Two paths need a persistent
// WebSocket, so we intercept the "upgrade" event ourselves:
//   /api/calls/stream  — Vobiz/Twilio media stream (real phone calls)
//   /api/calls/monitor — browser mic test sessions (local testing, ?patientId=)
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const { pathname, query } = parse(req.url || "", true);

  if (pathname === "/api/calls/stream") {
    wss.handleUpgrade(req, socket, head, (ws) => {
      console.log("[server] Media stream connected");
      handleMediaStream(ws);
    });
  } else if (pathname === "/api/calls/monitor") {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const patientId = typeof query.patientId === "string" ? query.patientId : "";
      if (!patientId) {
        ws.send(JSON.stringify({ type: "error", message: "patientId query param required" }));
        ws.close();
        return;
      }
      // ?known=true forces the "returning patient" prompt branch, ?known=false
      // forces "new caller" — omit to auto-detect from the patient's record.
      const knownOverride =
        query.known === "true" ? true : query.known === "false" ? false : undefined;
      handleMonitorStream(ws, patientId, knownOverride);
    });
  } else {
    socket.destroy();
  }
});

server.listen(port, () => {
  console.log(`> Listening on http://localhost:${port}`);
  console.log(`> Local test page: http://localhost:${port}/test.html`);
});
