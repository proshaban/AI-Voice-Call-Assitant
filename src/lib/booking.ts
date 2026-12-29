import { Doctor, DoctorTiming, PatientStatus, Prisma } from "@prisma/client";
import type { CallSettings } from "./appSettings.js";
import { prisma } from "./prisma.js";
import { istDayStart, istParts, toHHMM, toMinutes, WEEKDAYS } from "./time.js";

/** Doctors' free slots, and when a patient is due for a call. */

type Db = Prisma.TransactionClient;
export type DoctorWithTimings = Doctor & { timings: DoctorTiming[] };

/** Patients the AI no longer calls, and whose old visit blocks no slot. */
export const CLOSED: PatientStatus[] = ["completed", "referred"];

const shiftsOn = (doctor: DoctorWithTimings, weekday: number) =>
  doctor.timings.filter((t) => t.weekday === weekday).sort((a, b) => a.start.localeCompare(b.start));

/** All slot starts of a day, in minutes. A slot must end within the shift. */
function daySlots(doctor: DoctorWithTimings, weekday: number): number[] {
  const slots = new Set<number>();
  for (const shift of shiftsOn(doctor, weekday)) {
    for (let m = toMinutes(shift.start); m + doctor.slotMinutes <= toMinutes(shift.end); m += doctor.slotMinutes) {
      slots.add(m);
    }
  }
  return [...slots].sort((a, b) => a - b);
}

/** Free slots ("HH:mm") on an Indian calendar day. */
export async function freeSlots(doctor: DoctorWithTimings, date: string, now = new Date()): Promise<string[]> {
  const dayStart = new Date(`${date}T00:00:00+05:30`);
  const booked = await prisma.patient.findMany({
    where: {
      assignedDoctorId: doctor.id,
      status: { notIn: CLOSED },
      nextDate: { gte: dayStart, lt: istDayStart(dayStart, 1) },
    },
    select: { nextDate: true },
  });
  const taken = booked.map((p) => toMinutes(istParts(p.nextDate!).time));
  return daySlots(doctor, istParts(dayStart).weekday)
    .filter((m) => dayStart.getTime() + m * 60e3 > now.getTime())
    .filter((m) => taken.every((t) => Math.abs(t - m) >= doctor.slotMinutes))
    .map(toHHMM);
}

export const describeTimings = (doctor: DoctorWithTimings) =>
  WEEKDAYS.flatMap((name, day) => {
    const shifts = shiftsOn(doctor, day);
    return shifts.length ? [`${name} ${shifts.map((s) => `${s.start}-${s.end}`).join(", ")}`] : [];
  });

export function isOnDuty(doctor: DoctorWithTimings, now = new Date()): boolean {
  const { weekday, time } = istParts(now);
  return shiftsOn(doctor, weekday).some((s) => time >= s.start && time < s.end);
}

/** Why the doctor can't be visited at this time by their timings, or null when they can. */
export function timingProblem(doctor: DoctorWithTimings, when: Date, now = new Date()): string | null {
  if (when <= now) return "That time is in the past. Agree on a future slot.";
  const { weekday, time } = istParts(when);
  const slots = daySlots(doctor, weekday);
  if (!slots.length) {
    return `${doctor.name} is not available on ${WEEKDAYS[weekday]}. Available: ${describeTimings(doctor).join("; ") || "no timings set"}.`;
  }
  if (when.getTime() % 60e3 || !slots.includes(toMinutes(time))) {
    return `${doctor.name} has no slot at ${time} on ${WEEKDAYS[weekday]}. Use get_doctors with the date to see the free slots.`;
  }
  return null;
}

/**
 * Whether another patient already has this doctor at this time. Holds a lock on
 * the doctor until the transaction ends, so two bookings can't both see it free.
 */
export async function isSlotTaken(tx: Db, doctor: Doctor, when: Date, exceptPatientId?: string): Promise<boolean> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"doctor:" + doctor.id}))`;
  const slot = doctor.slotMinutes * 60e3;
  const other = await tx.patient.findFirst({
    where: {
      assignedDoctorId: doctor.id,
      status: { notIn: CLOSED },
      nextDate: { gt: new Date(when.getTime() - slot), lt: new Date(when.getTime() + slot) },
      ...(exceptPatientId ? { id: { not: exceptPatientId } } : {}),
    },
    select: { id: true },
  });
  return other !== null;
}

/**
 * When the AI should call this patient by itself, or null for never. A reminder
 * whose time has already passed is dropped: they have only just agreed on the visit.
 */
export function reminderAt(
  p: { assignedUserId: string | null; status: PatientStatus; nextDate: Date | null },
  settings: CallSettings,
  now = new Date(),
): Date | null {
  if (p.assignedUserId || CLOSED.includes(p.status) || !p.nextDate) return null;
  const at = new Date(p.nextDate.getTime() - settings.followupLeadMinutes * 60e3);
  return at > now ? at : null;
}
