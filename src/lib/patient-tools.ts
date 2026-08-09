import { Type } from "@google/genai";
import { prisma } from "./prisma.js";
import type { LiveTool } from "./gemini.js";

/**
 * Minimal Gemini Live tools for the hospital receptionist agent — just two:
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

export type CallToolsState = {
  bookingSaved: boolean;
  hangupRequested: boolean;
};

export function buildCallTools(opts: {
  patientId: string;
  onHangupRequested: () => void;
}): { tools: LiveTool[]; state: CallToolsState } {
  const state: CallToolsState = { bookingSaved: false, hangupRequested: false };

  async function bookAppointment(args: Record<string, any>) {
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

  const tools: LiveTool[] = [
    {
      declaration: {
        name: "book_appointment",
        description:
          "MUST be called once at the end of every call, before hangup_call. " +
          "Saves the agreed appointment (new booking or reschedule) onto the patient record.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING, description: "Patient's name, if newly learned" },
            treatment: {
              type: Type.STRING,
              description:
                "Specialty: cardiology | general_physician | orthopedics | gynecology | child_birth",
            },
            type: {
              type: Type.STRING,
              description: "Booking type: regular | emergency",
            },
            nextDate: {
              type: Type.STRING,
              description:
                'Scheduled slot "YYYY-MM-DD HH:mm" (IST). Required for a regular booking, omit for emergency.',
            },
            doctor: {
              type: Type.STRING,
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
        parameters: { type: Type.OBJECT, properties: {} },
      },
      handler: async () => {
        state.hangupRequested = true;
        opts.onHangupRequested();
        return { success: true, message: "Ending the call now." };
      },
    },
  ];

  return { tools, state };
}
