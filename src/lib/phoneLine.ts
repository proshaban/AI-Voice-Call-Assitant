import type WebSocket from "ws";
import { RING_TONE } from "./audio.js";

/**
 * Plivo's media stream of one call: mulaw 8 kHz both ways. Whoever talks on it,
 * the AI or a team member, takes it over by setting onAudio and onGone.
 */

/** Plivo advises at most 16 KB of base64 per message. */
const MAX_AUDIO_BYTES = 8000;
/** More than this waiting means a slow network: live speech is dropped, not delayed. */
const BACKLOG_BYTES = 64 * 1024;

export class PhoneLine {
  onAudio: (mulaw: Buffer) => void = () => {};
  /** The caller hung up, or the stream broke. Called once. */
  onGone: () => void = () => {};
  /** Set once the caller is gone. */
  gone = false;

  private streamId = "";
  private checkpoints = new Map<string, () => void>();
  private toneTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly ws: WebSocket,
    onStart: (plivoUuid: string | undefined) => void,
  ) {
    ws.on("message", (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      switch (msg.event) {
        case "start":
          if (this.streamId || this.gone || !msg.start?.streamId) return;
          this.streamId = msg.start.streamId;
          return onStart(msg.start.callId);
        case "media":
          if (msg.media?.payload) this.onAudio(Buffer.from(msg.media.payload, "base64"));
          return;
        case "playedStream":
          return this.checkpoints.get(msg.name)?.();
        case "stop":
          return this.end();
      }
    });
    ws.on("close", () => this.end());
    ws.on("error", (err) => console.error("[line] Stream error:", err.message));
  }

  play(mulaw: Buffer, live = false): void {
    if (live && this.ws.bufferedAmount > BACKLOG_BYTES) return;
    for (let i = 0; i < mulaw.length; i += MAX_AUDIO_BYTES) {
      const payload = mulaw.subarray(i, i + MAX_AUDIO_BYTES).toString("base64");
      this.send({ event: "playAudio", media: { contentType: "audio/x-mulaw", sampleRate: 8000, payload } });
    }
  }

  /** Drops audio that hasn't played yet. */
  clear(): void {
    this.send({ event: "clearAudio", streamId: this.streamId });
  }

  /** Resolves when everything sent so far has been played. */
  played(name: string): Promise<void> {
    return new Promise((resolve) => {
      this.checkpoints.set(name, resolve);
      this.send({ event: "checkpoint", streamId: this.streamId, name });
    });
  }

  startRinging(): void {
    if (this.toneTimer) return;
    this.play(RING_TONE);
    this.toneTimer = setInterval(() => this.play(RING_TONE), RING_TONE.length / 8);
  }

  stopRinging(): void {
    if (!this.toneTimer) return;
    clearInterval(this.toneTimer);
    this.toneTimer = null;
    this.clear();
  }

  close(): void {
    this.end();
    if (this.ws.readyState === this.ws.OPEN) this.ws.close();
  }

  private end(): void {
    if (this.gone) return;
    this.gone = true;
    if (this.toneTimer) clearInterval(this.toneTimer);
    this.onGone();
  }

  private send(message: object): void {
    if (this.ws.readyState === this.ws.OPEN && this.streamId) this.ws.send(JSON.stringify(message));
  }
}
