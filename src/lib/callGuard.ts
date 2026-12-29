/**
 * Watches an AI call, so no minute is paid for nothing. (From TSK India.)
 *
 *  - Recorded message / voicemail: recognised in the first seconds, cut at once.
 *  - Nobody there: no word at all within `noResponseMs` of answering.
 *  - Silence mid-call: one nudge to check the line, then hang up.
 *  - Too long: past `maxCallMs` the agent is asked to wrap up; `wrapUpGraceMs`
 *    later the line is cut.
 */

const EN =
  /(number you (have )?(dialled|dialed|are calling|are trying)|switched off|not reachable|out of (the )?(coverage|service) area|currently (busy|unavailable)|busy on another call|please try (again )?later|does not exist|is not in service|leave (a|your) message|after the (beep|tone)|voice ?mail|(call|calls) (has been |is being )?forwarded|temporarily (unavailable|out of service)|incoming calls? (are|is) (barred|not allowed)|subscriber (you have dialled|cannot be reached))/i;
const HI =
  /(जिस (नंबर|नम्बर)|स्विच्?ड? ऑफ़?|पहुं?ँ?च से बाहर|कवरेज क्षेत्र|अभी व्यस्त है|कृपया (थोड़ी|कुछ) (देर|समय) (बाद|में)|मौजूद नहीं है|सेवा में नहीं|संदेश छोड़)/;
const HI_ROMAN =
  /(aap jis (number|no\.?|nambar)|pahu?n?ch se bahar|kripya thodi der (baad|mein)|abhi vyast hai)/i;

/** Does this text sound like a carrier announcement or a voicemail greeting? */
export function isMachineGreeting(text: string): boolean {
  return EN.test(text) || HI.test(text) || HI_ROMAN.test(text);
}

export interface CallGuardOptions {
  /** Only this early in the call is a machine greeting looked for. */
  machineWindowMs: number;
  /** No caller word at all this long after answering → hang up. */
  noResponseMs: number;
  /** Caller and agent both quiet this long → one "can you hear me" nudge. */
  silenceNudgeMs: number;
  /** …and this long → hang up. */
  silenceHangupMs: number;
  maxCallMs: number;
  wrapUpGraceMs: number;
}

export const GUARD_DEFAULTS: CallGuardOptions = {
  machineWindowMs: 25_000,
  noResponseMs: 30_000,
  silenceNudgeMs: 15_000,
  silenceHangupMs: 35_000,
  maxCallMs: 15 * 60_000,
  wrapUpGraceMs: 45_000,
};

export interface CallGuardHooks {
  /** When the agent last sent audio to the phone (epoch ms; 0 = never). */
  lastAgentAudioAt(): number;
  /** Tell the model something (a system note); it replies to it. */
  nudge(text: string): void;
  /** Cut the line. Called at most once. */
  hangup(reason: string): void;
  now?: () => number;
}

export const SILENCE_NUDGE =
  "(The caller has been silent for a while. In a few words, gently check whether they can hear you. Do not end the call yet.)";
export const WRAP_UP_NUDGE =
  "(This call has run very long. Wrap up now: in one or two short sentences recap what you discussed and the agreed next step, say a warm goodbye, and call hangup_call in that same turn.)";

export class CallGuard {
  /** The call was answered by a recorded message or voicemail. */
  machine = false;
  private readonly startedAt: number;
  private lastCallerAt = 0;
  private heard = "";
  private silenceNudged = false;
  private wrapUpAsked = false;
  private done = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly hooks: CallGuardHooks,
    private readonly opts: CallGuardOptions = GUARD_DEFAULTS,
  ) {
    this.startedAt = this.now();
  }

  start(intervalMs = 1000): void {
    if (this.timer || this.done) return;
    this.timer = setInterval(() => this.check(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Every piece of caller transcript. */
  onCallerText(text: string): void {
    if (this.done || !text.trim()) return;
    const now = this.now();
    this.lastCallerAt = now;
    this.silenceNudged = false;
    if (now - this.startedAt <= this.opts.machineWindowMs) {
      this.heard = `${this.heard} ${text}`.slice(-600);
      if (isMachineGreeting(this.heard)) {
        this.machine = true;
        this.end("answered by a recorded message / voicemail");
      }
    }
  }

  /** The caller made themselves heard without a transcript (e.g. they
   *  talked over the agent): proof someone is there, never a machine check. */
  onCallerActivity(): void {
    if (this.done) return;
    this.lastCallerAt = this.now();
    this.silenceNudged = false;
  }

  /** One watchdog pass (the timer calls it; exposed for tests). */
  check(): void {
    if (this.done) return;
    const now = this.now();
    const elapsed = now - this.startedAt;

    if (elapsed > this.opts.maxCallMs + this.opts.wrapUpGraceMs) {
      this.end("maximum call length reached");
      return;
    }
    if (elapsed > this.opts.maxCallMs && !this.wrapUpAsked) {
      this.wrapUpAsked = true;
      this.hooks.nudge(WRAP_UP_NUDGE);
    }

    if (this.lastCallerAt === 0) {
      if (elapsed > this.opts.noResponseMs) {
        this.end("the caller never said anything");
      }
      return;
    }

    const quiet =
      now - Math.max(this.lastCallerAt, this.hooks.lastAgentAudioAt());
    if (quiet > this.opts.silenceHangupMs) {
      this.end("silence on the line");
      return;
    }
    if (quiet > this.opts.silenceNudgeMs && !this.silenceNudged) {
      this.silenceNudged = true;
      this.hooks.nudge(SILENCE_NUDGE);
    }
  }

  private end(reason: string): void {
    if (this.done) return;
    this.done = true;
    this.stop();
    this.hooks.hangup(reason);
  }

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }
}
