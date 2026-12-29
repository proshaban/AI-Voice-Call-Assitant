import type { SarvamSettings } from "./settings.js";
import { ChatMessage, streamChat, ToolCall, ToolDeclaration } from "./llm.js";
import { SarvamStt, SttAudio } from "./stt.js";
import { SarvamTts, TtsAudio } from "./tts.js";
import { SentenceSplitter, toSpeech } from "./text.js";

/**
 * One voice conversation on Sarvam: speech-to-text → chat model → text-to-speech.
 *
 * - Each reply is one "run". Runs never overlap: a new one waits for the old one
 *   to stop, so a tool call that has started always finishes and is recorded.
 * - When the caller talks over the agent, playback stops at once and the
 *   history keeps only the part of the reply that was heard.
 */

export type Turn = { role: "user" | "model"; text: string };

export type Tool = {
  declaration: ToolDeclaration;
  handler: (args: Record<string, any>) => Promise<Record<string, unknown>>;
  /** A successful call ends the conversation: nothing more is said or heard. */
  endsCall?: boolean;
};

export type SessionCallbacks = {
  onAudio: (audio: Buffer) => void;
  /** The caller spoke over the agent: drop audio that hasn't played yet. */
  onInterrupted: () => void;
  onTurn: (turn: Turn) => void;
  /** The session can't go on. It is already closed. */
  onFatal: (err: Error) => void;
};

export type SessionOptions = {
  apiKey: string;
  settings: SarvamSettings;
  systemPrompt: string;
  input: SttAudio;
  output: TtsAudio;
  tools: Tool[];
  callbacks: SessionCallbacks;
};

const OPENING = "(The call has just connected. Greet the caller now.)";
const RESUME =
  "(You stopped because of a sound on the line, but the caller said nothing clear. Briefly pick up where you left off.)";
const FALLBACK = "माफ़ कीजिए, आवाज़ साफ़ नहीं आई। एक बार फिर बोलिए?";
const GOODBYE = "धन्यवाद, नमस्ते।";

/** After speech ends, how long a transcript may take before the sound counts as noise. */
const NOISE_MS = 2500;
const MAX_TOOL_ROUNDS = 6;
const MAX_FAILED_RUNS = 3;

type AssistantMessage = Extract<ChatMessage, { role: "assistant" }>;

export class SarvamSession {
  private readonly stt: SarvamStt;
  private readonly tts: SarvamTts;
  private readonly bytesPerMs: number;
  private readonly history: ChatMessage[] = [];
  private pending: string[] = [];

  private run: AbortController | null = null;
  private lastRun: Promise<void> = Promise.resolve();
  private failedRuns = 0;

  private muted = false;
  private ending = false;
  private closed = false;

  /** A reply was cut off by speech that has no transcript yet. */
  private cutOff = false;
  private noiseTimer: NodeJS.Timeout | null = null;

  // Playback of the current reply. Audio arrives faster than it plays.
  private playStart = 0;
  private playEnd = 0;
  private spoken: AssistantMessage[] = [];

  constructor(private readonly opts: SessionOptions) {
    const { apiKey, settings, input, output } = opts;
    this.bytesPerMs = (output.sampleRate * (output.codec === "mulaw" ? 1 : 2)) / 1000;
    this.stt = new SarvamStt(apiKey, settings.stt, input, {
      onSpeechStart: () => this.onSpeechStart(),
      onSpeechEnd: () => this.onSpeechEnd(),
      onFinal: (text) => this.onUserText(text),
      onFatal: (err) => this.fail(err),
    });
    this.tts = new SarvamTts(apiKey, settings.tts, output, {
      onAudio: (audio) => this.onSpeechAudio(audio),
      onFatal: (err) => this.fail(err),
    });
  }

  start(): void {
    this.stt.connect();
    this.tts.connect();
    this.respondTo(OPENING);
  }

  sendAudio(audio: Buffer): void {
    if (!this.ending) this.stt.sendAudio(audio);
  }

  /** A private note the agent reacts to, unless someone is speaking right now. */
  note(text: string): boolean {
    if (this.closed || this.ending || this.muted || this.run || this.tts.busy || this.playbackLeftMs() > 0) return false;
    this.respondTo(text);
    return true;
  }

