import { Call, CallStatus, Prisma } from "@prisma/client";
import { getAppSettings } from "./appSettings.js";
import { CLOSED, reminderAt } from "./booking.js";
import { hangupCall, startRecording } from "./plivo.js";
import { kickPostCall } from "./postCall.js";
import { prisma } from "./prisma.js";

/** The life of a row in `calls`: answered, recorded, finished, and what follows from it. */

export const LIVE: CallStatus[] = ["ringing", "in_progress"];

export type TranscriptLine = { role: "agent" | "caller"; text: string };

/**
 * Calls whose audio stream is with us. Their session closes the record; for
 * any other call the hangup webhook does.
 */
export const callsOnLine = new Set<string>();

/** Someone is talking now. Also starts the recording, when that is on. */
export async function markAnswered(callId: string, plivoUuid: string, data: Prisma.CallUncheckedUpdateInput = {}) {
  await prisma.call.updateMany({
    where: { id: callId, endedAt: null },
    data: { ...data, status: "in_progress", answeredAt: new Date() } as Prisma.CallUncheckedUpdateManyInput,
  });
  const { recordingEnabled } = await getAppSettings("calls");
  if (!recordingEnabled) return;
  // Not awaited: nobody should wait in silence for this.
  startRecording(plivoUuid, callId)
    .then(async (url) => {
      if (url) await prisma.call.updateMany({ where: { id: callId, recordingUrl: null }, data: { recordingUrl: url } });
    })
    .catch((err) => console.error(`[call] ${callId} is not recorded:`, (err as Error).message));
}

export type CallEnd = {
  status: Exclude<CallStatus, "ringing" | "in_progress">;
  hangupCause?: string;
  /** Left out when we never had one: the recording is used instead. */
  transcript?: TranscriptLine[];
};

const WAS_TALKED: CallStatus[] = ["hangup", "normal_hangup"];

/** Closes a call's record, once. Later calls for the same one do nothing. */
export async function finishCall(callId: string, end: CallEnd): Promise<void> {
  callsOnLine.delete(callId);
  const before = await prisma.call.findUnique({ where: { id: callId } });
  if (!before || before.endedAt) return;
  const now = new Date();
  const talked = WAS_TALKED.includes(end.status);
  const summarise = talked && (end.transcript ? end.transcript.some((l) => l.role === "caller") : true);
  const { count } = await prisma.call.updateMany({
    where: { id: callId, endedAt: null },
    data: {
      status: end.status,
      hangupCause: end.hangupCause?.slice(0, 300),
      transcript: end.transcript,
      endedAt: now,
      durationSeconds: before.answeredAt ? Math.round((now.getTime() - before.answeredAt.getTime()) / 1000) : 0,
      summaryState: summarise ? "pending" : "skipped",
      summaryAt: now,
    },
  });
  if (!count) return;
  console.log(`[call] ${callId} ${before.type} ended: ${end.status}${end.hangupCause ? ` (${end.hangupCause})` : ""}`);
  await planNextCall(before, talked);
  if (summarise) kickPostCall();
}

/** After a call: a retry, the reminder before the next visit, or nothing. */
async function planNextCall(call: Call, talked: boolean): Promise<void> {
  const outbound = call.type.startsWith("outbound");
  if (outbound ? call.handledBy !== "ai" : !talked) return;
  const settings = await getAppSettings("calls");
  const patients = await prisma.patient.findMany({
    where: {
      assignedUserId: null,
      status: { notIn: CLOSED },
      // They called us: that also settles the calls we were still retrying.
      ...(outbound ? { id: call.patientId ?? "" } : { clientId: call.clientId ?? "", callAttempts: { gt: 0 } }),
    },
  });
  for (const patient of patients) {
    const attempts = talked ? 0 : patient.callAttempts + 1;
    const retry = !talked && attempts <= settings.retryCount;
    const nextCallAt = retry ? new Date(Date.now() + settings.retryGapMinutes * 60e3) : reminderAt(patient, settings);
    await prisma.patient.updateMany({
      // Unless it was planned anew during the call
      where: { id: patient.id, nextCallAt: outbound ? null : patient.nextCallAt },
      data: { nextCallAt },
    });
    await prisma.patient.update({ where: { id: patient.id }, data: { callAttempts: retry ? attempts : 0 } });
  }
}

/** How a call ended that never got a conversation. */
export const unanswered = (call: Pick<Call, "type">): "missed" | "no_answer" =>
  call.type.startsWith("inbound") ? "missed" : "no_answer";

/** At start: calls that were running when the server stopped. They have no session any more. */
export async function closeOrphanedCalls(): Promise<void> {
  const orphans = await prisma.call.findMany({ where: { status: { in: LIVE } } });
  for (const call of orphans) {
    if (call.plivoUuid) {
      await hangupCall(call.plivoUuid).catch((err) => console.error("[call]", (err as Error).message));
    }
    await finishCall(call.id, {
      status: call.answeredAt ? "hangup" : unanswered(call),
      hangupCause: "The server restarted during the call",
    });
  }
}

/** Calls that Plivo never told us the end of. */
export async function closeStuckCalls(): Promise<void> {
  const stuck = await prisma.call.findMany({
    where: { status: { in: LIVE }, id: { notIn: [...callsOnLine] }, startedAt: { lt: new Date(Date.now() - 3 * 60e3) } },
  });
  for (const call of stuck) {
    await finishCall(call.id, { status: unanswered(call), hangupCause: "No word from Plivo", transcript: [] });
  }
}
