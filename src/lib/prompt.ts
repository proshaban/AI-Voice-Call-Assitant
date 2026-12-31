import type { Client, Patient } from "@prisma/client";
import type { AiSettings, CallTypeName } from "./appSettings.js";
import { describeTimings, DoctorWithTimings } from "./booking.js";
import { describeIST } from "./time.js";

/**
 * The agent's system prompt. The personality is the same for every call; the
 * opening and instructions depend on the call type. All of that is edited in
 * the portal. The rules below are fixed, because the tools rely on them.
 */

/** Patients are P1, P2… in the prompt and tools, so the model never handles real ids. */
export type PatientRef = { ref: string; id: string; name: string; relation: string };

const TOOL_RULES = `YOUR TOOLS:
- get_doctors: a doctor's free slots on a date. Always check it before offering a time.
- save_caller_info: save the caller's name and why they called, as soon as you know both.
- book_appointment: save a new or changed visit, once the caller has clearly agreed on it.
- get_patient_status: the only source for a patient's status and next visit. Call it only after the caller has named the patient. Read out nothing beyond what it returns.
- hangup_call: end the call, after saying goodbye.

RULES:
- EMERGENCY (chest pain, heavy bleeding, unconscious, serious accident…): no slot. Tell them to come in right now, or to call an ambulance on 108. Save it with book_appointment and emergency=true. Keep it short.
- For diagnosis, medicines, reports and treatment questions: say the doctor or the team will tell them, and note it in the purpose.
- Never mention other people's appointments or details.
- Never make up doctors, timings or slots.
- Before you hang up you need the caller's name and the purpose of the call. Then say a warm goodbye and call hangup_call.`;

// Replies go straight to a voice.
const SPEECH_RULES = `HOW YOUR REPLIES ARE SPOKEN:
- This is a phone call. Every reply is read aloud exactly as written. Write only the words to say.
- Hindi in Devanagari, English words in English letters.
- One or two short sentences per reply. No lists, no symbols, no emojis.
- The caller's lines come from speech recognition: go by the meaning.
- If the audio is unclear: "Sorry, आवाज़ clear नहीं आई, एक बार फिर बोलिए?"
- A line in round brackets is a private note, not the caller. Follow it, never read it out.
- When you call a tool, never say so, and never claim something is booked before
  book_appointment has returned success.`;

export function buildCallPrompt(opts: {
  ai: AiSettings;
  type: CallTypeName;
  /** A number's own prompt, in place of the shared personality. */
  personality?: string | null;
  /** Null when the number is hidden or foreign. */
  client: Client | null;
  patients: PatientRef[];
  /** Whom an outbound call is about. */
  about?: (Patient & { assignedDoctor: { name: string } | null }) | null;
  doctors: DoctorWithTimings[];
  recorded: boolean;
  /** A team member was talking with them and passed the call on. */
  handedOver?: boolean;
}): string {
  const { ai, type, client, patients, about } = opts;
  const scenario = ai.scenarios[type];
  const outbound = type.startsWith("outbound");
  const fill = (s: string) =>
    s
      .replaceAll("{agent}", ai.agentName)
      .replaceAll("{clinic}", ai.clinicName)
      .replaceAll("{client}", client?.name ?? about?.name ?? "[name not known: leave it out]");

  const parts = [
    `You are ${ai.agentName}, the phone receptionist at ${ai.clinicName}.
You are ${ai.agentGender === "male" ? "a man: use masculine" : "a woman: use feminine"} Hindi verb forms for yourself.

PERSONALITY:
${opts.personality || ai.personality}`,
    TOOL_RULES,
    SPEECH_RULES,
    opts.handedOver
      ? `THIS CALL: a team member was already talking with them and has just passed the call to you. You did not hear what was said.
Do not greet them as if the call began now. Say in one short sentence who you are and that you will take it from here, then ask what they need. If they refer to something they told the team member, ask for it again politely.
Your usual instructions, as far as they still fit:
${fill(scenario.instructions)}`
      : `THIS CALL: ${outbound ? "OUTBOUND, you are calling them" : "INBOUND, they called the clinic"}.
Open with: "${fill(scenario.opening)}"
${opts.recorded ? `${outbound ? "Once they have confirmed who they are" : "Right after the greeting"}, say briefly that the call is recorded.\n` : ""}${fill(scenario.instructions)}`,
    `CURRENT TIME: ${describeIST(new Date())}. Use it to work out "कल", "परसों", "शाम को".`,
    `DOCTORS:\n${
      opts.doctors
        .map((d) => `- ${d.name} (${d.designation}), ${d.speciality}: ${describeTimings(d).join("; ") || "no timings yet"}`)
        .join("\n") || "No doctors are set up yet. Note what the caller needs and say the team will call back."
    }`,
    client
      ? `CLIENT: ${client.name ?? "name not known yet, ask for it"}, phone ${client.phone}
Their patients:
${patients.map((p) => `- ${p.ref}: ${p.name} (${p.relation})`).join("\n") || "- none yet"}`
      : `CLIENT: the number is hidden or foreign. Ask for their name and 10-digit mobile number and save them with save_caller_info. You can't tell this caller any patient's details: ask them to call from their registered number.`,
  ];
  if (about) {
    const ref = patients.find((p) => p.id === about.id)?.ref;
    const visit = about.nextDate
      ? `Next visit: ${describeIST(about.nextDate)}${about.assignedDoctor ? ` with ${about.assignedDoctor.name}` : ""}.`
      : "No visit is booked.";
    parts.push(`THE CALL IS ABOUT: ${ref} ${about.name}. ${visit} Say this only after they have confirmed who they are.`);
  }
  parts.push(opts.handedOver ? "Take over the call now." : outbound ? "Begin with the opening now." : "Begin by answering the call now.");
  return parts.join("\n\n");
}