  /** The caller is gone. Lets the model use its tools once more, without speaking. */
  async finishSilently(note: string): Promise<void> {
    if (this.closed || this.ending) return this.lastRun;
    this.muted = true;
    this.stt.close();
    this.clearNoiseTimer();
    this.stopSpeaking();
    this.respondTo(note);
    await this.lastRun;
  }

  /** Resolves when everything the agent has to say was handed to onAudio. */
  async allAudioSent(): Promise<void> {
    await this.lastRun;
    await this.tts.idle();
  }

  /** How long the audio handed over so far still needs to play. */
  playbackLeftMs(): number {
    return Math.max(0, this.playEnd - Date.now());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearNoiseTimer();
    this.run?.abort();
    this.stt.close();
    this.tts.close();
  }

  // ── What the caller does ────────────────────────────────────────────────

  private onSpeechStart(): void {
    if (this.closed || this.ending) return;
    this.clearNoiseTimer();
    if (this.run || this.tts.busy || this.playbackLeftMs() > 0) {
      this.cutOff = true;
      this.run?.abort();
      this.stopSpeaking();
    }
  }

  private onSpeechEnd(): void {
    if (this.closed || this.ending || !this.cutOff) return;
    this.clearNoiseTimer();
    this.noiseTimer = setTimeout(() => this.resume(), NOISE_MS);
  }

  private onUserText(raw: string): void {
    if (this.closed || this.ending || this.muted) return;
    const text = raw.trim();
    if (!text) return this.resume();
    this.clearNoiseTimer();
    this.cutOff = false;
    if (this.run || this.tts.busy || this.playbackLeftMs() > 0) {
      this.run?.abort();
      this.stopSpeaking();
    }
    this.opts.callbacks.onTurn({ role: "user", text });
    this.respondTo(text);
  }

  private resume(): void {
    this.clearNoiseTimer();
    if (this.closed || this.ending || this.muted || !this.cutOff) return;
    this.cutOff = false;
    this.respondTo(RESUME);
  }

  private clearNoiseTimer(): void {
    if (this.noiseTimer) clearTimeout(this.noiseTimer);
    this.noiseTimer = null;
  }

  // ── The agent's replies ─────────────────────────────────────────────────

  private respondTo(text: string): void {
    this.pending.push(text);
    this.run?.abort();
    const run = new AbortController();
    this.run = run;
    this.lastRun = this.lastRun
      .then(() => this.reply(run.signal))
      .catch((err) => this.onReplyFailed(err as Error, run.signal))
      .finally(() => {
        if (this.run === run) this.run = null;
      });
  }

