import WebSocket from "ws";
import { sarvamWsBase } from "./config.js";
import type { SarvamSettings } from "./settings.js";

/** Realtime speech-to-text: one WebSocket per call, reconnecting when it drops. */

export type SttCallbacks = {
  onSpeechStart: () => void;
  onSpeechEnd: () => void;
  onFinal: (text: string) => void;
  /** The connection can't be used or restored. */
  onFatal: (err: Error) => void;
};

export type SttAudio = { encoding: "mulaw" | "linear16"; sampleRate: 8000 | 16000 };

const MAX_RECONNECTS = 5;
/** Audio kept while (re)connecting; older audio is dropped. */
const MAX_BUFFERED_SECONDS = 3;

export class SarvamStt {
  private ws: WebSocket | null = null;
  private ready = false;
  private closed = false;
  private attempts = 0;
  private retry: NodeJS.Timeout | null = null;
  private buffered: Buffer[] = [];
  private bufferedBytes = 0;
  private readonly maxBuffered: number;

  constructor(
    private readonly apiKey: string,
    private readonly settings: SarvamSettings["stt"],
    private readonly audio: SttAudio,
    private readonly cb: SttCallbacks,
  ) {
    const bytesPerSample = audio.encoding === "mulaw" ? 1 : 2;
    this.maxBuffered = audio.sampleRate * bytesPerSample * MAX_BUFFERED_SECONDS;
  }

  connect(): void {
    if (this.closed) return;
    const s = this.settings;
    const query = new URLSearchParams({
      model: s.model,
      language_code: s.languageCode,
      mode: s.mode,
      stream_type: s.streamType,
      endpointing: "vad",
      encoding: this.audio.encoding,
      sample_rate: String(this.audio.sampleRate),
      threshold: String(s.threshold),
      prefix_padding_ms: String(s.prefixPaddingMs),
      silence_duration_ms: String(s.silenceDurationMs),
      min_speech_duration_ms: String(s.minSpeechDurationMs),
    });
    if (s.prompt) query.set("prompt", s.prompt);
    if (s.keyterms.length) query.set("keyterms", JSON.stringify(s.keyterms));

    const ws = new WebSocket(`${sarvamWsBase()}/speech-to-text-realtime/ws?${query}`, {
      headers: { "Api-Subscription-Key": this.apiKey },
      handshakeTimeout: 8000,
    });
    this.ws = ws;

    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.ready = true;
      for (const chunk of this.buffered) this.send(chunk);
      this.buffered = [];
      this.bufferedBytes = 0;
    });
    ws.on("message", (raw) => {
      if (this.ws === ws && !this.closed) this.onMessage(raw.toString());
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      if (this.ws !== ws) return;
      const status = res.statusCode ?? 0;
      if (status >= 400 && status < 500 && status !== 429) {
        this.fail(new Error(`Sarvam speech-to-text refused the connection (${status})`));
      } else {
        this.dropped(ws);
      }
    });
    ws.on("error", () => this.dropped(ws));
    ws.on("close", () => this.dropped(ws));
  }

  sendAudio(chunk: Buffer): void {
    if (this.closed) return;
    if (this.ready) return this.send(chunk);
    this.buffered.push(chunk);
    this.bufferedBytes += chunk.length;
    while (this.bufferedBytes > this.maxBuffered) {
      this.bufferedBytes -= this.buffered.shift()!.length;
    }
  }

  close(): void {
    this.closed = true;
    this.ready = false;
    if (this.retry) clearTimeout(this.retry);
    this.ws?.close();
    this.ws = null;
  }

  private send(chunk: Buffer): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ event: "audio_input", audio: chunk.toString("base64") }));
  }

  private onMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.event) {
      case "session.begin":
        this.attempts = 0;
        break;
      case "vad.speech_start":
        this.cb.onSpeechStart();
        break;
      case "vad.speech_end":
        this.cb.onSpeechEnd();
        break;
      case "transcript.final":
        this.cb.onFinal(String(msg.text ?? ""));
        break;
      case "error": {
        const err = new Error(`Sarvam speech-to-text: ${msg.message} (${msg.code})`);
        const status = Number(msg.status_code ?? 0);
        // A bad setting or key fails the same way again; anything else may pass on a retry.
        if (msg.is_fatal && status >= 400 && status < 500 && status !== 429) this.fail(err);
        else console.error("[stt]", err.message);
        break;
      }
    }
  }

  private dropped(ws: WebSocket): void {
    if (this.closed || this.ws !== ws) return;
    this.ws = null;
    this.ready = false;
    if (++this.attempts > MAX_RECONNECTS) {
      this.fail(new Error("Sarvam speech-to-text connection was lost"));
      return;
    }
    this.retry = setTimeout(() => this.connect(), Math.min(200 * 2 ** (this.attempts - 1), 2000));
  }

  private fail(err: Error): void {
    if (this.closed) return;
    this.close();
    this.cb.onFatal(err);
  }
}
