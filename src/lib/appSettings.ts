import { z } from "zod";
import { prisma } from "./prisma.js";
import { SettingsError } from "./sarvam/settings.js";
import { HHMM, istParts } from "./time.js";

/** What the portal's Settings pages change: how the AI talks, and when calls are made. */

export const CALL_TYPES = ["inbound_new", "inbound_followup", "outbound_new", "outbound_followup"] as const;
export type CallTypeName = (typeof CALL_TYPES)[number];

// ── AI ────────────────────────────────────────────────────────────────────

const text = (max: number) => z.string().trim().min(1).max(max);
const scenario = z.strictObject({
  /** First words. {agent}, {clinic} and {client} are filled in. */
  opening: text(1000),
  /** How to run this kind of call. */
  instructions: text(8000),
});

const aiSchema = z.strictObject({
  clinicName: text(120),
  agentName: text(60),
  /** Hindi verbs depend on it. */
  agentGender: z.enum(["male", "female"]),
  personality: text(20000),
  /** Say in the opening that the call is recorded. */
  recordingNotice: z.boolean(),
  scenarios: z.strictObject({
    inbound_new: scenario,
    inbound_followup: scenario,
    outbound_new: scenario,
    outbound_followup: scenario,
  }),
});
export type AiSettings = z.infer<typeof aiSchema>;

export const DEFAULT_AI: AiSettings = {
  clinicName: "Sanjeevani Multispeciality Hospital",
  agentName: "Ravi",
  agentGender: "male",
  personality: `- Warm, calm and reassuring, especially with anxious or emergency callers.
- Default to Hinglish; mirror the caller's language (Hindi or English).
- Short, natural sentences. One question at a time.
- Don't bring up that you are an AI, but if someone sincerely asks, say honestly that you are the clinic's AI assistant.
- Never give a diagnosis, medicine advice or test results. The doctor or the team does that.`,
  recordingNotice: true,
  scenarios: {
    inbound_new: {
      opening: "नमस्ते, {clinic} में आपका स्वागत है, मैं {agent}। बताइए, कैसे मदद कर सकता हूँ?",
      instructions: `First-time caller. Let them explain why they are calling, and ask their name.
Find out who the patient is (themselves or someone else), the patient's name and age, and the problem.
Suggest a fitting doctor, agree on a day and a free slot, and book it.`,
    },
    inbound_followup: {
      opening: "नमस्ते {client}, {clinic} से {agent}। बताइए, कैसे मदद कर सकता हूँ?",
      instructions: `This client is known. Find out which patient the call is about, and what they need:
a new time for the visit, the patient's status, a doctor's timings, or a new patient.
If they want something medical, note it as the purpose and say the team or doctor will get back to them.`,
    },
    outbound_new: {
      opening: "नमस्ते, क्या मेरी बात {client} से हो रही है?",
      instructions: `You are calling this client for the first time. Until they confirm who they are, say only your name and the clinic's.
Then ask if it is a good time, what help the patient needs, and offer to book a visit with a fitting doctor.
If it is a bad time or a wrong number, apologise, note it as the purpose, and end the call.`,
    },
    outbound_followup: {
      opening: "नमस्ते, क्या मेरी बात {client} से हो रही है?",
      instructions: `You are calling about a visit that is coming up. Until they confirm who they are, say only your name and the clinic's.
Then remind them of the visit and ask if they can come. If not, agree on another free slot and book it.
Ask if there is anything the doctor should know beforehand, and note it.`,
    },
  },
};

// ── Calls ─────────────────────────────────────────────────────────────────

const hhmm = z.string().regex(HHMM, 'must be a time like "09:30"');
const range = z.strictObject({ start: hhmm, end: hhmm }).refine((r) => r.start < r.end, "start must be before end");
const int = (min: number, max: number) => z.number().int().min(min).max(max);

export const CALL_LIMITS = {
  retryCount: [0, 10],
  retryGapMinutes: [1, 1440],
  firstCallDelayMinutes: [0, 1440],
  followupLeadMinutes: [0, 10080],
  maxConcurrentCalls: [1, 20],
  maxCallMinutes: [1, 60],
  ringTimeoutSeconds: [10, 60],
  memberRingSeconds: [5, 45],
} as const;
const limited = (key: keyof typeof CALL_LIMITS) => int(CALL_LIMITS[key][0], CALL_LIMITS[key][1]);

