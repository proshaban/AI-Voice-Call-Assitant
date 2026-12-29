import { CallType, Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prepareAiCall } from "../lib/aiCall.js";
import { CALL_LIMITS, DEFAULT_AI, DEFAULT_CALLS, getAppSettings, patchAppSettings } from "../lib/appSettings.js";
import { registerCall } from "../lib/callRegistry.js";
import { HttpError, ok, route } from "../lib/http.js";
import { need } from "../lib/permissions.js";
import { normalizePhone } from "../lib/phone.js";
import { checkPlivoCreds, getPlivoCreds } from "../lib/plivo.js";
import { prisma } from "../lib/prisma.js";
import { describeSecrets, getSecret, SECRET_NAMES, setSecret } from "../lib/secrets.js";
import { assertVoiceExists, checkSarvamKey } from "../lib/sarvam/check.js";
import { getSettingsForNumber, getSharedSettings, saveSharedSettings } from "../lib/sarvam/config.js";
import { applyPatch, SETTINGS_OPTIONS, SettingsError } from "../lib/sarvam/settings.js";

export const settingsRouter = Router();

// Reading needs settings.view, every change settings.manage.
settingsRouter.use((req, res, next) => need(req.method === "GET" ? "settings.view" : "settings.manage")(req, res, next));

// ── The agent: name, personality, prompts per call type ───────────────────

settingsRouter.get("/ai", route(async (_req, res) => ok(res, await getAppSettings("ai"))));
settingsRouter.get("/ai/defaults", (_req, res) => ok(res, DEFAULT_AI));

// Body: only what changes, e.g. { "scenarios": { "inbound_new": { "opening": "…" } } }
settingsRouter.patch("/ai", route(async (req, res) => ok(res, await patchAppSettings("ai", req.body))));

// ── Calls: hours, retries, dialer ─────────────────────────────────────────

settingsRouter.get("/calls", route(async (_req, res) => ok(res, await getAppSettings("calls"))));
settingsRouter.get("/calls/options", (_req, res) => ok(res, { limits: CALL_LIMITS, defaults: DEFAULT_CALLS }));

settingsRouter.patch(
  "/calls",
  route(async (req, res) => {
    const before = await getAppSettings("calls");
    const after = await patchAppSettings("calls", req.body);
    if (after.followupLeadMinutes !== before.followupLeadMinutes) {
      // Reminders already planned move along; first calls and retries stay.
      await prisma.$executeRaw`
        UPDATE cm_patients SET next_call_at = next_date - make_interval(mins => ${after.followupLeadMinutes}::int)
        WHERE next_call_at = next_date - make_interval(mins => ${before.followupLeadMinutes}::int)`;
    }
    ok(res, after);
  }),
);

// ── Voice: Sarvam's speech and language models ───────────────────────────────────────────────────────

settingsRouter.get("/voice/options", (_req, res) => ok(res, SETTINGS_OPTIONS));

settingsRouter.get("/voice", route(async (_req, res) => ok(res, await getSharedSettings())));

// Body: only what changes, e.g. { "tts": { "pace": 1.2 } }
settingsRouter.patch(
  "/voice",
  route(async (req, res) => {
    const settings = applyPatch(await getSharedSettings(), req.body);
    await assertVoiceExists(settings.tts, await getSecret("sarvamApiKey"));

    // A number's own settings sit on top of these, so the pair must still fit.
    const numbers = await prisma.phoneNumber.findMany({
      where: { settings: { not: Prisma.DbNull } },
    });
    for (const n of numbers) {
      try {
        applyPatch(settings, n.settings);
      } catch (err) {
        throw new SettingsError(
          `This doesn't fit the own settings of ${n.number} (${n.label}): ${(err as Error).message}`,
        );
      }
    }
    await saveSharedSettings(settings);
    ok(res, settings);
  }),
);

// ── API keys ──────────────────────────────────────────────────────────────

const keysSchema = z
  .strictObject(
    Object.fromEntries(
      SECRET_NAMES.map((n) => [n, z.string().trim().min(8).max(500).optional()]),
    ) as Record<(typeof SECRET_NAMES)[number], z.ZodOptional<z.ZodString>>,
  )
  .refine((keys) => Object.values(keys).some(Boolean), `Send at least one of: ${SECRET_NAMES.join(", ")}`);

settingsRouter.get("/keys", route(async (_req, res) => ok(res, await describeSecrets())));

