import "dotenv/config";
import { createServer } from "http";
import { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { assertAdminConfig } from "./lib/adminAuth.js";
import { takeCall } from "./lib/callRegistry.js";
import { handleMediaStream } from "./lib/callSession.js";
import { handleMonitorStream } from "./lib/monitorSession.js";

assertAdminConfig();

const port = parseInt(process.env.PORT || "3000", 10);
const server = createServer(createApp());

// Two paths carry call audio over a WebSocket, each opened with a one-time token:
//   /api/calls/stream  — Plivo media stream (real phone calls)
//   /api/calls/monitor — browser test calls
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => {}); // a reset while refusing must not crash the server
  const url = new URL(req.url || "/", "http://localhost");
  const token = url.searchParams.get("token");
  const phone = url.pathname === "/api/calls/stream";
  const browser = url.pathname === "/api/calls/monitor";
  const call = phone || browser ? takeCall(token, phone ? "phone" : "browser") : null;
  if (!call) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) =>
    phone ? handleMediaStream(ws, call) : handleMonitorStream(ws, call),
  );
});

server.listen(port, () => {
  console.log(`> Listening on http://localhost:${port}`);
  console.log(`> Local test page: http://localhost:${port}/test.html`);
});
