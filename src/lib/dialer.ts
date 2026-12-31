import { getAppSettings, mayCallNow } from "./appSettings.js";
import { CLOSED } from "./booking.js";
import { closeStuckCalls, LIVE } from "./callRecords.js";
import { HttpError } from "./http.js";
import { createOutboundCall, ring } from "./outbound.js";
import { getPlivoCreds } from "./plivo.js";
import { prisma } from "./prisma.js";
import { getSecret } from "./secrets.js";

/** The AI's outbound calls: patients whose nextCallAt has come. */

const TICK_MS = Number(process.env.DIALER_TICK_MS) || 15_000;

/** "Call now" in the portal: the same call, without waiting for its time. */
export async function callPatientNow(patientId: string): Promise<string> {
  const settings = await getAppSettings("calls");
  if (!settings.aiEnabled) throw new HttpError(409, "The AI is turned off in the call settings");
  if (!mayCallNow(settings)) {
    throw new HttpError(409, "It is outside the outbound calling hours in the call settings");
  }
  if (!(await getSecret("sarvamApiKey"))) throw new HttpError(409, "Set the Sarvam key in the settings first");
  const patient = await prisma.patient.findUnique({ where: { id: patientId }, include: { client: true } });
  if (!patient) throw new HttpError(404, "Patient not found");
  if (patient.client.doNotCall) throw new HttpError(409, "This client does not want to be called");
  const call = await createOutboundCall({ client: patient.client, patient, userId: null });
  await prisma.patient.update({ where: { id: patient.id }, data: { nextCallAt: null } });
  await ring(call);
  return call.id;
}

export async function dialDuePatients(): Promise<void> {
  const settings = await getAppSettings("calls");
  if (!settings.aiEnabled || !settings.autoDialerEnabled || !mayCallNow(settings)) return;
  const [live, sarvamKey, plivo, numbers] = await Promise.all([
    prisma.call.count({ where: { status: { in: LIVE }, handledBy: "ai", type: { in: ["outbound_new", "outbound_followup"] } } }),
    getSecret("sarvamApiKey"),
    getPlivoCreds(),
    prisma.phoneNumber.count({ where: { active: true } }),
  ]);
  if (!sarvamKey || !plivo || !numbers) return; // nothing is used up while the setup is incomplete
  let free = settings.maxConcurrentCalls - live;
  if (free <= 0) return;

  // Too late to be useful, e.g. after the dialer was paused: reminders of visits
  // that are over, and anything a week old.
  await prisma.$executeRaw`
    UPDATE cm_patients SET next_call_at = NULL, call_attempts = 0
    WHERE next_call_at < ${new Date(Date.now() - 7 * 86400e3)}
       OR (next_call_at < next_date AND next_date < ${new Date()})`;

  const due = await prisma.patient.findMany({
    where: {
      nextCallAt: { lte: new Date() },
      assignedUserId: null,
      status: { notIn: CLOSED },
      client: { doNotCall: false, calls: { none: { status: { in: LIVE } } } },
    },
    include: { client: true },
    orderBy: { nextCallAt: "asc" },
    take: free * 3, // some may share a client
  });
  for (const patient of due) {
    if (free <= 0) return;
    // Whoever clears nextCallAt has the call, so it is never placed twice.
    const claimed = await prisma.patient.updateMany({
      where: { id: patient.id, nextCallAt: patient.nextCallAt, assignedUserId: null, status: { notIn: CLOSED } },
      data: { nextCallAt: null },
    });
    if (!claimed.count) continue;
    let call;
    try {
      call = await createOutboundCall({ client: patient.client, patient, userId: null });
    } catch (err) {
      // Not placed at all: give the claim back.
      await prisma.patient.updateMany({
        where: { id: patient.id, nextCallAt: null },
        data: { nextCallAt: patient.nextCallAt },
      });
      if (!(err instanceof HttpError)) throw err;
      continue; // on a call right now, for example
    }
    free--;
    await ring(call).catch((err) => console.error(`[dialer] ${call.id}:`, (err as Error).message));
  }
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    await closeStuckCalls();
    await dialDuePatients();
  } catch (err) {
    console.error("[dialer]", err);
  } finally {
    running = false;
  }
}

export function startDialer(): void {
  setInterval(() => void tick(), TICK_MS).unref();
}
