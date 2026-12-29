import { Router, Request, Response, NextFunction } from "express";
import { prisma } from "../lib/prisma.js";
import { normalizePhone } from "../lib/phone.js";
import { registerCall } from "../lib/callRegistry.js";
import { buildInboundPrompt } from "../lib/prompt.js";
import {
  buildAnswerXml,
  buildHangupXml,
  getPlivoCreds,
  isValidPlivoPost,
  publicBaseUrl,
} from "../lib/plivo.js";
import { getSecret } from "../lib/secrets.js";
import { getSettingsForNumber } from "../lib/sarvam/config.js";

export const callsRouter = Router();

/** Only requests signed by our own Plivo account get through. */
async function requirePlivoSignature(req: Request, res: Response, next: NextFunction) {
  try {
    const creds = await getPlivoCreds();
    if (!creds) {
      console.error("[plivo] Webhook refused: Plivo keys are not set in the admin API");
      return res.status(503).send("Plivo is not configured");
    }
    const valid = isValidPlivoPost(
      publicBaseUrl() + req.originalUrl,
      req.body ?? {},
      { signature: req.get("X-Plivo-Signature-V3"), nonce: req.get("X-Plivo-Signature-V3-Nonce") },
      creds.authToken,
    );
    if (!valid) {
      console.error("[plivo] Webhook refused: wrong signature (check PUBLIC_BASE_URL and the Auth Token)");
      return res.status(403).send("Invalid signature");
    }
    next();
  } catch (err) {
    console.error("[plivo] Webhook check failed:", (err as Error).message);
    res.status(500).send("Error");
  }
}

// Answer URL of the Plivo application that every number is attached to. The
// number that was dialled ("To") decides the prompt and the Sarvam settings.
callsRouter.post("/plivo/inbound", requirePlivoSignature, async (req: Request, res: Response) => {
  res.set("Content-Type", "text/xml");
  try {
    const token = await prepareInboundCall(req.body?.From, req.body?.To, req.body?.CallUUID);
    res.status(200).send(buildAnswerXml(token));
  } catch (err) {
    console.error("[plivo] Call refused:", (err as Error).message);
    res.status(200).send(buildHangupXml());
  }
});

callsRouter.post("/plivo/hangup", requirePlivoSignature, (req: Request, res: Response) => {
  console.log(`[plivo] hangup — ${req.body?.CallUUID} ${req.body?.HangupCause ?? ""}`);
  res.status(204).send();
});

async function prepareInboundCall(from?: string, to?: string, callUuid?: string): Promise<string> {
  if (!to || !callUuid) throw new Error("To or CallUUID is missing");
  const dialled = normalizePhone(to);
  const number = await prisma.phoneNumber.findUnique({ where: { number: dialled } });
  if (!number?.active) throw new Error(`${dialled} is not an active number in the admin API`);

  const sarvamApiKey = await getSecret("sarvamApiKey");
  if (!sarvamApiKey) throw new Error("The Sarvam key is not set in the admin API");

  // Look the caller up by phone, or create a placeholder for a first-time caller.
  const phone = normalizePhone(from || "unknown");
  const last10 = phone.replace(/\D/g, "").slice(-10);
  const known =
    last10.length === 10
      ? await prisma.patient.findFirst({
          where: { phone: { endsWith: last10 } },
          orderBy: { updatedAt: "desc" },
        })
      : null;
  const patient =
    known ?? (await prisma.patient.create({ data: { name: "Unknown Caller", phone } }));

  return registerCall({
    kind: "phone",
    callUuid,
    patientId: patient.id,
    systemPrompt: buildInboundPrompt({ ...patient, phone, isKnown: Boolean(known) }, number.prompt),
    settings: await getSettingsForNumber(number.settings),
    sarvamApiKey,
  });
}
