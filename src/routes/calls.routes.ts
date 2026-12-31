import { CallHandler, CallStatus, CallType, Prisma } from "@prisma/client";
import { NextFunction, Request, Response, Router } from "express";
import { Readable } from "stream";
import { z } from "zod";
import { callType, prepareAiCall } from "../lib/aiCall.js";
import { getAppSettings } from "../lib/appSettings.js";
import { requireLogin, requireOwnPassword } from "../lib/auth.js";
import { registerCall } from "../lib/callRegistry.js";
import { callsOnLine, finishCall, markAnswered, unanswered } from "../lib/callRecords.js";
import { clientByPhone } from "../lib/clients.js";
import { HttpError, ok, okPage, paging, route } from "../lib/http.js";
import { isMemberWaiting, memberCallEnded, memberCallRings, membersToRing } from "../lib/memberCalls.js";
import { summaryInclude } from "../lib/patients.js";
import { callScope, need } from "../lib/permissions.js";
import { callerLocal10, normalizePhone } from "../lib/phone.js";
import {
  buildAnswerXml,
  buildHangupXml,
  fetchRecording,
  getPlivoCreds,
  isValidPlivoPost,
  publicBaseUrl,
} from "../lib/plivo.js";
import { kickPostCall } from "../lib/postCall.js";
import { prisma } from "../lib/prisma.js";
import { pushWorks, wakePhones } from "../lib/push.js";
import { clientSearch } from "./clients.routes.js";

export const callsRouter = Router();

// ── Plivo's webhooks ──────────────────────────────────────────────────────

