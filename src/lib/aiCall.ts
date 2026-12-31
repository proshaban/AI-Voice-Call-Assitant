import type { Client, Patient, PhoneNumber } from "@prisma/client";
import { CallTypeName, getAppSettings } from "./appSettings.js";
import { prisma } from "./prisma.js";
import { buildCallPrompt, PatientRef } from "./prompt.js";
import { getSettingsForNumber } from "./sarvam/config.js";
import type { SarvamSettings } from "./sarvam/settings.js";
import { getSecret } from "./secrets.js";

/** Everything the AI needs for one call, read before it starts. */
export type AiCall = {
  type: CallTypeName;
  /** Null when the number is hidden or foreign. */
  client: Client | null;
  patients: PatientRef[];
  /** Whom an outbound call is about. */
  patientId: string | null;
  systemPrompt: string;
  /** Snapshot: changes in the portal apply from the next call. */
  settings: SarvamSettings;
  apiKey: string;
  maxCallMs: number;
  /** A team member talked first and passed the call on. */
  handedOver: boolean;
};

export async function prepareAiCall(opts: {
  type: CallTypeName;
  client: Client | null;
  about?: Patient | null;
  number?: PhoneNumber | null;
  handedOver?: boolean;
}): Promise<AiCall> {
  const { type, client, number } = opts;
  const [apiKey, ai, calls, settings, doctors, rows] = await Promise.all([
    getSecret("sarvamApiKey"),
    getAppSettings("ai"),
    getAppSettings("calls"),
    getSettingsForNumber(number?.settings),
    prisma.doctor.findMany({ where: { active: true }, include: { timings: true }, orderBy: { name: "asc" } }),
    client
      ? prisma.patient.findMany({
          where: { clientId: client.id },
          include: { assignedDoctor: { select: { name: true } } },
          orderBy: { createdAt: "asc" },
        })
      : [],
  ]);
  if (!apiKey) throw new Error("The Sarvam key is not set in the settings");

  const patients = rows.map((p, i) => ({ ref: `P${i + 1}`, id: p.id, name: p.name, relation: p.relation }));
  return {
    type,
    client,
    patients,
    patientId: opts.about?.id ?? null,
    systemPrompt: buildCallPrompt({
      ai,
      type,
      personality: number?.prompt,
      client,
      patients,
      about: opts.about && rows.find((p) => p.id === opts.about!.id),
      doctors,
      recorded: ai.recordingNotice && calls.recordingEnabled,
      handedOver: opts.handedOver,
    }),
    settings,
    apiKey,
    maxCallMs: calls.maxCallMinutes * 60e3,
    handedOver: opts.handedOver ?? false,
  };
}

/** What kind of call this is, from what we know of the client. */
export async function callType(direction: "inbound" | "outbound", clientId: string | null): Promise<CallTypeName> {
  if (!clientId) return `${direction}_new`;
  if (direction === "inbound") {
    return (await prisma.patient.count({ where: { clientId } })) ? "inbound_followup" : "inbound_new";
  }
  const [talked, noted] = await Promise.all([
    prisma.call.count({ where: { clientId, status: { in: ["hangup", "normal_hangup"] } } }),
    prisma.summary.count({ where: { clientId } }),
  ]);
  return talked || noted ? "outbound_followup" : "outbound_new";
}