  private async reply(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.closed) return; // the text stays pending for the next run
    for (const text of this.pending.splice(0)) this.history.push({ role: "user", content: text });
    this.spoken = [];
    this.playStart = 0;
    let saidSomething = false;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      let result = await this.generate(signal);
      if (!result.said && !result.toolCalls.length && !signal.aborted && round === 0 && !this.muted) {
        result = await this.generate(signal); // an empty reply: ask once more
      }
      saidSomething ||= result.said;
      if (signal.aborted) return;
      if (!result.toolCalls.length) {
        if (!saidSomething && !this.muted) this.say(this.newMessage(), FALLBACK);
        break;
      }
      this.tts.flush(); // say what came before the tool call while it runs
      await this.runTools(result.message, result.toolCalls);
      if (this.ending) {
        if (!saidSomething && !this.muted) this.say(this.newMessage(), GOODBYE);
        break;
      }
      if (signal.aborted) return;
    }
    this.tts.flush();
    this.failedRuns = 0;
  }

  /** One request to the model. Speaks the text as it streams in. */
  private async generate(signal: AbortSignal) {
    const messages = this.requestMessages();
    const message = this.newMessage();
    const splitter = new SentenceSplitter();
    let toolCalls: ToolCall[] = [];
    try {
      const attempt = () =>
        streamChat({
          apiKey: this.opts.apiKey,
          settings: this.opts.settings.llm,
          messages,
          tools: this.opts.tools.map((t) => t.declaration),
          signal,
          onText: (delta) => {
            if (signal.aborted) return;
            for (const piece of splitter.push(delta)) this.say(message, piece);
          },
        });
      const result = await attempt().catch((err) => {
        if (signal.aborted || message.content) throw err;
        console.error("[session] Chat request failed, trying again:", err.message);
        splitter.rest();
        return attempt();
      });
      if (!signal.aborted) {
        this.say(message, splitter.rest());
        toolCalls = result.toolCalls;
      }
    } catch (err) {
      if (!signal.aborted) throw err;
    } finally {
      if (!message.content && !toolCalls.length) this.forget(message);
    }
    return { message, toolCalls, said: message.content !== "" };
  }

  private newMessage(): AssistantMessage {
    const message: AssistantMessage = { role: "assistant", content: "" };
    this.history.push(message);
    this.spoken.push(message);
    return message;
  }

  private forget(message: ChatMessage): void {
    const i = this.history.lastIndexOf(message);
    if (i >= 0) this.history.splice(i, 1);
  }

  private say(message: AssistantMessage, raw: string): void {
    const text = toSpeech(raw);
    if (!text || this.closed) return;
    message.content += (message.content ? " " : "") + text;
    if (this.muted) return;
    this.tts.speak(text);
    this.opts.callbacks.onTurn({ role: "model", text });
  }

  private async runTools(message: AssistantMessage, calls: ToolCall[]): Promise<void> {
    message.tool_calls = calls;
    for (const call of calls) {
      const tool = this.opts.tools.find((t) => t.declaration.name === call.function.name);
      let result: Record<string, unknown>;
      try {
        if (!tool) throw new Error(`Unknown tool: ${call.function.name}`);
        const args = JSON.parse(call.function.arguments || "{}");
        result = await tool.handler(args && typeof args === "object" ? args : {});
        if (tool.endsCall && result.success) this.ending = true;
      } catch (err) {
        result = { success: false, error: (err as Error).message };
      }
      this.history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }

  private onReplyFailed(err: Error, signal: AbortSignal): void {
    if (this.closed || signal.aborted) return;
    console.error("[session] Reply failed:", err.message);
    if (++this.failedRuns >= MAX_FAILED_RUNS) return this.fail(err);
    if (this.muted) return;
    this.say(this.newMessage(), FALLBACK);
    this.tts.flush();
  }

  /** History as the API wants it: no two user messages in a row. */
  private requestMessages(): ChatMessage[] {
    const messages: ChatMessage[] = [{ role: "system", content: this.opts.systemPrompt }];
    for (const m of this.history) {
      const last = messages[messages.length - 1];
      if (m.role === "user" && last.role === "user") {
        messages[messages.length - 1] = { role: "user", content: `${last.content}\n${m.content}` };
      } else {
        messages.push(m);
      }
    }
    return messages;
  }

  // ── Playback ────────────────────────────────────────────────────────────

  private onSpeechAudio(audio: Buffer): void {
    if (this.closed || this.muted || !audio.length) return;
    const now = Date.now();
    if (this.playEnd < now) this.playEnd = now;
    if (!this.playStart) this.playStart = this.playEnd;
    this.playEnd += audio.length / this.bytesPerMs;
    this.opts.callbacks.onAudio(audio);
  }

  /** Stops the voice now and cuts the history down to what was heard. */
  private stopSpeaking(): void {
    const now = Date.now();
    const total = this.playEnd - this.playStart;
    const heard = this.playStart && total > 0 ? Math.min(1, (now - this.playStart) / total) : 0;
    const wholeReplyHeard = heard >= 1 && !this.tts.busy;
    if (!wholeReplyHeard) {
      let left = this.spoken.reduce((n, m) => n + m.content.length, 0) * heard;
      for (const message of this.spoken) {
        const length = message.content.length;
        if (left < length) {
          const cut = message.content.slice(0, Math.max(0, Math.floor(left)));
          const words = cut.slice(0, cut.lastIndexOf(" ") + 1).trim();
          message.content = words ? `${words}…` : "";
          if (!words && !message.tool_calls) this.forget(message);
        }
        left = Math.max(0, left - length);
      }
    }
    this.spoken = [];
    this.playStart = 0;
    this.playEnd = 0;
    this.tts.reset();
    this.opts.callbacks.onInterrupted();
  }

  private fail(err: Error): void {
    if (this.closed) return;
    this.close();
    this.opts.callbacks.onFatal(err);
  }
}
