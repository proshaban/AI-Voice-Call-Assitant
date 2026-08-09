import { Router, Request, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { normalizePhone } from "../lib/phone.js";
import { setCallContext, linkCallId } from "../lib/callRegistry.js";
import { buildInboundPrompt } from "../lib/prompt.js";
import { buildVobizAnswerXml, buildVobizHangupXml, handleVobizHangup } from "../lib/vobiz.js";
import { buildTwilioVoiceTwiml } from "../lib/twilio.js";

export const callsRouter = Router();

// =========================================================
// VOBIZ WEBHOOKS (default provider) — inbound only
// =========================================================

// Answer webhook for INBOUND calls (set as answer_url on the Vobiz number).
// Looks the caller up (or creates a patient) while ringing, then returns
// Stream XML connecting the call audio to our WebSocket.
callsRouter.post("/vobiz/inbound", async (req: Request, res: Response) => {
  const rawPhone = req.body?.From || req.body?.from || "unknown";
  const callUuid =
    req.body?.CallUUID || req.body?.call_uuid || req.body?.RequestUUID || "unknown";
  console.log(`[vobiz] inbound — from: ${rawPhone} uuid: ${callUuid}`);

  res.set("Content-Type", "text/xml");
  try {
    const phone = await prepareInboundCall(rawPhone, callUuid);
    res.status(200).send(buildVobizAnswerXml(phone, callUuid));
  } catch (err) {
    console.error("[vobiz] inbound failed:", (err as Error).message);
    res.status(200).send(buildVobizHangupXml());
  }
});

// Hangup callback — just cleans up the call-id registry entry.
callsRouter.post("/vobiz/hangup", async (req: Request, res: Response) => {
  const callUuid =
    req.body?.CallUUID ||
    req.body?.call_uuid ||
    req.body?.RequestUUID ||
    req.body?.request_uuid;
  const callStatus = (
    req.body?.CallStatus ||
    req.body?.call_status ||
    req.body?.HangupCause ||
    req.body?.hangup_cause ||
    ""
  ).toLowerCase();

  if (callUuid) {
    console.log(`[vobiz] hangup — uuid: ${callUuid} status: ${callStatus}`);
    await handleVobizHangup(callUuid);
  }
  res.status(204).send();
});

// =========================================================
// TWILIO WEBHOOKS (kept for future use — CALL_PROVIDER=twilio)
// =========================================================

callsRouter.post("/twilio/inbound", async (req: Request, res: Response) => {
  const rawPhone = req.body?.From || "unknown";
  const callSid = req.body?.CallSid || "unknown";
  console.log(`[twilio] inbound — from: ${rawPhone} sid: ${callSid}`);

  res.set("Content-Type", "text/xml");
  try {
    const phone = await prepareInboundCall(rawPhone, callSid);
    res.status(200).send(buildTwilioVoiceTwiml(phone));
  } catch (err) {
    console.error("[twilio] inbound failed:", (err as Error).message);
    res
      .status(200)
      .send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  }
});

callsRouter.post("/twilio/status", (req: Request, res: Response) => {
  console.log(`[twilio] status — sid=${req.body.CallSid} status=${req.body.CallStatus}`);
  res.status(204).send();
});

// =========================================================
// Shared inbound preparation: resolve (or create) the patient for the
// caller and register the call context so the media stream picks it up.
// =========================================================
async function prepareInboundCall(rawPhone: string, callId: string): Promise<string> {
  const phone = normalizePhone(rawPhone);
  const last10 = phone.replace(/\D/g, "").slice(-10);

  let patient =
    last10.length === 10
      ? await prisma.patient.findFirst({
          where: { phone: { endsWith: last10 } },
          orderBy: { updatedAt: "desc" },
        })
      : null;

  const known = Boolean(patient);
  if (!patient) {
    patient = await prisma.patient.create({
      data: { name: "Unknown Caller", phone },
    });
  }

  const systemPrompt = buildInboundPrompt({
    id: patient.id,
    name: patient.name,
    phone,
    treatment: patient.treatment,
    type: patient.type,
    nextDate: patient.nextDate,
    doctor: patient.doctor,
    isKnown: known,
  });

  setCallContext(phone, { systemPrompt, patientId: patient.id, name: patient.name });
  linkCallId(callId, phone);
  console.log(`[inbound] ${phone} → ${known ? `known patient ${patient.id}` : `new patient ${patient.id}`}`);
  return phone;
}
