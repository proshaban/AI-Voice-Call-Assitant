import { Client, Doctor, Prisma, Relation } from "@prisma/client";
import type { AiCall } from "./aiCall.js";
import { getAppSettings } from "./appSettings.js";
import { CLOSED, describeTimings, freeSlots, isOnDuty, isSlotTaken, reminderAt, timingProblem } from "./booking.js";
import { clientByPhone } from "./clients.js";
import { toLocal10 } from "./phone.js";
import { prisma } from "./prisma.js";
import type { Tool } from "./sarvam/session.js";
import { describeIST, istParts, istToDate } from "./time.js";

/**
 * What the agent can do during a call. The model is not trusted with privacy:
 * these tools only ever reach the caller's own patients, and never return
 * problems, summaries or notes.
 */

const RELATIONS = Object.values(Relation);
const MAX_REFUSED_HANGUPS = 2;

export type CallToolsState = {
  bookingSaved: boolean;
  callerName: string | null;
  purpose: string | null;
};

const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const plain = (name: string) =>
  name
    .toLowerCase()
    .replace(/^(dr|doctor|डॉ|डॉक्टर)\.?\s+/u, "")
    .replace(/[.\s]+/g, " ")
    .trim();
const fail = (error: string) => ({ success: false, error });

export function buildCallTools(opts: {
  call: AiCall;
  /** Null for a browser test call, which has no record. */
  callId: string | null;
  onHangupRequested: () => void;
}): { tools: Tool[]; state: CallToolsState } {
  const { call, callId } = opts;
  /** The number they call from is the client's own. */
  const verified = call.client !== null;
  let client: Client | null = call.client;
  const patients = [...call.patients];
  const state: CallToolsState = { bookingSaved: false, callerName: client?.name ?? null, purpose: null };

  // The last booking attempt failed, so the caller may think a visit is booked.
  let bookingFailed = false;
  let refusedHangups = 0;

  const updateCall = async (data: Prisma.CallUncheckedUpdateInput) => {
    if (callId) await prisma.call.update({ where: { id: callId }, data });
  };

  async function findDoctor(name: string): Promise<Doctor | { error: string }> {
    const doctors = await prisma.doctor.findMany({ where: { active: true } });
    const wanted = plain(name);
    const exact = doctors.filter((d) => plain(d.name) === wanted);
    const matches = exact.length ? exact : doctors.filter((d) => wanted && plain(d.name).includes(wanted));
    if (matches.length === 1) return matches[0];
    const names = (matches.length ? matches : doctors).map((d) => d.name).join(", ");
    return { error: `${matches.length ? "Several doctors match" : "There is no such doctor"}. Use the exact name: ${names}` };
  }

  async function getDoctors(args: Record<string, any>) {
    const date = text(args.date, 10) ?? istParts(new Date()).date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) return fail('`date` must be "YYYY-MM-DD".');
    const wanted = text(args.search, 100)?.toLowerCase();
    const all = await prisma.doctor.findMany({
      where: { active: true },
      include: { timings: true },
      orderBy: { name: "asc" },
    });
    const found = wanted
      ? all.filter((d) => plain(d.name).includes(plain(wanted)) || d.speciality.toLowerCase().includes(wanted))
      : all;
    const doctors = await Promise.all(
      (found.length ? found : all).slice(0, 10).map(async (d) => ({
        name: d.name,
        designation: d.designation,
        speciality: d.speciality,
        timings: describeTimings(d),
        onDutyNow: isOnDuty(d),
        freeSlots: (await freeSlots(d, date)).slice(0, 16),
      })),
    );
    return { success: true, date, ...(found.length ? {} : { note: "Nothing matched the search; these are all doctors." }), doctors };
  }

  async function saveCallerInfo(args: Record<string, any>) {
    const name = text(args.name, 100);
    const purpose = text(args.purpose, 500);
    if (!client && args.phone) {
      const phone = toLocal10(String(args.phone));
      if (!phone) return fail("`phone` must be a 10-digit Indian mobile number. Ask them to repeat it.");
      client = await clientByPhone(phone, name);
      await updateCall({ clientId: client.id });
    }
    if (name) state.callerName = name;
    if (purpose) state.purpose = purpose;
    await updateCall({ ...(name ? { callerName: name } : {}), ...(purpose ? { purpose } : {}) });
    if (name && verified && client && !client.name) {
      client = await prisma.client.update({ where: { id: client.id }, data: { name } });
    }
    const missing = [!state.callerName && "name", !state.purpose && "purpose"].filter(Boolean);
    return { success: true, ...(missing.length ? { stillMissing: missing } : {}) };
  }

  async function bookAppointment(args: Record<string, any>) {
    bookingFailed = true;
    const result = await saveBooking(args);
    bookingFailed = !result.success;
    return result;
  }

  async function saveBooking(args: Record<string, any>) {
    if (!client) return fail("First ask for their 10-digit mobile number and save it with save_caller_info.");
    const own = client;
    const emergency = args.emergency === true || args.emergency === "true";
    const name = text(args.name, 100);
    const problem = text(args.problem, 1000);
    const age = Number.isInteger(Number(args.age)) && Number(args.age) >= 0 && Number(args.age) <= 130 && args.age !== null && args.age !== "" ? Number(args.age) : null;

    const ref = text(args.patient, 20) ?? "new";
    let known = patients.find((p) => p.ref.toLowerCase() === ref.toLowerCase());
    if (!known && ref.toLowerCase() !== "new") {
      return fail(`There is no patient ${ref}. Use one of: ${[...patients.map((p) => p.ref), "new"].join(", ")}.`);
    }
    if (!known && !name) return fail("`name` of the new patient is required.");
    known ??= patients.find((p) => plain(p.name) === plain(name!));

    let when: Date | null = null;
    if (!emergency) {
      when = typeof args.nextDate === "string" ? istToDate(args.nextDate) : null;
      if (!when) return fail('A valid `nextDate` ("YYYY-MM-DD HH:mm", Indian time) is required.');
    }
    const doctorName = text(args.doctor, 100);
    const settings = await getAppSettings("calls");

    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM cm_clients WHERE id = ${own.id} FOR UPDATE`;
      // Locked in the same order as in patients.ts: patient, then doctor
      if (known) await tx.$queryRaw`SELECT id FROM cm_patients WHERE id = ${known.id} FOR UPDATE`;
      const before = known ? await tx.patient.findFirst({ where: { id: known.id, clientId: own.id } }) : null;
      if (known && !before) return fail("This patient no longer exists. Book for a new patient.");
      if (!before && !verified) {
        // A number someone only says is no proof: never touch that client's patients.
        const same = await tx.patient.findMany({ where: { clientId: own.id }, select: { name: true } });
        if (same.some((p) => plain(p.name) === plain(name!))) {
          return fail("This can't be booked from a hidden number. Say the team will call back, and note the purpose.");
        }
      }

      let doctorId = before?.assignedDoctorId ?? null;
      if (doctorName) {
        const doctor = await findDoctor(doctorName);
        if ("error" in doctor) return fail(doctor.error);
        doctorId = doctor.id;
      }
      if (when) {
        const doctor = doctorId && (await tx.doctor.findUnique({ where: { id: doctorId }, include: { timings: true } }));
        if (!doctor || !doctor.active) return fail("`doctor` is required.");
        const issue = timingProblem(doctor, when);
        if (issue) return fail(issue);
        if (await isSlotTaken(tx, doctor, when, before?.id)) {
          return fail(`${doctor.name} is already booked at that time. Use get_doctors to offer another slot.`);
        }
      }

      const data = {
        assignedDoctorId: doctorId,
        ...(when ? { nextDate: when } : {}),
        ...(emergency ? { emergencyCase: true } : {}),
      };
      if (before) {
        const status = CLOSED.includes(before.status) ? ("followup" as const) : before.status;
        const patient = await tx.patient.update({
          where: { id: before.id },
          data: {
            ...data,
            status,
            // What the team wrote stays.
            ...(before.problem || !problem ? {} : { problem }),
            ...(before.age !== null || age === null ? {} : { age }),
            ...(when ? { nextCallAt: reminderAt({ ...before, status, nextDate: when }, settings), callAttempts: 0 } : {}),
          },
        });
        return { success: true as const, patient };
      }
      const hasSelf = (await tx.patient.count({ where: { clientId: own.id, relation: "self" } })) > 0;
      const said = RELATIONS.find((r) => r === args.relation) ?? (hasSelf ? "other" : "self");
      const patient = await tx.patient.create({
        data: {
          ...data,
          clientId: own.id,
          name: name!,
          relation: said === "self" && hasSelf ? "other" : said,
          age,
          problem,
          nextCallAt: when && reminderAt({ assignedUserId: null, status: "new", nextDate: when }, settings),
        },
      });
      return { success: true as const, patient };
    });
    if (!("patient" in result)) return result;

    const { patient } = result;
    let entry = patients.find((p) => p.id === patient.id);
    if (!entry) {
      entry = { ref: `P${patients.length + 1}`, id: patient.id, name: patient.name, relation: patient.relation };
      patients.push(entry);
    }
    state.bookingSaved = true;
    state.purpose ??= emergency ? `Emergency: ${problem ?? patient.name}` : `Appointment for ${patient.name}`;
    if (patient.relation === "self") state.callerName ??= patient.name;
    await updateCall({ patientId: patient.id, purpose: state.purpose, ...(state.callerName ? { callerName: state.callerName } : {}) });
    if (verified && patient.relation === "self" && !own.name) {
      client = await prisma.client.update({ where: { id: own.id }, data: { name: patient.name } });
    }
    console.log(`[tools] Booking saved for patient ${patient.id} (${emergency ? "emergency" : describeIST(when!)})`);
    return {
      success: true,
      patient: entry.ref,
      message: emergency ? "Emergency saved. They should come in now." : `Appointment saved for ${describeIST(when!)}.`,
    };
  }

  async function getPatientStatus(args: Record<string, any>) {
    if (!verified) return fail("Not possible from a hidden number. Ask them to call from their registered number.");
    const ref = text(args.patient, 20)?.toLowerCase();
    const entry = patients.find((p) => p.ref.toLowerCase() === ref);
    const patient =
      entry &&
      (await prisma.patient.findFirst({
        where: { id: entry.id, clientId: client!.id },
        select: { status: true, nextDate: true, assignedDoctor: { select: { name: true } } },
      }));
    if (!patient) return fail("This client has no such patient.");
    await updateCall({ patientId: entry.id });
    return {
      success: true,
      status: patient.status.replace("_", " "),
      nextVisit: patient.nextDate ? describeIST(patient.nextDate) : "none booked",
      doctor: patient.assignedDoctor?.name ?? "not assigned yet",
    };
  }

  const str = (description: string) => ({ type: "string", description });
  const tools: Tool[] = [
    {
      declaration: {
        name: "get_doctors",
        description: "Doctors with their timings, whether they are on duty now, and their free slots on a date.",
        parameters: {
          type: "object",
          properties: {
            date: str('"YYYY-MM-DD". Today when left out.'),
            search: str("Part of a doctor's name or speciality. All doctors when left out."),
          },
        },
      },
      handler: getDoctors,
    },
    {
      declaration: {
        name: "save_caller_info",
        description: "Saves the caller's name and the purpose of the call. Can be called again to correct it.",
        parameters: {
          type: "object",
          properties: {
            name: str("The caller's own name"),
            purpose: str("Why they called, in one English sentence"),
            ...(verified ? {} : { phone: str("Their 10-digit mobile number") }),
          },
        },
      },
      handler: saveCallerInfo,
    },
    {
      declaration: {
        name: "book_appointment",
        description: "Saves a visit the caller has agreed on: a new one, a changed one, or an emergency.",
        parameters: {
          type: "object",
          properties: {
            patient: str('The patient\'s code, like "P1", or "new"'),
            name: str("The patient's name. Required for a new patient."),
            relation: { type: "string", enum: RELATIONS, description: "What the new patient is to the caller; self = the caller" },
            age: { type: "integer", description: "The new patient's age in years" },
            problem: str("The problem in a few English words"),
            doctor: str("The doctor's name, exactly as listed"),
            nextDate: str('The agreed slot, "YYYY-MM-DD HH:mm" in Indian time. Leave out for an emergency.'),
            emergency: { type: "boolean", description: "true when they must come in right now" },
          },
          required: ["patient"],
        },
      },
      handler: bookAppointment,
    },
    {
      declaration: {
        name: "get_patient_status",
        description: "A patient's status, next visit and doctor. Only for a patient the caller has named.",
        parameters: {
          type: "object",
          properties: { patient: str('The patient\'s code, like "P1"') },
          required: ["patient"],
        },
      },
      handler: getPatientStatus,
    },
    {
      declaration: {
        name: "hangup_call",
        description: "Ends the phone call. Call it only after saying goodbye.",
        parameters: { type: "object", properties: {} },
      },
      endsCall: true,
      handler: async () => {
        const missing = [!state.callerName && "the caller's name", !state.purpose && "the purpose of the call"].filter(Boolean);
        const reason = bookingFailed
          ? "The booking is not saved yet. Fix it with book_appointment first."
          : missing.length
            ? `Ask for ${missing.join(" and ")} and save it with save_caller_info first.`
            : null;
        if (reason && refusedHangups++ < MAX_REFUSED_HANGUPS) return fail(reason);
        opts.onHangupRequested();
        return { success: true, message: "Ending the call now." };
      },
    },
  ];

  return { tools, state };
}
