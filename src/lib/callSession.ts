import type WebSocket from "ws";
import type { AiCall } from "./aiCall.js";
import { CallGuard, GUARD_DEFAULTS } from "./callGuard.js";
import type { PhoneCall } from "./callRegistry.js";
import { CallEnd, callsOnLine, finishCall, markAnswered, TranscriptLine } from "./callRecords.js";
import { attachMemberLine, ringMembers } from "./memberCalls.js";
import { buildCallTools } from "./patient-tools.js";
import { PhoneLine } from "./phoneLine.js";
import { hangupCall } from "./plivo.js";
import { SarvamSession } from "./sarvam/session.js";

/** Phone calls on Plivo's media stream: who talks on the line, and the AI's part. */

/** After the caller hangs up, how long the agent has to save what was agreed. */
const SAVE_GRACE_MS = 10_000;

const CALLER_GONE =
  "(The call was cut and the caller can no longer hear you. If you had clearly agreed on an appointment that is not saved yet, call book_appointment now. If you know the caller's name or purpose and have not saved it, call save_caller_info now. Otherwise do nothing. Do not say anything.)";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function handleMediaStream(ws: WebSocket, call: PhoneCall) {
  callsOnLine.add(call.callId);
  const line = new PhoneLine(ws, (plivoUuid) => {
    if (plivoUuid && plivoUuid !== call.callUuid) {
      console.error(`[call] Stream does not belong to call ${call.callUuid}`);
      return line.close();
    }
    const { ai } = call;
    if (call.ringFor.length) {
      return ringMembers(line, call, () => {
        if (ai) return runAi(line, call, ai);
        void endCall(line, call, { status: "missed", hangupCause: "Nobody in the team took the call", transcript: [] });
      });
    }
    if (ai) return runAi(line, call, ai);
    attachMemberLine(line, call);
  });
  // Until someone takes over the line
  line.onGone = () => void endCall(line, call, { status: "missed", hangupCause: "Hung up before the call began", transcript: [] });
}

/** Ends the phone call at Plivo and closes its record. */
export async function endCall(line: PhoneLine, call: { callId: string; callUuid: string }, end: CallEnd) {
  line.onGone = () => {};
  line.close();
  // keepCallAlive="true": closing the stream alone would leave the caller in silence.
  await hangupCall(call.callUuid).catch((err) => console.error("[call]", (err as Error).message));
  await finishCall(call.callId, end).catch((err) => console.error(`[call] ${call.callId} not closed:`, err));
}

/** `recorded`: only for a call a team member passed on; the recording then has all of it. */
export function runAi(line: PhoneLine, call: { callId: string; callUuid: string }, ai: AiCall, recorded = false) {
  const { callId, callUuid } = call;
  const outbound = ai.type.startsWith("outbound");
  const transcript: TranscriptLine[] = [];
  let callerSpoke = false;
  let agentEnding = false;
  let finished = false;
  let lastAgentAudio = 0;

  const { tools, state } = buildCallTools({ call: ai, callId, onHangupRequested: () => void sayGoodbye() });

  const session = new SarvamSession({
    apiKey: ai.apiKey,
    settings: ai.settings,
    systemPrompt: ai.systemPrompt,
    input: { encoding: "mulaw", sampleRate: 8000 },
    output: { codec: "mulaw", sampleRate: 8000 },
    tools,
    callbacks: {
      onAudio: (audio) => {
        line.stopRinging();
        line.play(audio);
      },
      onInterrupted: () => {
        guard.onCallerActivity();
        line.clear();
      },
      onTurn: ({ role, text }) => {
        const speaker = role === "user" ? "caller" : "agent";
        if (speaker === "caller") {
          callerSpoke = true;
          guard.onCallerText(text);
        }
        const last = transcript.at(-1);
        if (last?.role === speaker) last.text += ` ${text}`;
        else transcript.push({ role: speaker, text });
      },
      onFatal: (err) => void finish("hangup", `The AI failed: ${err.message}`),
    },
  });

  const guard = new CallGuard(
    {
      lastAgentAudioAt: () => {
        if (session.playbackLeftMs() > 0) lastAgentAudio = Date.now();
        return lastAgentAudio;
      },
      nudge: (note) => void session.note(note),
      hangup: (reason) => void finish("hangup", reason),
    },
    {
      ...GUARD_DEFAULTS,
      // Someone who calls us is never a voicemail.
      machineWindowMs: outbound && !ai.handedOver ? GUARD_DEFAULTS.machineWindowMs : -1,
      maxCallMs: ai.maxCallMs,
    },
  );

  // The agent called hangup_call: let the goodbye play to the end, then hang up.
  async function sayGoodbye() {
    if (agentEnding || finished) return;
    agentEnding = true;
    guard.stop();
    await Promise.race([session.allAudioSent(), sleep(15_000)]);
    await Promise.race([line.played("goodbye"), sleep(session.playbackLeftMs() + 1500)]);
    await finish("normal_hangup", "Ended by the AI");
  }

  async function onCallerGone() {
    guard.stop();
    if (finished || agentEnding) return finish("normal_hangup", "Ended by the AI");
    agentEnding = true;
    if (callerSpoke && !state.bookingSaved) {
      await Promise.race([session.finishSilently(CALLER_GONE), sleep(SAVE_GRACE_MS)]);
    }
    const settled = state.bookingSaved || (state.callerName && state.purpose);
    await finish(settled ? "normal_hangup" : "hangup", "The caller hung up");
  }

  async function finish(status: "normal_hangup" | "hangup", hangupCause: string) {
    if (finished) return;
    finished = true;
    guard.stop();
    session.close();
    // Voicemail, or picked up without a word: nobody was reached.
    const reached = ai.handedOver || (callerSpoke && !guard.machine);
    await endCall(line, call, {
      status: outbound && !reached ? "no_answer" : status,
      hangupCause,
      // The AI heard only its own part: left out, the summary comes from the recording.
      transcript: ai.handedOver && recorded ? undefined : transcript,
    });
  }

  line.onGone = () => void onCallerGone();
  line.onAudio = (audio) => session.sendAudio(audio);
  if (line.gone) return void onCallerGone();
  session.start();
  guard.start();
  // An outbound call was marked when the phone was picked up, a passed on one when the member took it.
  if (!outbound && !ai.handedOver) {
    markAnswered(callId, callUuid, { handledBy: "ai", userId: null }).catch((err) => console.error("[call]", err));
  }
}
