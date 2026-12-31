import type WebSocket from "ws";
import { prepareAiCall } from "./aiCall.js";
import { getAppSettings } from "./appSettings.js";
import { mulawToPcm, pcmToMulaw } from "./audio.js";
import { loadUser } from "./auth.js";
import type { PhoneCall } from "./callRegistry.js";
import { CallEnd, finishCall, markAnswered } from "./callRecords.js";
import { endCall, runAi } from "./callSession.js";
import { clientByPhone } from "./clients.js";
import { callRequests, createOutboundCall, ring } from "./outbound.js";
import { callScope, clientScope, patientScope, type SessionUser } from "./permissions.js";
import { toDialable } from "./phone.js";
import { PhoneLine } from "./phoneLine.js";
import { cancelCallRequest, hangupCall } from "./plivo.js";
import { prisma } from "./prisma.js";
import { membersWithPhone } from "./push.js";

/**
 * Calls that a team member talks on in the browser (the idea is from TSK India).
 * The portal keeps one WebSocket open; the phone's audio is relayed over it.
 *
 *   portal → server: { type: "dial", patientId } or { type: "dial", clientId, patientId? }
 *                    or { type: "dial", phone }, any number
 *                    | { type: "accept" | "decline" | "transfer" | "hangup", callId }
 *                    | { type: "ping" }, and the microphone as binary PCM16 8 kHz
 *   server → portal: { type: "ready" | "ringing" | "dialling" | "connected" | "taken" | "ended"
 *                    | "error" | "pong", … }, and the caller as binary PCM16 8 kHz
 */

/** A lost connection in the middle of a call may come back within this time. */
const RECONNECT_MS = 15_000;
const BACKLOG_BYTES = 64 * 1024;

type Agent = { ws: WebSocket; userId: string; call: MemberCall | null };

type MemberCall = {
  callId: string;
  callUuid: string | null;
  direction: "inbound" | "outbound";
  phase: "ringing" | "dialling" | "connected" | "ended";
  line: PhoneLine | null;
  agent: Agent | null;
  /** Who talks on it */
  userId: string | null;
  ringFor: Set<string>;
  info: Record<string, unknown>;
  timer?: NodeJS.Timeout;
  onNotTaken?: () => void;
};

const agents = new Set<Agent>();
const calls = new Map<string, MemberCall>();

const isOpen = (agent: Agent | null): agent is Agent => agent !== null && agent.ws.readyState === agent.ws.OPEN;
const send = (agent: Agent | null, message: object) => {
  if (isOpen(agent)) agent.ws.send(JSON.stringify(message));
};
const logError = (err: unknown) => console.error("[member-call]", err);

/** Still in the team, and allowed to take and make calls. */
async function mayCall(userId: string) {
  const user = await loadUser(userId);
  return user?.permissions.has("calls.make") && !user.mustChangePassword ? user : null;
}

// ── The portal's socket ───────────────────────────────────────────────────

export function handleAgentSocket(ws: WebSocket, userId: string): void {
  const agent: Agent = { ws, userId, call: null };
  agents.add(agent);
  send(agent, { type: "ready", audio: { encoding: "pcm16", sampleRate: 8000 } });

  for (const call of calls.values()) {
    // Their call was cut off when the connection dropped: carry on here.
    if (call.userId === userId && !isOpen(call.agent) && (call.phase === "connected" || call.phase === "dialling")) {
      clearTimeout(call.phase === "connected" ? call.timer : undefined);
      call.agent = agent;
      agent.call = call;
      send(agent, { type: call.phase, callId: call.callId, ...call.info, resumed: true });
    } else if (call.phase === "ringing" && call.ringFor.has(userId)) {
      send(agent, { type: "ringing", callId: call.callId, ...call.info });
    }
  }

  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      if (agent.call?.phase === "connected") agent.call.line?.play(pcmToMulaw(raw as Buffer), true);
      return;
    }
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const failed = (err: unknown) => send(agent, { type: "error", message: (err as Error).message });
    const call = calls.get(String(msg?.callId));
    switch (msg?.type) {
      case "ping":
        return send(agent, { type: "pong" });
      case "dial":
        return void dial(agent, msg).catch(failed);
      case "accept":
        return void accept(agent, call).catch(failed);
      case "decline":
        if (call?.phase !== "ringing" || !call.ringFor.delete(userId)) return;
        tell([userId], { type: "ended", callId: call.callId, reason: "declined" });
        if (!call.ringFor.size) notTaken(call);
        return;
      case "transfer":
        return void transfer(agent, call).catch(failed);
      case "hangup":
        if (call?.userId === userId) void end(call, "normal_hangup", "Ended by the team member").catch(logError);
    }
  });
  ws.on("close", () => {
    agents.delete(agent);
    const { call } = agent;
    if (!call || call.agent !== agent || call.phase === "ended") return;
    call.agent = null;
    if (call.phase === "connected") {
      call.timer = setTimeout(
        () => void end(call, "hangup", "The team member's connection was lost").catch(logError),
        RECONNECT_MS,
      );
    }
  });
  ws.on("error", (err) => console.error("[member-call] Socket error:", err.message));
}