const callsSchema = z.strictObject({
  /** Off: the AI neither answers nor makes calls, only the team does. */
  aiEnabled: z.boolean(),
  /** Clinic opening times, Sunday first. */
  businessHours: z
    .array(z.strictObject({ open: z.boolean(), start: hhmm, end: hhmm }).refine((d) => d.start < d.end, "start must be before end"))
    .length(7),
  /** When the AI may call people. */
  outboundWindow: range,
  /** 0 = Sunday … 6 = Saturday */
  outboundDays: z.array(int(0, 6)).max(7),
  /** The pause switch for automatic AI calls. */
  autoDialerEnabled: z.boolean(),
  /** Tries after the first one. */
  retryCount: limited("retryCount"),
  retryGapMinutes: limited("retryGapMinutes"),
  /** From adding a patient in the portal to the AI's first call. */
  firstCallDelayMinutes: limited("firstCallDelayMinutes"),
  /** How long before nextDate the AI calls. */
  followupLeadMinutes: limited("followupLeadMinutes"),
  maxConcurrentCalls: limited("maxConcurrentCalls"),
  maxCallMinutes: limited("maxCallMinutes"),
  ringTimeoutSeconds: limited("ringTimeoutSeconds"),
  /** Ring the team's portals before the AI answers. Always so while the AI is off. */
  ringMemberFirst: z.boolean(),
  memberRingSeconds: limited("memberRingSeconds"),
  recordingEnabled: z.boolean(),
});
export type CallSettings = z.infer<typeof callsSchema>;

export const DEFAULT_CALLS: CallSettings = {
  aiEnabled: true,
  businessHours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ open: day !== 0, start: "10:00", end: "20:00" })),
  outboundWindow: { start: "10:00", end: "18:00" },
  outboundDays: [1, 2, 3, 4, 5, 6],
  autoDialerEnabled: false,
  retryCount: 3,
  retryGapMinutes: 60,
  firstCallDelayMinutes: 5,
  followupLeadMinutes: 1440,
  maxConcurrentCalls: 2,
  maxCallMinutes: 15,
  ringTimeoutSeconds: 30,
  ringMemberFirst: false,
  memberRingSeconds: 20,
  recordingEnabled: true,
};

// ── Load and save ─────────────────────────────────────────────────────────

const SCHEMAS = { ai: aiSchema, calls: callsSchema };
const DEFAULTS = { ai: DEFAULT_AI, calls: DEFAULT_CALLS };
type Values = { ai: AiSettings; calls: CallSettings };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Objects are merged, everything else (also lists) is replaced. */
function merge(base: unknown, patch: unknown): unknown {
  if (!isObject(base) || !isObject(patch)) return patch;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "__proto__") continue;
    out[key] = Object.hasOwn(base, key) ? merge(base[key], value) : value;
  }
  return out;
}

export async function getAppSettings<K extends keyof Values>(key: K): Promise<Values[K]> {
  const row = await prisma.appSetting.findUnique({ where: { key } });
  if (!row) return DEFAULTS[key] as Values[K];
  // On top of the defaults, so rows saved before a new setting existed still load.
  const result = SCHEMAS[key].safeParse(merge(DEFAULTS[key], row.value));
  if (result.success) return result.data as Values[K];
  console.error(`[settings] Saved "${key}" settings are invalid, using defaults:`, result.error.message);
  return DEFAULTS[key] as Values[K];
}

export async function patchAppSettings<K extends keyof Values>(key: K, patch: unknown): Promise<Values[K]> {
  if (!isObject(patch)) throw new SettingsError("Send an object with the settings to change");
  const value = SCHEMAS[key].parse(merge(await getAppSettings(key), patch));
  await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  return value as Values[K];
}

export function isClinicOpen(s: CallSettings, now = new Date()): boolean {
  const { weekday, time } = istParts(now);
  const day = s.businessHours[weekday];
  return day.open && time >= day.start && time < day.end;
}

export function mayCallNow(s: CallSettings, now = new Date()): boolean {
  const { weekday, time } = istParts(now);
  return s.outboundDays.includes(weekday) && time >= s.outboundWindow.start && time < s.outboundWindow.end;
}
