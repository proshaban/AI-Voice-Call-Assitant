import { PatientStatus, Prisma, Relation } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { callPatientNow } from "../lib/dialer.js";
import { HttpError, ok, okPage, paging, route } from "../lib/http.js";
import { createPatient, patientInclude, showPatient, summaryInclude, updatePatient } from "../lib/patients.js";
import { need, patientScope, SessionUser } from "../lib/permissions.js";
import { prisma } from "../lib/prisma.js";
import { clientSearch, phoneField } from "./clients.routes.js";

export const patientsRouter = Router();

const dateTime = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
const assignedTo = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ai") }),
  z.object({ type: z.literal("member"), id: z.string() }),
]);

const fields = z.strictObject({
  name: z.string().trim().min(1).max(100),
  relation: z.enum(Relation),
  age: z.number().int().min(0).max(130).nullable(),
  weight: z.number().min(0).max(500).nullable(),
  problem: z.string().trim().max(2000).nullable(),
  emergencyCase: z.boolean(),
  status: z.enum(PatientStatus),
  nextDate: dateTime.nullable(),
  assignedDoctorId: z.string().nullable(),
  assignedTo,
});

const createSchema = fields.partial().required({ name: true }).extend({
  /** An existing client, or a phone number (which finds or creates one). */
  clientId: z.string().optional(),
  phone: phoneField.optional(),
  clientName: z.string().trim().min(1).max(100).optional(),
});

function assignee(user: SessionUser, to: z.infer<typeof assignedTo>): string | null {
  const id = to.type === "ai" ? null : to.id;
  if (id !== user.id && !user.permissions.has("patients.assign")) {
    throw new HttpError(403, "You don't have permission: patients.assign");
  }
  return id;
}

async function findPatient(user: SessionUser, id: string) {
  const patient = await prisma.patient.findFirst({
    where: { AND: [{ id }, patientScope(user)] },
    include: patientInclude,
  });
  if (!patient) throw new HttpError(404, "Patient not found");
  return patient;
}

const listSchema = z.object({
  q: z.string().trim().max(100).optional(),
  clientId: z.string().optional(),
  status: z.enum(PatientStatus).optional(),
  /** "ai", "me" or a team member's id */
  assignedTo: z.string().optional(),
  doctorId: z.string().optional(),
  emergencyCase: z.enum(["true", "false"]).optional(),
  /** Next visit between these times */
  nextFrom: dateTime.optional(),
  nextTo: dateTime.optional(),
  sort: z.enum(["recent", "nextDate"]).default("recent"),
});

patientsRouter.get(
  "/",
  need("patients.view"),
  route(async (req, res) => {
    const page = paging(req);
    const f = listSchema.parse(req.query);
    const where: Prisma.PatientWhereInput = {
      AND: [
        patientScope(req.user),
        f.q ? { OR: [{ name: { contains: f.q, mode: "insensitive" } }, { client: clientSearch(f.q) }] } : {},
        {
          clientId: f.clientId,
          status: f.status,
          assignedDoctorId: f.doctorId,
          ...(f.assignedTo
            ? { assignedUserId: f.assignedTo === "ai" ? null : f.assignedTo === "me" ? req.user.id : f.assignedTo }
            : {}),
          ...(f.emergencyCase ? { emergencyCase: f.emergencyCase === "true" } : {}),
          ...(f.nextFrom || f.nextTo ? { nextDate: { gte: f.nextFrom, lt: f.nextTo } } : {}),
        },
      ],
    };
    const [patients, total] = await Promise.all([
      prisma.patient.findMany({
        where,
        include: patientInclude,
        orderBy: f.sort === "nextDate" ? { nextDate: { sort: "asc", nulls: "last" } } : { updatedAt: "desc" },
        skip: page.skip,
        take: page.take,
      }),
      prisma.patient.count({ where }),
    ]);
    okPage(res, patients.map(showPatient), total, page);
  }),
);

patientsRouter.post(
  "/",
  need("patients.create"),
  route(async (req, res) => {
    const { clientId, phone, clientName, assignedTo: to, ...data } = createSchema.parse(req.body);
    if (Boolean(clientId) === Boolean(phone)) throw new HttpError(400, "Send either clientId or phone");
    // Someone who only sees their own patients keeps the ones they add.
    const seesAll = req.user.permissions.has("patients.view_all");
    const assignedUserId = to ? assignee(req.user, to) : seesAll ? null : req.user.id;
    const patient = await createPatient(clientId ? { clientId } : { phone: phone!, clientName }, {
      ...data,
      assignedUserId,
    });
    ok(res, showPatient(patient), 201);
  }),
);

