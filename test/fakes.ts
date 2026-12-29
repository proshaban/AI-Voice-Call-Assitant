import { createServer, IncomingMessage, Server } from "http";
import type { AddressInfo } from "net";
import { WebSocket, WebSocketServer } from "ws";

/** Local stand-ins for Sarvam and Plivo that speak their documented protocols. */

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ),
  );

const readBody = async (req: IncomingMessage) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
};

export type Reply = {
  text?: string;
  tools?: { name: string; args: object | string }[];
  status?: number;
  delayMs?: number;
};

export class FakeSarvam {
  url = "";
  key = "sarvam-test-key-1234";
  chats: any[] = [];
  replies: Reply[] = [];
  stt: { ws: WebSocket; query: URLSearchParams; audioBytes: number }[] = [];
  tts: { query: URLSearchParams; config: any; texts: string[]; closed: boolean; ws: WebSocket }[] = [];
  /** Bytes of audio per character of text. */
  bytesPerChar = 20;
  private utterance = 0;
  private server: Server;

  constructor() {
    const wss = new WebSocketServer({ noServer: true });
    this.server = createServer((req, res) => void this.http(req, res));
    this.server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      if (req.headers["api-subscription-key"] !== this.key) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      const url = new URL(req.url!, "http://x");
      wss.handleUpgrade(req, socket, head, (ws) =>
        url.pathname === "/speech-to-text-realtime/ws"
          ? this.onStt(ws, url.searchParams)
          : this.onTts(ws, url.searchParams),
      );
    });
  }

  async start() {
    this.url = await listen(this.server);
  }
  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }
  reset() {
    this.chats = [];
    this.replies = [];
    this.stt = [];
    this.tts = [];
    this.bytesPerChar = 20;
  }

  /** The caller says something (or makes a noise, with text null). */
  hear(text: string | null) {
    const { ws } = this.stt.at(-1)!;
    const send = (m: object) => ws.send(JSON.stringify(m));
    const utterance_idx = this.utterance++;
    send({ event: "vad.speech_start", utterance_idx });
    send({ event: "vad.speech_end", utterance_idx });
    if (text !== null) send({ event: "transcript.final", utterance_idx, text });
  }

  private onStt(ws: WebSocket, query: URLSearchParams) {
    const conn = { ws, query, audioBytes: 0 };
    this.stt.push(conn);
    ws.send(JSON.stringify({ event: "session.begin", request_id: "r" }));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.event === "audio_input") conn.audioBytes += Buffer.from(m.audio, "base64").length;
    });
  }

  private onTts(ws: WebSocket, query: URLSearchParams) {
    const conn = { ws, query, config: null as any, texts: [] as string[], closed: false };
    this.tts.push(conn);
    ws.on("close", () => (conn.closed = true));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "config") conn.config = m.data;
      if (m.type === "text") {
        conn.texts.push(m.data.text);
        const audio = Buffer.alloc(m.data.text.length * this.bytesPerChar, 0xff).toString("base64");
        ws.send(JSON.stringify({ type: "audio", data: { content_type: "audio/mulaw", audio } }));
      }
      if (m.type === "flush") ws.send(JSON.stringify({ type: "event", data: { event_type: "final" } }));
    });
  }

  private async http(req: IncomingMessage, res: any) {
    const body = JSON.parse((await readBody(req)) || "{}");
    if (req.headers["api-subscription-key"] !== this.key) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Invalid key" } }));
    }
    if (req.url === "/text-to-speech") {
      res.writeHead(body.speaker === "brandnew_hi_sales" ? 200 : 400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Speaker is not compatible" } }));
    }
    if (!body.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("{}");
    }
    this.chats.push(body);
    const reply = this.replies.shift() ?? { text: "ठीक है, बताइए।" };
    if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
    if (reply.status) {
      res.writeHead(reply.status);
      return res.end("{}");
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: object) => res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
    // Small pieces, also cutting tool arguments in the middle
    for (const part of reply.text?.match(/[\s\S]{1,7}/g) ?? []) chunk({ content: part });
    reply.tools?.forEach((t, index) => {
      const args = typeof t.args === "string" ? t.args : JSON.stringify(t.args);
      chunk({ tool_calls: [{ index, id: `c${this.chats.length}_${index}`, function: { name: t.name, arguments: "" } }] });
      for (const part of args.match(/[\s\S]{1,9}/g) ?? []) {
        chunk({ tool_calls: [{ index, function: { arguments: part } }] });
      }
    });
    res.write(`data: ${JSON.stringify({ choices: [], usage: {} })}\n\n`);
    res.end("data: [DONE]\n\n");
  }
}

export class FakePlivo {
  url = "";
  authId = "MATESTAUTHID";
  authToken = "plivo-test-token-5678";
  hangups: string[] = [];
  private server = createServer((req, res) => {
    const expected = `Basic ${Buffer.from(`${this.authId}:${this.authToken}`).toString("base64")}`;
    if (req.headers.authorization !== expected) return res.writeHead(401).end();
    const call = /\/Call\/([^/]+)\/$/.exec(req.url!);
    if (req.method === "DELETE" && call) {
      this.hangups.push(call[1]);
      return res.writeHead(204).end();
    }
    res.writeHead(200).end("{}");
  });
  async start() {
    this.url = await listen(this.server);
  }
  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }
}
