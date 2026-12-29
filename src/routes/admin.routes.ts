import { Router, Request, Response, NextFunction, RequestHandler } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { login, requireAdmin } from "../lib/adminAuth.js";
import { registerCall } from "../lib/callRegistry.js";
import { normalizePhone } from "../lib/phone.js";
import { checkPlivoCreds, getPlivoCreds } from "../lib/plivo.js";
import { prisma } from "../lib/prisma.js";
import { buildInboundPrompt } from "../lib/prompt.js";
import { describeSecrets, getSecret, SECRET_NAMES, setSecret } from "../lib/secrets.js";
import { assertVoiceExists, checkSarvamKey } from "../lib/sarvam/check.js";
import { getSettingsForNumber, getSharedSettings, saveSharedSettings } from "../lib/sarvam/config.js";
import { applyPatch, SETTINGS_OPTIONS, SettingsError } from "../lib/sarvam/settings.js";

export const adminRouter = Router();

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const route =
  (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next: NextFunction) =>
    handler(req, res).catch(next);

const ok = (res: Response, data: unknown, status = 200) =>
  res.status(status).json({ success: true, data });

adminRouter.post("/login", (req, res) => {
  const result = login(req.body?.username, req.body?.password, req.ip ?? "");
  if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
  return ok(res, { token: result.token, expiresAt: result.expiresAt });
});

adminRouter.use(requireAdmin);

// ── Sarvam settings ───────────────────────────────────────────────────────

adminRouter.get("/sarvam-config/options", (_req, res) => ok(res, SETTINGS_OPTIONS));

adminRouter.get("/sarvam-config", route(async (_req, res) => ok(res, await getSharedSettings())));

// Body: only what changes, e.g. { "tts": { "pace": 1.2 } }
adminRouter.patch(
  "/sarvam-config",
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

adminRouter.get("/keys", route(async (_req, res) => ok(res, await describeSecrets())));

adminRouter.put(
  "/keys",
  route(async (req, res) => {
    const keys = keysSchema.parse(req.body);
    for (const name of SECRET_NAMES) if (keys[name]) await setSecret(name, keys[name]);
    ok(res, await describeSecrets());
  }),
);

adminRouter.post(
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

adminRouter.get(
  "/numbers",
  route(async (_req, res) => ok(res, await prisma.phoneNumber.findMany({ orderBy: { createdAt: "asc" } }))),
);

adminRouter.post(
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

adminRouter.patch(
  "/numbers/:id",
  route(async (req, res) => {
    const data = await numberData(changeNumberSchema.parse(req.body));
    ok(res, await prisma.phoneNumber.update({ where: { id: req.params.id }, data }));
  }),
);

adminRouter.delete(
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
  /** Force the returning-patient (true) or new-caller (false) prompt. */
  known: z.boolean().optional(),
});

// Returns a one-time token for WS /api/calls/monitor?token=…
adminRouter.post(
  "/test-call",
  route(async (req, res) => {
    const input = testCallSchema.parse(req.body);
    const [patient, number, sarvamApiKey] = await Promise.all([
      prisma.patient.findUnique({ where: { id: input.patientId } }),
      input.numberId ? prisma.phoneNumber.findUnique({ where: { id: input.numberId } }) : null,
      getSecret("sarvamApiKey"),
    ]);
    if (!patient) throw new HttpError(404, "Patient not found");
    if (input.numberId && !number) throw new HttpError(404, "Number not found");
    if (!sarvamApiKey) throw new HttpError(409, "Set the Sarvam key first");

    const isKnown = input.known ?? Boolean(patient.treatment);
    const token = registerCall({
      kind: "browser",
      patientId: patient.id,
      systemPrompt: buildInboundPrompt({ ...patient, isKnown }, number?.prompt),
      settings: await getSettingsForNumber(number?.settings),
      sarvamApiKey,
      info: {
        patient: { name: patient.name, phone: patient.phone },
        scenario: isKnown ? "followup" : "new",
      },
    });
    ok(res, { token });
  }),
);

adminRouter.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const fail = (status: number, error: string) => res.status(status).json({ success: false, error });
  if (err instanceof z.ZodError) {
    return fail(400, err.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; "));
  }
  if (err instanceof SettingsError) return fail(400, err.message);
  if (err instanceof HttpError) return fail(err.status, err.message);
  const code = (err as { code?: string })?.code;
  if (code === "P2002") return fail(409, "This number already exists");
  if (code === "P2025") return fail(404, "Not found");
  console.error("[admin]", err);
  fail(500, "Something went wrong. See the server log.");
});
