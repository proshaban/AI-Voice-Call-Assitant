import { Router } from "express";
import { CLOSED } from "../lib/booking.js";
import { LIVE } from "../lib/callRecords.js";
import { ok, route } from "../lib/http.js";
import { patientInclude, showPatient } from "../lib/patients.js";
import { callScope, clientScope, need, patientScope } from "../lib/permissions.js";
import { prisma } from "../lib/prisma.js";
import { istDayStart } from "../lib/time.js";

export const dashboardRouter = Router();

const counts = <K extends string>(rows: ({ _count: number } & Record<K, string>)[], key: K) =>
  Object.fromEntries(rows.map((r) => [r[key], r._count]));

/** Today is the Indian calendar day. Everything is limited to what the person may see. */
dashboardRouter.get(
  "/",
  need("dashboard.view"),
  route(async (req, res) => {
    const now = new Date();
    const today = { gte: istDayStart(now), lt: istDayStart(now, 1) };
    const mine = patientScope(req.user);
    const calls = callScope(req.user);
    const open = { status: { notIn: CLOSED } };
    const list = { include: patientInclude, take: 50 } as const;

    const [clients, byStatus, byType, byResult, live, missed, visits, overdue, emergencies] = await Promise.all([
      prisma.client.count({ where: clientScope(req.user) }),
      prisma.patient.groupBy({ by: ["status"], where: mine, _count: true }),
      prisma.call.groupBy({ by: ["type"], where: { AND: [calls, { startedAt: today }] }, _count: true }),
      prisma.call.groupBy({ by: ["status"], where: { AND: [calls, { startedAt: today }] }, _count: true }),
      prisma.call.count({ where: { AND: [calls, { status: { in: LIVE } }] } }),
      prisma.call.findMany({
        where: { AND: [calls, { startedAt: today, status: "missed" }] },
        select: { id: true, from: true, startedAt: true, client: { select: { id: true, name: true, phone: true, doNotCall: true } } },
        orderBy: { startedAt: "desc" },
        take: 20,
      }),
      prisma.patient.findMany({ where: { AND: [mine, open, { nextDate: today }] }, ...list, orderBy: { nextDate: "asc" } }),
      prisma.patient.count({ where: { AND: [mine, open, { nextDate: { lt: today.gte } }] } }),
      prisma.patient.findMany({ where: { AND: [mine, open, { emergencyCase: true }] }, ...list, orderBy: { updatedAt: "desc" } }),
    ]);
    // Only what the person's other permissions would show them, too
    const seesPatients = req.user.permissions.has("patients.view");
    const seesCalls = req.user.permissions.has("calls.view");
    ok(res, {
      clients,
      patientsByStatus: counts(byStatus, "status"),
      callsToday: { byType: counts(byType, "type"), byStatus: counts(byResult, "status"), live },
      missedToday: seesCalls ? missed : [],
      visitsToday: seesPatients ? visits.map(showPatient) : [],
      overdueVisits: overdue,
      emergencies: seesPatients ? emergencies.map(showPatient) : [],
    });
  }),
);