/** Only requests signed by our own Plivo account get through. */
async function requirePlivoSignature(req: Request, res: Response, next: NextFunction) {
  try {
    const creds = await getPlivoCreds();
    if (!creds) {
      console.error("[plivo] Webhook refused: Plivo keys are not set in the settings");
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

/** Replies with the XML of a prepared call, or hangs up when it can't be prepared. */
const answerWith = (prepare: (req: Request) => Promise<string>) => async (req: Request, res: Response) => {
  res.set("Content-Type", "text/xml");
  try {
    res.send(buildAnswerXml(await prepare(req)));
  } catch (err) {
    console.error("[plivo] Call refused:", (err as Error).message);
    res.send(buildHangupXml());
  }
};

// Answer URL of the Plivo application that every number is attached to. The
// number that was dialled ("To") decides the prompt and the Sarvam settings.
callsRouter.post(
  "/plivo/inbound",
  requirePlivoSignature,
  answerWith(async (req) => {
    const { From: from, To: to, CallUUID: callUuid } = req.body ?? {};
    if (!to || !callUuid) throw new Error("To or CallUUID is missing");
    const dialled = normalizePhone(String(to));
    const number = await prisma.phoneNumber.findUnique({ where: { number: dialled } });
    if (!number?.active) throw new Error(`${dialled} is not an active number in the settings`);

    const phone = callerLocal10(from);
    const client = phone ? await clientByPhone(phone) : null;
    const type = await callType("inbound", client?.id ?? null);
    const plivoUuid = String(callUuid);
    await prisma.call.createMany({
      data: [
        {
          type,
          clientId: client?.id,
          phoneNumberId: number.id,
          from: phone ?? (String(from ?? "").slice(0, 40) || "hidden"),
          to: dialled,
          plivoUuid,
        },
      ],
      skipDuplicates: true, // Plivo repeats a webhook it got no answer to
    });
    const row = await prisma.call.findUniqueOrThrow({ where: { plivoUuid } });
    if (row.endedAt) throw new Error(`Call ${callUuid} is already over`);

    try {
      const settings = await getAppSettings("calls");
      const { aiEnabled } = settings;
      const teamFirst = !aiEnabled || settings.ringMemberFirst;
      const [ai, ringFor] = await Promise.all([
        aiEnabled ? prepareAiCall({ type, client, number }) : null,
        teamFirst ? membersToRing(client?.id ?? null, !aiEnabled) : [],
      ]);
      if (!ai && !ringFor.length) throw new Error("The AI is turned off and nobody in the team is online");
      wakePhones(ringFor); // already now: a sleeping phone needs a moment
      return registerCall({ kind: "phone", callId: row.id, callUuid: plivoUuid, client, ai, ringFor });
    } catch (err) {
      await finishCall(row.id, { status: "missed", hangupCause: (err as Error).message, transcript: [] });
      throw err;
    }
  }),
);

/** Our own id of the call, put in the webhook's address by makeCall. */
const ownCallId = (req: Request) => (typeof req.query.call === "string" ? req.query.call : null);

const learnUuid = async (callId: string, uuid: unknown) => {
  if (uuid) await prisma.call.updateMany({ where: { id: callId, plivoUuid: null }, data: { plivoUuid: String(uuid) } });
};

// The person we called picked up.
callsRouter.post(
  "/plivo/answer",
  requirePlivoSignature,
  answerWith(async (req) => {
    const callUuid = String(req.body?.CallUUID ?? "");
    const row = await prisma.call.findUnique({
      where: { id: ownCallId(req) ?? "" },
      include: { client: true, patient: true, phoneNumber: true },
    });
    if (!row || row.endedAt || !callUuid) throw new Error("No such call is being placed");
    await learnUuid(row.id, callUuid);
    try {
      const byMember = row.handledBy === "member";
      if (byMember && !isMemberWaiting(row.id)) throw new Error("The team member had left");
      const ai = byMember
        ? null
        : await prepareAiCall({
            type: row.type,
            client: row.client,
            about: row.patient,
            number: row.phoneNumber,
          });
      await markAnswered(row.id, callUuid);
      return registerCall({ kind: "phone", callId: row.id, callUuid, client: row.client, ai, ringFor: [] });
    } catch (err) {
      memberCallEnded(row.id);
      await finishCall(row.id, { status: "no_answer", hangupCause: (err as Error).message, transcript: [] });
      throw err;
    }
  }),
);

/** Webhooks that only tell us something. An error would make Plivo repeat them for nothing. */
const note = (handler: (req: Request) => Promise<void>) => async (req: Request, res: Response) => {
  await handler(req).catch((err) => console.error(`[plivo] ${req.path}:`, (err as Error).message));
  res.status(204).send();
};

callsRouter.post(
  "/plivo/ring",
  requirePlivoSignature,
  note(async (req) => {
    const id = ownCallId(req);
    if (!id) return;
    memberCallRings(id);
    await learnUuid(id, req.body?.CallUUID);
  }),
);

callsRouter.post(
  "/plivo/hangup",
  requirePlivoSignature,
  note(async (req) => {
    const id = ownCallId(req);
    const uuid = String(req.body?.CallUUID ?? "");
    const row = await prisma.call.findFirst({ where: id ? { id } : { plivoUuid: uuid } });
    if (!row || row.endedAt) return;
    // With an audio stream, the conversation closes its own record.
    if (callsOnLine.has(row.id)) return;
    const cause = req.body?.HangupCauseName ?? req.body?.HangupCause ?? req.body?.CallStatus;
    memberCallEnded(row.id, String(cause ?? ""));
    await finishCall(row.id, { status: unanswered(row), hangupCause: String(cause ?? "Hung up"), transcript: [] });
  }),
);

function recordingUrlOf(body: any): string | null {
  let nested: any = {};
  try {
    nested = JSON.parse(body?.response ?? "{}");
  } catch {
    // not JSON: nothing in it for us
  }
  const url = body?.record_url ?? body?.RecordUrl ?? body?.recording_url ?? nested?.record_url;
  return typeof url === "string" && /^https?:\/\//.test(url) ? url : null;
}

callsRouter.post(
  "/plivo/recording",
  requirePlivoSignature,
  note(async (req) => {
    const id = ownCallId(req);
    const recordingUrl = recordingUrlOf(req.body);
    if (!id || !recordingUrl) return console.error("[plivo] Recording without a URL:", Object.keys(req.body ?? {}).join(", "));
    await prisma.call.updateMany({ where: { id }, data: { recordingUrl } });
    await prisma.call.updateMany({ where: { id, summaryState: "pending" }, data: { summaryAt: new Date() } });
    kickPostCall();
  }),
);

// ── The portal ────────────────────────────────────────────────────────────

export const callListSelect = {
  id: true,
  type: true,
  status: true,
  handledBy: true,
  user: { select: { id: true, name: true } },
  client: { select: { id: true, name: true, phone: true, doNotCall: true } },
  patient: { select: { id: true, name: true } },
  from: true,
  to: true,
  retryCount: true,
  quality: true,
  callerName: true,
  purpose: true,
  startedAt: true,
  answeredAt: true,
  endedAt: true,
  durationSeconds: true,
  recordingUrl: true,
} satisfies Prisma.CallSelect;

/** Plivo's address stays here: anyone who has it could listen. */
export const showCall = <T extends { recordingUrl: string | null }>({ recordingUrl, ...call }: T) => ({
  ...call,
  hasRecording: recordingUrl !== null,
});

callsRouter.use(requireLogin, requireOwnPassword);

/** Opens the WebSocket /api/calls/agent?token=… for calls in the browser. Valid once, for 2 minutes. */
callsRouter.post(
  "/agent-ticket",
  need("calls.make"),
  route(async (req, res) => ok(res, { token: registerCall({ kind: "agent", userId: req.user.id }) }, 201)),
);

const deviceSchema = z.strictObject({ pushToken: z.string().min(20).max(4096) });

/** Calls ring on this phone from now on, also while the app is closed. */
callsRouter.put(
  "/device",
  need("calls.make"),
  route(async (req, res) => {
    const { pushToken } = deviceSchema.parse(req.body);
    const now = { userId: req.user.id, tokenVersion: req.login.tokenVersion, seenAt: new Date() };
    await prisma.device.upsert({ where: { pushToken }, create: { pushToken, ...now }, update: now });
    ok(res, { push: await pushWorks() });
  }),
);
callsRouter.delete(
  "/device",
  route(async (req, res) => {
    const { pushToken } = deviceSchema.parse(req.body);
    await prisma.device.deleteMany({ where: { pushToken, userId: req.user.id } });
    ok(res, null);
  }),
);

const time = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
const listSchema = z.object({
  q: z.string().trim().max(100).optional(),
  type: z.enum(CallType).optional(),
  status: z.enum(CallStatus).optional(),
  handledBy: z.enum(CallHandler).optional(),
  userId: z.string().optional(),
  clientId: z.string().optional(),
  patientId: z.string().optional(),
  from: time.optional(),
  to: time.optional(),
});

callsRouter.get(
  "/",
  need("calls.view"),
  route(async (req, res) => {
    const page = paging(req);
    const { q, from, to, ...exact } = listSchema.parse(req.query);
    const where: Prisma.CallWhereInput = {
      AND: [
        callScope(req.user),
        exact,
        from || to ? { startedAt: { gte: from, lt: to } } : {},
        q ? { client: clientSearch(q) } : {},
      ],
    };
    const [calls, total] = await Promise.all([
      prisma.call.findMany({ where, select: callListSelect, orderBy: { startedAt: "desc" }, skip: page.skip, take: page.take }),
      prisma.call.count({ where }),
    ]);
    okPage(res, calls.map(showCall), total, page);
  }),
);

callsRouter.get(
  "/:id",
  need("calls.view"),
  route(async (req, res) => {
    const call = await prisma.call.findFirst({
      where: { AND: [{ id: req.params.id }, callScope(req.user)] },
      select: {
        ...callListSelect,
        qualityReason: true,
        hangupCause: true,
        transcript: true,
        summaryState: true,
        summary: { include: summaryInclude },
        phoneNumber: { select: { id: true, number: true, label: true } },
      },
    });
    if (!call) throw new HttpError(404, "Call not found");
    ok(res, showCall(call));
  }),
);

callsRouter.get(
  "/:id/recording",
  need("calls.view", "calls.recording"),
  route(async (req, res) => {
    const call = await prisma.call.findFirst({
      where: { AND: [{ id: req.params.id }, callScope(req.user)] },
      select: { recordingUrl: true },
    });
    if (!call?.recordingUrl) throw new HttpError(404, "There is no recording");
    const file = await fetchRecording(call.recordingUrl, req.get("range"));
    if (!file.ok || !file.body) {
      await file.body?.cancel();
      throw new HttpError(502, `Plivo did not give the recording (${file.status})`);
    }
    res.status(file.status);
    for (const header of ["content-length", "content-range", "accept-ranges"]) {
      const value = file.headers.get(header);
      if (value) res.set(header, value);
    }
    res.set({ "Content-Type": "audio/mpeg", "Cache-Control": "private, no-store" });
    Readable.fromWeb(file.body as any)
      .on("error", () => res.destroy())
      .pipe(res);
  }),
);
