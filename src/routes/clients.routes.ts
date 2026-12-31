import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { HttpError, ok, okPage, paging, route } from "../lib/http.js";
import { patientInclude, showPatient, summaryInclude } from "../lib/patients.js";
import { callScope, clientScope, need, patientScope, summaryScope } from "../lib/permissions.js";
import { toDialable, toLocal10 } from "../lib/phone.js";
import { prisma } from "../lib/prisma.js";
import { callListSelect, showCall } from "./calls.routes.js";

export const clientsRouter = Router();

const phoneBy = (read: (raw: string) => string | null, message: string) =>
  z.string().max(30).transform((raw, ctx) => {
    const phone = read(raw);
    if (phone) return phone;
    ctx.addIssue({ code: "custom", message });
    return z.NEVER;
  });

export const phoneField = phoneBy(toLocal10, "must be a 10-digit Indian phone number");
/** Clients that came from the dialer may live abroad, and can still be changed. */
const anyPhone = phoneBy(toDialable, "must be a 10-digit Indian phone number, or start with + and the country code");

const fields = z.strictObject({
  name: z.string().trim().min(1).max(100).nullable(),
  phone: phoneField,
  doNotCall: z.boolean(),
});

/** Matches a client by their own name, or by part of the phone number. */
export function clientSearch(q: string): Prisma.ClientWhereInput {
  const digits = q.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
  return {
    OR: [
      { name: { contains: q, mode: "insensitive" } },
      ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
    ],
  };
}

clientsRouter.get(
  "/",
  need("clients.view"),
  route(async (req, res) => {
    const page = paging(req);
    const { q } = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
    const byPatient = (name: string): Prisma.ClientWhereInput => ({
      patients: { some: { AND: [patientScope(req.user), { name: { contains: name, mode: "insensitive" } }] } },
    });
    const where = { AND: [clientScope(req.user), q ? { OR: [clientSearch(q), byPatient(q)] } : {}] };
    const [clients, total] = await Promise.all([
      prisma.client.findMany({
        where,
        include: { patients: { where: patientScope(req.user), select: { id: true, name: true, status: true } } },
        orderBy: { updatedAt: "desc" },
        skip: page.skip,
        take: page.take,
      }),
      prisma.client.count({ where }),
    ]);
    okPage(res, clients, total, page);
  }),
);

clientsRouter.post(
  "/",
  need("clients.create"),
  route(async (req, res) => {
    const data = fields.partial({ name: true, doNotCall: true }).parse(req.body);
    const existing = await prisma.client.findUnique({ where: { phone: data.phone } });
    if (existing) throw new HttpError(409, "A client with this phone number already exists");
    ok(res, await prisma.client.create({ data }), 201);
  }),
);

// The profile: the client with their patients, latest calls and summaries.
clientsRouter.get(
  "/:id",
  need("clients.view"),
  route(async (req, res) => {
    const { user } = req;
    const canSeeCalls = user.permissions.has("calls.view");
    const canSeePatients = user.permissions.has("patients.view");
    const client = await prisma.client.findFirst({
      where: { AND: [{ id: req.params.id }, clientScope(user)] },
      include: {
        patients: { where: patientScope(user), include: patientInclude, orderBy: { createdAt: "asc" } },
        calls: { where: callScope(user), select: callListSelect, orderBy: { startedAt: "desc" }, take: 20 },
        summaries: { where: summaryScope(user), include: summaryInclude, orderBy: { dateTime: "desc" }, take: 20 },
      },
    });
    if (!client) throw new HttpError(404, "Client not found");
    ok(res, {
      ...client,
      patients: canSeePatients ? client.patients.map(showPatient) : [],
      calls: canSeeCalls ? client.calls.map(showCall) : [],
      summaries: canSeePatients ? client.summaries : [],
    });
  }),
);

const visible = async (req: Parameters<typeof clientScope>[0], id: string) => {
  const client = await prisma.client.findFirst({ where: { AND: [{ id }, clientScope(req)] }, select: { id: true } });
  if (!client) throw new HttpError(404, "Client not found");
};

clientsRouter.patch(
  "/:id",
  need("clients.update"),
  route(async (req, res) => {
    const data = fields.extend({ phone: anyPhone }).partial().parse(req.body);
    await visible(req.user, req.params.id);
    ok(res, await prisma.client.update({ where: { id: req.params.id }, data }));
  }),
);

clientsRouter.delete(
  "/:id",
  need("clients.delete"),
  route(async (req, res) => {
    await visible(req.user, req.params.id);
    const live = await prisma.call.count({
      where: { clientId: req.params.id, status: { in: ["ringing", "in_progress"] } },
    });
    if (live) throw new HttpError(409, "This client is on a call right now");
    await prisma.client.delete({ where: { id: req.params.id } });
    ok(res, null);
  }),
);