function tell(userIds: Iterable<string>, message: object, except?: Agent) {
  const ids = new Set(userIds);
  for (const agent of agents) if (ids.has(agent.userId) && agent !== except) send(agent, message);
}

// ── Inbound: the portal rings, then the AI takes over (when it is on) ─────

/**
 * Which members to ring: those responsible for the client's patients, else
 * everyone online: with an open portal, or a phone that a push message wakes. People on another call are left out, unless `evenBusy` and
 * there is nobody else.
 */
export async function membersToRing(clientId: string | null, evenBusy: boolean): Promise<string[]> {
  const phones = await membersWithPhone().catch((err) => {
    logError(err);
    return [];
  });
  const online = [...new Set([...[...agents].filter(isOpen).map((a) => a.userId), ...phones])];
  if (!online.length) return [];
  const [allowed, patients] = await Promise.all([
    Promise.all(online.map(mayCall)),
    clientId
      ? prisma.patient.findMany({ where: { clientId, assignedUserId: { in: online } }, select: { assignedUserId: true } })
      : [],
  ]);
  const team = online.filter((_, i) => allowed[i]);
  const busy = new Set([...agents].filter((a) => a.call).map((a) => a.userId));
  const free = team.filter((id) => !busy.has(id));
  const candidates = free.length || !evenBusy ? free : team;
  const responsible = candidates.filter((id) => patients.some((p) => p.assignedUserId === id));
  return responsible.length ? responsible : candidates;
}

export function ringMembers(line: PhoneLine, phone: PhoneCall, onNotTaken: () => void): void {
  const call: MemberCall = {
    callId: phone.callId,
    callUuid: phone.callUuid,
    direction: "inbound",
    phase: "ringing",
    line,
    agent: null,
    userId: null,
    ringFor: new Set(phone.ringFor),
    info: {
      direction: "inbound",
      client: phone.client && { id: phone.client.id, name: phone.client.name, phone: phone.client.phone },
      aiAnswers: phone.ai !== null,
    },
    onNotTaken,
  };
  calls.set(call.callId, call);
  line.onGone = () => void end(call, "missed", "The caller hung up before anyone answered").catch(logError);
  if (line.gone) return line.onGone();
  line.startRinging();
  tell(call.ringFor, { type: "ringing", callId: call.callId, ...call.info });
  getAppSettings("calls")
    .then((s) => s.memberRingSeconds, () => 20)
    .then((seconds) => {
      if (call.phase === "ringing") call.timer = setTimeout(() => notTaken(call), seconds * 1000);
    });
}

/** Nobody took it: the AI answers on the same line, and the caller hears ringing until it speaks. */
function notTaken(call: MemberCall, reason = "missed"): void {
  if (call.phase !== "ringing") return;
  call.phase = "ended";
  clearTimeout(call.timer);
  calls.delete(call.callId);
  tell(call.ringFor, { type: "ended", callId: call.callId, reason });
  call.onNotTaken?.();
}

