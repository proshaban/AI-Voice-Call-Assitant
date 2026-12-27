import WebSocket from "ws";
import { sarvamWsBase } from "./config.js";
import type { SarvamSettings } from "./settings.js";

/**
 * Streaming text-to-speech. Sarvam has no "cancel" message, so reset() stops a
 * reply by closing the socket and opening a new one for the next reply.
 */

export type TtsAudio = { codec: "mulaw" | "linear16"; sampleRate: 8000 | 24000 };

export type TtsCallbacks = {
  onAudio: (audio: Buffer) => void;
  onFatal: (err: Error) => void;
};

const MAX_RECONNECTS = 4;
const PING_MS = 20_000; // Sarvam closes a connection that is idle for 60 s
/** Give up on a missing "final" event after this long without audio. */
const STALL_MS = 6_000;

export class SarvamTts {
  private ws: WebSocket | null = null;
  private closed = false;
  private attempts = 0;
  private retry: NodeJS.Timeout | null = null;
  private ping: NodeJS.Timeout | null = null;
  private stall: NodeJS.Timeout | null = null;
  /** Messages of the current reply, kept so they can be sent again after a drop. */
  private reply: object[] = [];
  private sent = 0;
  private flushesPending = 0;
  private textSinceFlush = false;
  private gotAudio = false;
  private everGotAudio = false;
  private waiters: (() => void)[] = [];

  constructor(
    private readonly apiKey: string,
    private readonly settings: SarvamSettings["tts"],
    private readonly audio: TtsAudio,
    private readonly cb: TtsCallbacks,
  ) {}

  /** Speech is still being made (it may have more to play than what has arrived). */
  get busy(): boolean {
    return this.flushesPending > 0 || this.textSinceFlush;
  }

  connect(): void {
    if (this.closed) return;
    const s = this.settings;
    const query = new URLSearchParams({ model: s.model, send_completion_event: "true" });
    const ws = new WebSocket(`${sarvamWsBase()}/text-to-speech/ws?${query}`, {
      headers: { "Api-Subscription-Key": this.apiKey },
      handshakeTimeout: 8000,
    });
    this.ws = ws;

    ws.on("open", () => {
      if (this.ws !== ws) return;
      ws.send(
        JSON.stringify({
          type: "config",
          data: {
            language_code: s.languageCode,
            speaker: s.speaker,
            pace: s.pace,
            pitch: s.pitch,
            loudness: s.loudness,
            temperature: s.temperature,
            min_buffer_size: s.minBufferSize,
            max_chunk_length: s.maxChunkLength,
            enable_preprocessing: s.enablePreprocessing,
            output_audio_codec: this.audio.codec,
            speech_sample_rate: this.audio.sampleRate,
          },
        }),
      );
      this.pump();
      this.ping = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
      }, PING_MS);
    });
    ws.on("message", (raw) => {
      if (this.ws === ws && !this.closed) this.onMessage(raw.toString());
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      if (this.ws !== ws) return;
      const status = res.statusCode ?? 0;
      if (status >= 400 && status < 500 && status !== 429) {
        this.fail(new Error(`Sarvam text-to-speech refused the connection (${status})`));
      } else {
        this.dropped(ws);
      }
    });
    ws.on("error", () => this.dropped(ws));
    ws.on("close", () => this.dropped(ws));
  }

  speak(text: string): void {
    if (this.closed) return;
    if (!this.busy) this.startReply();
    this.textSinceFlush = true;
    this.reply.push({ type: "text", data: { text } });
    this.pump();
  }

  /** Says whatever is still waiting in Sarvam's buffer. Call at the end of a reply. */
  flush(): void {
    if (this.closed || !this.textSinceFlush) return;
    this.textSinceFlush = false;
    this.flushesPending++;
    this.reply.push({ type: "flush" });
    this.pump();
    this.watch();
  }

  /** Drops the current reply at once. */
  reset(): void {
    if (this.closed) return;
    const used = this.busy || this.sent > 0;
    this.finishReply();
    this.startReply();
    if (!used) return;
    this.dropSocket();
    this.attempts = 0;
    if (this.retry) clearTimeout(this.retry);
    this.connect();
  }

  /** Resolves once all audio of the current reply has arrived. */
  idle(): Promise<void> {
    if (!this.busy || this.closed) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.dropSocket();
    this.finishReply();
  }

  private startReply(): void {
    this.reply = [];
    this.sent = 0;
    this.gotAudio = false;
  }

  private finishReply(): void {
    this.flushesPending = 0;
    this.textSinceFlush = false;
    if (this.stall) clearTimeout(this.stall);
    this.stall = null;
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  private pump(): void {
    while (this.ws?.readyState === WebSocket.OPEN && this.sent < this.reply.length) {
      this.ws.send(JSON.stringify(this.reply[this.sent++]));
    }
  }

  private watch(): void {
    if (this.stall) clearTimeout(this.stall);
    this.stall = null;
    if (!this.flushesPending) return;
    this.stall = setTimeout(() => {
      console.error("[tts] No audio for a while, treating the reply as finished");
      this.finishReply();
    }, STALL_MS);
  }

  private onMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === "audio" && msg.data?.audio) {
      this.attempts = 0;
      this.gotAudio = true;
      this.everGotAudio = true;
      this.watch();
      this.cb.onAudio(stripWavHeader(Buffer.from(msg.data.audio, "base64")));
    } else if (msg.type === "event" && msg.data?.event_type === "final") {
      this.flushesPending = Math.max(0, this.flushesPending - 1);
      this.watch();
      if (!this.busy) this.finishReply();
    } else if (msg.type === "error") {
      const code = Number(msg.data?.code ?? 0);
      const err = new Error(`Sarvam text-to-speech: ${msg.data?.message} (${code})`);
      // Refused before it ever spoke: the settings are wrong and will stay wrong.
      if (!this.everGotAudio && (code === 400 || code === 403 || code === 422)) this.fail(err);
      else {
        console.error("[tts]", err.message);
        if (code !== 408 && !this.textSinceFlush) this.finishReply();
      }
    }
  }

  private dropped(ws: WebSocket): void {
    if (this.closed || this.ws !== ws) return;
    this.dropSocket();
    if (++this.attempts > MAX_RECONNECTS) {
      this.fail(new Error("Sarvam text-to-speech connection was lost"));
      return;
    }
    if (this.gotAudio) {
      // Part of the reply was heard. Saying it all again would be worse than a short cut.
      this.reply = this.reply.slice(this.sent);
      this.sent = 0;
      this.flushesPending = this.reply.filter((m: any) => m.type === "flush").length;
      if (!this.busy) this.finishReply();
    } else {
      this.sent = 0;
    }
    this.watch();
    this.retry = setTimeout(() => this.connect(), Math.min(200 * 2 ** (this.attempts - 1), 2000));
  }

  private dropSocket(): void {
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    ws.on("error", () => {}); // closing before the handshake ends raises one
    ws.close();
  }

  private fail(err: Error): void {
    if (this.closed) return;
    this.close();
    this.cb.onFatal(err);
  }
}

function stripWavHeader(audio: Buffer): Buffer {
  if (audio.length < 44 || audio.toString("latin1", 0, 4) !== "RIFF") return audio;
  const data = audio.indexOf("data", 12, "latin1");
  return data < 0 ? audio : audio.subarray(data + 8);
}
