import "dotenv/config";
import { createServer } from "http";
import { WebSocket, WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { ensureAdmin } from "./lib/auth.js";
import { closeOrphanedCalls } from "./lib/callRecords.js";
import { takeCall } from "./lib/callRegistry.js";
import { handleMediaStream } from "./lib/callSession.js";
import { startDialer } from "./lib/dialer.js";
import { handleAgentSocket } from "./lib/memberCalls.js";
import { handleMonitorStream } from "./lib/monitorSession.js";
import { startPostCall } from "./lib/postCall.js";

await ensureAdmin();
await closeOrphanedCalls();

const port = parseInt(process.env.PORT || "3000", 10);
const server = createServer(createApp());

// Call audio over a WebSocket, each opened with a one-time token:
//   /api/calls/stream  — Plivo media stream (real phone calls)
//   /api/calls/monitor — browser test calls
//   /api/calls/agent   — a team member's portal, for calls in the browser
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

function opener(path: string, token: string | null): ((ws: WebSocket) => void) | null {
  if (path === "/api/calls/stream") {
    const call = takeCall(token, "phone");
    return call && ((ws) => handleMediaStream(ws, call));
  }
  if (path === "/api/calls/monitor") {
    const call = takeCall(token, "browser");
    return call && ((ws) => handleMonitorStream(ws, call));
  }
  if (path === "/api/calls/agent") {
    const agent = takeCall(token, "agent");
    return agent && ((ws) => handleAgentSocket(ws, agent.userId));
  }
  return null;
}

server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => {}); // a reset while refusing must not crash the server
  const url = new URL(req.url || "/", "http://localhost");
  const open = opener(url.pathname, url.searchParams.get("token"));
  if (!open) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req, socket, head, open);
});

server.listen(port, () => {
  console.log(`> Listening on http://localhost:${port}`);
  console.log(`> Local test page: http://localhost:${port}/test.html`);
  startDialer();
  void startPostCall();
});