async function accept(agent: Agent, call: MemberCall | undefined): Promise<void> {
  const gone = () => send(agent, { type: "ended", callId: call?.callId ?? null, reason: "taken" });
  if (agent.call) throw new Error("Finish the call you are on first");
  if (call?.phase !== "ringing" || !call.ringFor.has(agent.userId)) return gone();
  if (!(await mayCall(agent.userId))) throw new Error("You don't have permission to take calls");
  if ((call.phase as string) !== "ringing" || agent.call || !isOpen(agent)) return gone(); // changed meanwhile
  clearTimeout(call.timer);
  call.line!.stopRinging();
  call.userId = agent.userId;
  connect(call, agent);
  tell(call.ringFor, { type: "taken", callId: call.callId }, agent);
  await markAnswered(call.callId, call.callUuid!, { handledBy: "member", userId: agent.userId });
}

/** A member gives the call to the AI: while it rings, for everyone it rings for, or in the middle of the talk. */
async function transfer(agent: Agent, call: MemberCall | undefined): Promise<void> {
  if (call?.phase === "ringing" && call.ringFor.has(agent.userId)) {
    if (!call.info.aiAnswers) throw new Error("The AI is turned off in the settings");
    return notTaken(call, "transferred");
  }
  if (call?.phase !== "connected" || call.userId !== agent.userId || !call.line || !call.callUuid) return;
  const { line, callId, callUuid } = call;
  const [settings, row] = await Promise.all([
    getAppSettings("calls"),
    prisma.call.findUniqueOrThrow({ where: { id: callId }, include: { client: true, patient: true, phoneNumber: true } }),
  ]);
  if (!settings.aiEnabled) throw new Error("The AI is turned off in the settings");
  const ai = await prepareAiCall({
    type: row.type,
    client: row.client,
    about: row.type.startsWith("outbound") ? row.patient : null,
    number: row.phoneNumber,
    handedOver: true,
  });
  if ((call.phase as string) !== "connected") return; // over, or passed on twice
  line.onAudio = () => {};
  forget(call, "transferred");
  line.clear();
  line.startRinging(); // until the AI speaks
  runAi(line, { callId, callUuid }, ai, settings.recordingEnabled);
  await prisma.call.updateMany({ where: { id: callId, endedAt: null }, data: { handledBy: "ai" } });
}

/** The phone's audio and this portal belong together from now on. */
function connect(call: MemberCall, agent: Agent | null): void {
  const line = call.line!;
  call.phase = "connected";
  call.agent = agent;
  if (agent) agent.call = call;
  line.onAudio = (mulaw) => {
    if (isOpen(call.agent) && call.agent.ws.bufferedAmount < BACKLOG_BYTES) call.agent.ws.send(mulawToPcm(mulaw));
  };
  line.onGone = () => void end(call, "normal_hangup", "The caller hung up").catch(logError);
  send(agent, { type: "connected", callId: call.callId, ...call.info });
  if (line.gone) line.onGone();
}

// ── Outbound: a member calls a patient, or calls a client back ────────────

type Whom = { clientId?: unknown; patientId?: unknown; phone?: unknown };

/**
 * By id only whom this member may see: the patient, or the client itself or a call
 * with them. A number they typed themselves becomes a client when it is new.
 */
async function findWhom(user: SessionUser, { clientId, patientId, phone }: Whom) {
  if (typeof phone === "string") {
    const number = toDialable(phone);
    if (!number) throw new Error("This number is not complete. For another country, start with + and its code");
    return { client: await clientByPhone(number), patient: null };
  }
  if (typeof patientId === "string") {
    const patient = await prisma.patient.findFirst({
      where: { AND: [{ id: patientId }, typeof clientId === "string" ? { clientId } : {}, patientScope(user)] },
      include: { client: true },
    });
    if (!patient) throw new Error("Patient not found");
    return { client: patient.client, patient };
  }
  const client =
    typeof clientId === "string"
      ? await prisma.client.findFirst({
          where: { AND: [{ id: clientId }, { OR: [clientScope(user), { calls: { some: callScope(user) } }] }] },
        })
      : null;
  if (!client) throw new Error("Client not found");
  return { client, patient: null };
}

