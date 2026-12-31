import type { Call, Client, Patient } from "@prisma/client";
import { callType } from "./aiCall.js";
import { getAppSettings } from "./appSettings.js";
import { finishCall, LIVE } from "./callRecords.js";
import { HttpError } from "./http.js";
import { toPlivoNumber } from "./phone.js";
import { getPlivoCreds, makeCall, publicBaseUrl } from "./plivo.js";
import { prisma } from "./prisma.js";

/** Placing a call to a client, for the dialer and for team members. */

/** Plivo's id of a call that is still being set up, to be able to cancel it. */
export const callRequests = new Map<string, string>();

/** The number to call from: the one this client knows, else any active one. */
async function pickNumber(clientId: string) {
  const last = await prisma.call.findFirst({
    where: { clientId, phoneNumber: { active: true } },
    orderBy: { startedAt: "desc" },
    select: { phoneNumber: true },
  });
  const number =
    last?.phoneNumber ?? (await prisma.phoneNumber.findFirst({ where: { active: true }, orderBy: { createdAt: "asc" } }));
  if (!number) throw new HttpError(409, "Add an active Plivo number in the settings first");
  return number;
}

/** Creates the call's record. Refused while this client is already on a call. */
export async function createOutboundCall(opts: {
  client: Client;
  /** Null: a member calls the client, not about one patient. */
  patient: Patient | null;
  /** The team member who calls. Null = the AI. */
  userId: string | null;
}): Promise<Call> {
  const { client, patient, userId } = opts;
  if (!(await getPlivoCreds())) throw new HttpError(409, "Set the Plivo keys in the settings first");
  publicBaseUrl();
  const [number, type] = await Promise.all([pickNumber(client.id), callType("outbound", client.id)]);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM cm_clients WHERE id = ${client.id} FOR UPDATE`;
    if (await tx.call.count({ where: { clientId: client.id, status: { in: LIVE } } })) {
      throw new HttpError(409, "This client is already on a call");
    }
    return tx.call.create({
      data: {
        type,
        handledBy: userId ? "member" : "ai",
        userId,
        clientId: client.id,
        patientId: patient?.id ?? null,
        phoneNumberId: number.id,
        from: number.number,
        to: client.phone,
        retryCount: userId ? 0 : (patient?.callAttempts ?? 0),
      },
    });
  });
}

/** Rings the client's phone. When Plivo refuses, the record is closed as not answered. */
export async function ring(call: Call): Promise<void> {
  const settings = await getAppSettings("calls");
  try {
    const { requestUuid } = await makeCall({
      callId: call.id,
      from: call.from,
      to: toPlivoNumber(call.to),
      ringTimeout: settings.ringTimeoutSeconds,
      // The AI ends its calls itself; this is only the safety net.
      timeLimit: call.handledBy === "ai" ? settings.maxCallMinutes * 60 + 120 : 2 * 3600,
    });
    if (requestUuid) {
      callRequests.set(call.id, requestUuid);
      setTimeout(() => callRequests.delete(call.id), 5 * 60e3).unref();
    }
  } catch (err) {
    const message = (err as Error).message;
    await finishCall(call.id, { status: "no_answer", hangupCause: message, transcript: [] });
    throw new HttpError(502, message);
  }
}
