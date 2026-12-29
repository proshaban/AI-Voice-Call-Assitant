import { prisma } from "./prisma.js";
import { toIST } from "./prompt.js";
import type { Tool } from "./sarvam/session.js";

/**
 * Minimal tools for the hospital receptionist agent — just two:
 *   book_appointment — saves/updates the patient's booking (new or reschedule)
 *   hangup_call       — ends the call (provider hangup handled by callSession)
 */

const VALID_TREATMENTS = [
  "cardiology",
  "general_physician",
  "orthopedics",
  "gynecology",
  "child_birth",
] as const;
const VALID_TYPES = ["regular", "emergency"] as const;

// "YYYY-MM-DD HH:mm" (IST) → UTC Date. Invalid input → null.
function istToDate(s: string): Date | null {
  const m = s.trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?$/);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}:00+05:30`);
  return isNaN(d.getTime()) ? null : d;
}

/** Why a checkup can't be booked at this time, or null when it can. */
function slotProblem(slot: Date): string | null {
  if (slot.getTime() < Date.now()) return "That time is in the past. Agree on a future slot.";
  const ist = toIST(slot);
  if (ist.getUTCDay() === 0) return "No checkups on Sunday. Offer Monday or Tuesday.";
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (minutes < 10 * 60 || minutes > 19 * 60 + 30 || minutes % 30 !== 0) {
    return "Checkup slots start every 30 minutes from 10:00 to 19:30 IST.";
  }
  return null;
}

export type CallToolsState = {
  bookingSaved: boolean;
};

export function buildCallTools(opts: {
  patientId: string;
  onHangupRequested: () => void;
}): { tools: Tool[]; state: CallToolsState } {
  const state: CallToolsState = { bookingSaved: false };

  // The last booking attempt failed, so the caller may think a visit is booked.
  let bookingFailed = false;
  let refusedHangups = 0;

  async function bookAppointment(args: Record<string, any>) {
    bookingFailed = true;
    const result = await saveBooking(args);
    bookingFailed = !result.success;
    return result;
  }

  async function saveBooking(args: Record<string, any>) {
    const { name, treatment, type, nextDate, doctor } = args;

    if (!VALID_TREATMENTS.includes(treatment)) {
      return { success: false, error: "A valid `treatment` is required." };
    }
    if (!doctor || typeof doctor !== "string" || !doctor.trim()) {
      return { success: false, error: "`doctor` (name) is required." };
    }

    const bookingType = VALID_TYPES.includes(type) ? type : "regular";
    const parsedNextDate =
      bookingType === "regular" && typeof nextDate === "string" ? istToDate(nextDate) : null;

    if (bookingType === "regular" && !parsedNextDate) {
      return {
        success: false,
        error: 'A valid `nextDate` ("YYYY-MM-DD HH:mm" IST) is required for a regular booking.',
      };
    }

    const problem = parsedNextDate && slotProblem(parsedNextDate);
    if (problem) return { success: false, error: problem };

    await prisma.patient.update({
      where: { id: opts.patientId },
      data: {
        treatment,
        type: bookingType,
        doctor: doctor.trim(),
        nextDate: parsedNextDate,
        ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}),
      },
    });

    state.bookingSaved = true;
    console.log(
      `[patient-tools] Booking saved for patient ${opts.patientId} (treatment=${treatment} type=${bookingType} doctor=${doctor} nextDate=${nextDate ?? "-"})`,
    );
    return { success: true, message: "Appointment saved." };
  }

  const tools: Tool[] = [
    {
      declaration: {
        name: "book_appointment",
        description:
          "MUST be called once at the end of every call, before hangup_call. " +
          "Saves the agreed appointment (new booking or reschedule) onto the patient record.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Patient's name, if newly learned" },
            treatment: {
              type: "string",
              description:
                "Specialty: cardiology | general_physician | orthopedics | gynecology | child_birth",
            },
            type: {
              type: "string",
              description: "Booking type: regular | emergency",
            },
            nextDate: {
              type: "string",
              description:
                'Scheduled slot "YYYY-MM-DD HH:mm" (IST). Required for a regular booking, omit for emergency.',
            },
            doctor: {
              type: "string",
              description: "Name of the doctor assigned, from the duty roster.",
            },
          },
          required: ["treatment", "doctor"],
        },
      },
      handler: bookAppointment,
    },
    {
      declaration: {
        name: "hangup_call",
        description:
          "End the phone call. Call ONLY after saying goodbye AND after book_appointment succeeded.",
        parameters: { type: "object", properties: {} },
      },
      endsCall: true,
      handler: async () => {
        if (bookingFailed && refusedHangups++ < 2) {
          return {
            success: false,
            error: "The booking is not saved yet. Fix it with book_appointment first.",
          };
        }
        opts.onHangupRequested();
        return { success: true, message: "Ending the call now." };
      },
    },
  ];

  return { tools, state };
}