async function dial(agent: Agent, whom: Whom): Promise<void> {
  const user = await mayCall(agent.userId);
  if (!user) throw new Error("You don't have permission to make calls");
  if (agent.call) throw new Error("You are already on a call");
  const { client, patient } = await findWhom(user, whom);
  const { aiEnabled } = await getAppSettings("calls");
  const row = await createOutboundCall({ client, patient, userId: user.id });
  const call: MemberCall = {
    callId: row.id,
    callUuid: null,
    direction: "outbound",
    phase: "dialling",
    line: null,
    agent,
    userId: user.id,
    ringFor: new Set(),
    info: {
      direction: "outbound",
      client: { id: client.id, name: client.name, phone: client.phone },
      patient: patient && { id: patient.id, name: patient.name },
      aiAnswers: aiEnabled,
    },
  };
  calls.set(call.callId, call);
  if (!isOpen(agent) || agent.call) {
    return end(call, "no_answer", "The portal was closed");
  }
  agent.call = call;
  send(agent, { type: "dialling", callId: call.callId, ...call.info });
  try {
    await ring(row);
  } catch (err) {
    forget(call, "failed");
    throw err;
  }
  // They hung up while Plivo was still setting the call up.
  if ((call.phase as string) === "ended") await stopRinging(call);
}

/** Whether a member still waits for this call, asked when the phone is picked up. */
export function isMemberWaiting(callId: string): boolean {
  const call = calls.get(callId);
  return call?.phase === "dialling" && isOpen(call.agent);
}

export function attachMemberLine(line: PhoneLine, phone: PhoneCall): void {
  const call = calls.get(phone.callId);
  if (call?.phase !== "dialling") {
    return void endCall(line, phone, { status: "no_answer", hangupCause: "The team member had left", transcript: [] });
  }
  call.line = line;
  call.callUuid = phone.callUuid;
  connect(call, call.agent);
  if (!isOpen(call.agent)) {
    call.timer = setTimeout(
      () => void end(call, "hangup", "The team member's connection was lost").catch(logError),
      RECONNECT_MS,
    );
  }
}

/** Plivo says that the other phone rings. The same message again, now with `phoneRings`. */
export function memberCallRings(callId: string): void {
  const call = calls.get(callId);
  if (call?.phase !== "dialling" || call.info.phoneRings) return;
  call.info.phoneRings = true;
  send(call.agent, { type: "dialling", callId, ...call.info });
}

/** Causes that mean the phone never rang, for example because the account may not call that country. */
const NOT_PLACED = /barred|invalid|not allowed|forbidden|permission|unsupported|balance|out of service|fail|error/i;

/** Plivo says the call is over before it had an audio stream. */
export function memberCallEnded(callId: string, cause = ""): void {
  const call = calls.get(callId);
  if (!call || call.line) return;
  const reason = /busy/i.test(cause) ? "busy" : /reject|declin/i.test(cause) ? "rejected" : "no_answer";
  forget(call, reason, reason === "no_answer" && NOT_PLACED.test(cause) ? cause : undefined);
}

// ── The end ───────────────────────────────────────────────────────────────

function forget(call: MemberCall, reason: string, detail?: string): void {
  clearTimeout(call.timer);
  const wasRinging = call.phase === "ringing";
  call.phase = "ended";
  calls.delete(call.callId);
  const message = { type: "ended", callId: call.callId, reason, detail };
  if (wasRinging) tell(call.ringFor, message);
  else send(call.agent, message);
  if (call.agent?.call === call) call.agent.call = null;
}

async function stopRinging(call: MemberCall): Promise<void> {
  const row = await prisma.call.findUnique({ where: { id: call.callId }, select: { plivoUuid: true } });
  const request = callRequests.get(call.callId);
  const stop = row?.plivoUuid ? hangupCall(row.plivoUuid) : request ? cancelCallRequest(request) : null;
  await stop?.catch(logError);
}

async function end(call: MemberCall, status: CallEnd["status"], hangupCause: string): Promise<void> {
  if (call.phase === "ended") return;
  const talked = call.phase === "connected";
  forget(call, status);
  // No transcript of a talk between people: the recording becomes the summary.
  const result: CallEnd = talked
    ? { status, hangupCause }
    : { status: call.direction === "inbound" ? "missed" : "no_answer", hangupCause, transcript: [] };
  if (call.line) return endCall(call.line, { callId: call.callId, callUuid: call.callUuid! }, result);
  await stopRinging(call);
  await finishCall(call.callId, result);
}