patientsRouter.get(
  "/:id",
  need("patients.view"),
  route(async (req, res) => {
    const patient = await findPatient(req.user, req.params.id);
    const summary = await prisma.summary.findMany({
      where: { patientId: patient.id },
      include: summaryInclude,
      orderBy: { dateTime: "desc" },
    });
    ok(res, { ...showPatient(patient), summary });
  }),
);

patientsRouter.patch(
  "/:id",
  need("patients.update"),
  route(async (req, res) => {
    const { assignedTo: to, ...data } = fields.partial().parse(req.body);
    const patient = await findPatient(req.user, req.params.id);
    const assignedUserId = to ? (to.type === "ai" ? null : to.id) : undefined;
    const reassigned = assignedUserId !== undefined && assignedUserId !== patient.assignedUserId;
    if (reassigned && !req.user.permissions.has("patients.assign")) {
      throw new HttpError(403, "You don't have permission: patients.assign");
    }
    ok(res, showPatient(await updatePatient(patient.id, { ...data, ...(reassigned ? { assignedUserId } : {}) })));
  }),
);

patientsRouter.delete(
  "/:id",
  need("patients.delete"),
  route(async (req, res) => {
    const patient = await findPatient(req.user, req.params.id);
    await prisma.patient.delete({ where: { id: patient.id } });
    ok(res, null);
  }),
);

// Body: { "type": "ai" } or { "type": "member", "id": "…" }
patientsRouter.post(
  "/:id/assign",
  need("patients.assign"),
  route(async (req, res) => {
    const patient = await findPatient(req.user, req.params.id);
    const to = assignedTo.parse(req.body);
    ok(res, showPatient(await updatePatient(patient.id, { assignedUserId: to.type === "ai" ? null : to.id })));
  }),
);

/** "Call now": the AI calls this patient's client straight away. */
patientsRouter.post(
  "/:id/call",
  need("patients.view", "calls.make"),
  route(async (req, res) => {
    const patient = await findPatient(req.user, req.params.id);
    ok(res, { callId: await callPatientNow(patient.id) }, 202);
  }),
);

// ── Summaries ─────────────────────────────────────────────────────────────

const summaryFields = z.strictObject({
  title: z.string().trim().min(1).max(200),
  details: z.string().trim().min(1).max(10000),
  dateTime,
  /** Also becomes the patient's status. */
  status: z.enum(PatientStatus),
});

patientsRouter.get(
  "/:id/summaries",
  need("patients.view"),
  route(async (req, res) => {
    const page = paging(req);
    const patient = await findPatient(req.user, req.params.id);
    const where = { patientId: patient.id };
    const [summaries, total] = await Promise.all([
      prisma.summary.findMany({
        where,
        include: summaryInclude,
        orderBy: { dateTime: "desc" },
        skip: page.skip,
        take: page.take,
      }),
      prisma.summary.count({ where }),
    ]);
    okPage(res, summaries, total, page);
  }),
);

patientsRouter.post(
  "/:id/summaries",
  need("patients.update"),
  route(async (req, res) => {
    const input = summaryFields.partial({ dateTime: true, status: true }).parse(req.body);
    const patient = await findPatient(req.user, req.params.id);
    if (input.status && input.status !== patient.status) await updatePatient(patient.id, { status: input.status });
    const summary = await prisma.summary.create({
      data: {
        ...input,
        status: input.status ?? patient.status,
        source: "manual",
        clientId: patient.clientId,
        patientId: patient.id,
        createdById: req.user.id,
      },
      include: summaryInclude,
    });
    ok(res, summary, 201);
  }),
);

const findSummary = async (user: SessionUser, patientId: string, id: string) => {
  const patient = await findPatient(user, patientId);
  const summary = await prisma.summary.findFirst({ where: { id, patientId: patient.id } });
  if (!summary) throw new HttpError(404, "Summary not found");
  return summary;
};

// Corrects the text only; an old entry never changes the patient's status.
patientsRouter.patch(
  "/:id/summaries/:summaryId",
  need("patients.update"),
  route(async (req, res) => {
    const data = summaryFields.partial().parse(req.body);
    const summary = await findSummary(req.user, req.params.id, req.params.summaryId);
    ok(res, await prisma.summary.update({ where: { id: summary.id }, data, include: summaryInclude }));
  }),
);

patientsRouter.delete(
  "/:id/summaries/:summaryId",
  need("patients.delete"),
  route(async (req, res) => {
    const summary = await findSummary(req.user, req.params.id, req.params.summaryId);
    await prisma.summary.delete({ where: { id: summary.id } });
    ok(res, null);
  }),
);
