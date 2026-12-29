import { Prisma } from "@prisma/client";
import { getAppSettings } from "./appSettings.js";
import { CLOSED, isSlotTaken, reminderAt } from "./booking.js";
import { clientByPhone } from "./clients.js";
import { HttpError } from "./http.js";
import { prisma } from "./prisma.js";

/** Changes to patients made by people in the portal, and how a patient is shown. */

export const patientInclude = {
  client: { select: { id: true, name: true, phone: true, doNotCall: true } },
  assignedDoctor: { select: { id: true, name: true, designation: true, speciality: true } },
  assignedUser: { select: { id: true, name: true } },
} satisfies Prisma.PatientInclude;

type PatientRow = Prisma.PatientGetPayload<{ include: typeof patientInclude }>;

export function showPatient(p: PatientRow) {
  const { assignedUser, assignedUserId, assignedDoctorId, callAttempts, ...rest } = p;
  return {
    ...rest,
    phone: p.client.phone,
    assignedTo: assignedUser ? { type: "member" as const, ...assignedUser } : { type: "ai" as const },
  };
}

export const summaryInclude = {
  createdBy: { select: { id: true, name: true } },
} satisfies Prisma.SummaryInclude;

type PatientFields = {
  name?: string;
  relation?: PatientRow["relation"];
  age?: number | null;
  weight?: number | null;
  problem?: string | null;
  emergencyCase?: boolean;
  status?: PatientRow["status"];
  nextDate?: Date | null;
  assignedDoctorId?: string | null;
  /** Null = the AI */
  assignedUserId?: string | null;
};

async function assertAssignable(tx: Prisma.TransactionClient, fields: PatientFields) {
  if (fields.assignedUserId) {
    // Locked, so the member can't be deactivated at the same moment
    const [user] = await tx.$queryRaw<{ active: boolean }[]>`
      SELECT active FROM cm_users WHERE id = ${fields.assignedUserId} FOR SHARE`;
    if (!user?.active) throw new HttpError(400, "This team member does not exist or is not active");
  }
  if (fields.assignedDoctorId) {
    const doctor = await tx.doctor.findUnique({ where: { id: fields.assignedDoctorId } });
    if (!doctor?.active) throw new HttpError(400, "This doctor does not exist or is not active");
  }
}

async function assertSlotFree(
  tx: Prisma.TransactionClient,
  visit: { assignedDoctorId: string | null; nextDate: Date | null },
  exceptPatientId?: string,
) {
  if (!visit.assignedDoctorId || !visit.nextDate) return;
  const doctor = await tx.doctor.findUniqueOrThrow({ where: { id: visit.assignedDoctorId } });
  if (await isSlotTaken(tx, doctor, visit.nextDate, exceptPatientId)) {
    throw new HttpError(409, `${doctor.name} already has another patient at this time`);
  }
}

export async function createPatient(
  who: { clientId: string } | { phone: string; clientName?: string },
  fields: PatientFields & { name: string },
) {
  const settings = await getAppSettings("calls");
  return prisma.$transaction(async (tx) => {
    const client =
      "clientId" in who
        ? await tx.client.findUnique({ where: { id: who.clientId } })
        : await clientByPhone(who.phone, who.clientName, tx);
    if (!client) throw new HttpError(404, "Client not found");
    // One at a time per client, for the check below
    await tx.$queryRaw`SELECT id FROM cm_clients WHERE id = ${client.id} FOR UPDATE`;
    const hasSelf = (await tx.patient.count({ where: { clientId: client.id, relation: "self" } })) > 0;
    if (hasSelf && fields.relation === "self") {
      throw new HttpError(409, "This client is already a patient. Choose another relation for a family member.");
    }
    await assertAssignable(tx, fields);
    const visit = { assignedDoctorId: fields.assignedDoctorId ?? null, nextDate: fields.nextDate ?? null };
    await assertSlotFree(tx, visit);

    const forAi = !fields.assignedUserId && !CLOSED.includes(fields.status ?? "new");
    const relation = fields.relation ?? (hasSelf ? "other" : "self");
    if (!client.name && relation === "self") {
      await tx.client.update({ where: { id: client.id }, data: { name: fields.name } });
    }
    return tx.patient.create({
      data: {
        ...fields,
        relation,
        clientId: client.id,
        nextCallAt: forAi ? new Date(Date.now() + settings.firstCallDelayMinutes * 60e3) : null,
      },
      include: patientInclude,
    });
  });
}

export async function updatePatient(id: string, fields: PatientFields) {
  const settings = await getAppSettings("calls");
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM cm_patients WHERE id = ${id} FOR UPDATE`;
    const before = await tx.patient.findUnique({ where: { id } });
    if (!before) throw new HttpError(404, "Patient not found");
    const after = { ...before, ...fields };

    await assertAssignable(tx, {
      assignedUserId: after.assignedUserId !== before.assignedUserId ? after.assignedUserId : null,
      assignedDoctorId: after.assignedDoctorId !== before.assignedDoctorId ? after.assignedDoctorId : null,
    });
    const reopened = CLOSED.includes(before.status) && !CLOSED.includes(after.status);
    const visitMoved =
      after.assignedDoctorId !== before.assignedDoctorId ||
      after.nextDate?.getTime() !== before.nextDate?.getTime();
    if ((visitMoved || reopened) && !CLOSED.includes(after.status)) await assertSlotFree(tx, after, id);
    if (after.relation === "self" && before.relation !== "self") {
      const self = await tx.patient.count({ where: { clientId: before.clientId, relation: "self" } });
      if (self) throw new HttpError(409, "This client is already a patient");
    }

    // The next AI call follows from who is responsible, the status and the visit.
    const givenToAi = before.assignedUserId !== null && after.assignedUserId === null;
    let call = {};
    if (after.assignedUserId || CLOSED.includes(after.status)) {
      call = { nextCallAt: null, callAttempts: 0 };
    } else if (givenToAi || reopened || after.nextDate?.getTime() !== before.nextDate?.getTime()) {
      const first =
        givenToAi && after.status === "new" ? new Date(Date.now() + settings.firstCallDelayMinutes * 60e3) : null;
      call = { nextCallAt: first ?? reminderAt(after, settings), callAttempts: 0 };
    }
    return tx.patient.update({ where: { id }, data: { ...fields, ...call }, include: patientInclude });
  });
}