settingsRouter.put(
  "/keys",
  route(async (req, res) => {
    const keys = keysSchema.parse(req.body);
    for (const name of SECRET_NAMES) if (keys[name]) await setSecret(name, keys[name]);
    ok(res, await describeSecrets());
  }),
);

settingsRouter.post(
  "/keys/test",
  route(async (_req, res) => {
    const notSet = { ok: false, error: "Not set" };
    const [sarvamKey, plivo] = await Promise.all([getSecret("sarvamApiKey"), getPlivoCreds()]);
    const [sarvamResult, plivoResult] = await Promise.all([
      sarvamKey ? checkSarvamKey(sarvamKey) : notSet,
      plivo ? checkPlivoCreds(plivo) : notSet,
    ]);
    ok(res, { sarvam: sarvamResult, plivo: plivoResult });
  }),
);

// ── Phone numbers ─────────────────────────────────────────────────────────

const numberFields = z.strictObject({
  number: z.string().trim().regex(/^\+?[\d\s()-]{8,20}$/, "is not a phone number"),
  label: z.string().trim().min(1).max(100),
  active: z.boolean(),
  prompt: z.string().trim().min(1).max(20000).nullable(),
  settings: z.record(z.string(), z.unknown()).nullable(),
});
const newNumberSchema = numberFields.partial({ active: true, prompt: true, settings: true });
const changeNumberSchema = numberFields.partial();

/** Checks a number's fields and turns them into database values. */
async function numberData<T extends z.infer<typeof changeNumberSchema>>(input: T) {
  const { settings, number, ...rest } = input;
  if (settings) {
    const merged = applyPatch(await getSharedSettings(), settings);
    await assertVoiceExists(merged.tts, await getSecret("sarvamApiKey"));
  }
  return {
    ...rest,
    ...(number !== undefined ? { number: normalizePhone(number) } : {}),
    ...(settings !== undefined
      ? { settings: settings === null ? Prisma.DbNull : (settings as Prisma.InputJsonObject) }
      : {}),
  };
}

settingsRouter.get(
  "/numbers",
  route(async (_req, res) => ok(res, await prisma.phoneNumber.findMany({ orderBy: { createdAt: "asc" } }))),
);

settingsRouter.post(
  "/numbers",
  route(async (req, res) => {
    const input = newNumberSchema.parse(req.body);
    const data = await numberData(input);
    ok(
      res,
      await prisma.phoneNumber.create({
        data: { ...data, label: input.label, number: normalizePhone(input.number) },
      }),
      201,
    );
  }),
);

settingsRouter.patch(
  "/numbers/:id",
  route(async (req, res) => {
    const data = await numberData(changeNumberSchema.parse(req.body));
    ok(res, await prisma.phoneNumber.update({ where: { id: req.params.id }, data }));
  }),
);

settingsRouter.delete(
  "/numbers/:id",
  route(async (req, res) => {
    await prisma.phoneNumber.delete({ where: { id: req.params.id } });
    ok(res, null);
  }),
);

// ── Browser test call ─────────────────────────────────────────────────────

const testCallSchema = z.strictObject({
  patientId: z.string(),
  /** Use this number's prompt and settings. */
  numberId: z.string().optional(),
  /** Which kind of call to try out. */
  type: z.enum(CallType).default("inbound_followup"),
});

// Returns a one-time token for WS /api/calls/monitor?token=…
settingsRouter.post(
  "/test-call",
  need("patients.view", "patients.view_all"),
  route(async (req, res) => {
    const input = testCallSchema.parse(req.body);
    const [patient, number, sarvamApiKey] = await Promise.all([
      prisma.patient.findUnique({ where: { id: input.patientId }, include: { client: true } }),
      input.numberId ? prisma.phoneNumber.findUnique({ where: { id: input.numberId } }) : null,
      getSecret("sarvamApiKey"),
    ]);
    if (!patient) throw new HttpError(404, "Patient not found");
    if (input.numberId && !number) throw new HttpError(404, "Number not found");
    if (!sarvamApiKey) throw new HttpError(409, "Set the Sarvam key first");
    const { client, ...about } = patient;
    const ai = await prepareAiCall({
      type: input.type,
      client,
      about: input.type.startsWith("outbound") ? about : null,
      number,
    });
    const token = registerCall({
      kind: "browser",
      ai,
      info: { patient: { name: patient.name, phone: client.phone }, callType: input.type },
    });
    ok(res, { token });
  }),
);
