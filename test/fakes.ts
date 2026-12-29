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
  /** Requests for the notes after a call, and the answers to give (then a default one). */
  notes: any[] = [];
  noteReplies: string[] = [];
  /** Batch transcription: what was uploaded, and what to answer. */
  uploads: { headers: IncomingMessage["headers"]; bytes: number }[] = [];
  spokenLines = [
    { transcript: "नमस्ते, मैं clinic से बोल रही हूँ।", speaker_id: "0" },
    { transcript: "जी, दवाई से आराम है।", speaker_id: "1" },
  ];
  private polls = 0;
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

  private batch(req: IncomingMessage, res: any, body: any) {
    const json = (o: object, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(o));
    };
    const path = req.url!.replace("/speech-to-text/job/v1", "");
    if (path === "") return json({ job_id: "j1", job_state: "Accepted" }, 202);
    if (path === "/upload-files") return json({ upload_urls: { [body.files[0]]: { file_url: `${this.url}/blob/in` } } });
    if (path === "/j1/start") return json({ job_state: "Pending" });
    if (path === "/j1/status") {
      if (++this.polls % 2) return json({ job_state: "Running" });
      return json({ job_state: "Completed", job_details: [{ state: "Success", outputs: [{ file_name: "0.json" }] }] });
    }
    if (path === "/download-files") return json({ download_urls: { "0.json": { file_url: `${this.url}/blob/out` } } });
    json({}, 404);
  }

  private async http(req: IncomingMessage, res: any) {
    if (req.url === "/blob/in" && req.method === "PUT") {
      this.uploads.push({ headers: req.headers, bytes: (await readBody(req)).length });
      return res.writeHead(201).end();
    }
    if (req.url === "/blob/out") {
      return res.writeHead(200).end(JSON.stringify({ transcript: "x", diarized_transcript: { entries: this.spokenLines } }));
    }
    const body = JSON.parse((await readBody(req)) || "{}");
    if (req.headers["api-subscription-key"] !== this.key) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Invalid key" } }));
    }
    if (req.url!.startsWith("/speech-to-text/job/v1")) return this.batch(req, res, body);
    if (req.url === "/text-to-speech") {
      res.writeHead(body.speaker === "brandnew_hi_sales" ? 200 : 400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Speaker is not compatible" } }));
    }
    if (!body.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("{}");
    }
    if (!body.tools) {
      this.notes.push(body);
      const content =
        this.noteReplies.shift() ??
        `Here it is: ${JSON.stringify({ title: "Visit booked", details: "The caller asked for a visit.", quality: "good", qualityReason: "Got a slot." })}`;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`);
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
  /** Calls placed through the API. */
  placed: any[] = [];
  /** Call ids being recorded, with the callback address. */
  recorded: { uuid: string; callback: string }[] = [];
  refuseCalls = false;
  private server = createServer(async (req, res) => {
    const text = await readBody(req);
    const json = (o: object, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(o));
    };
    if (req.url === "/recordings/call.mp3") {
      res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": 9 });
      return res.end("mp3-bytes");
    }
    const expected = `Basic ${Buffer.from(`${this.authId}:${this.authToken}`).toString("base64")}`;
    if (req.headers.authorization !== expected) return res.writeHead(401).end();
    const path = req.url!.replace(`/v1/Account/${this.authId}/`, "");
    const call = /^(?:Call|Request)\/([^/]+)\/$/.exec(path);
    if (req.method === "DELETE" && call) {
      this.hangups.push(call[1]);
      return res.writeHead(204).end();
    }
    if (req.method === "POST" && path === "Call/") {
      if (this.refuseCalls) return json({ error: "insufficient balance" }, 400);
      this.placed.push(JSON.parse(text));
      return json({ message: "call fired", request_uuid: `req-${this.placed.length}` }, 201);
    }
    const record = /^Call\/([^/]+)\/Record\/$/.exec(path);
    if (req.method === "POST" && record) {
      this.recorded.push({ uuid: record[1], callback: JSON.parse(text).callback_url });
      return json({ message: "call recording started" }, 202);
    }
    if (path.startsWith("Recording/")) return json({ objects: [] });
    json({});
  });
  async start() {
    this.url = await listen(this.server);
  }
  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }
}
