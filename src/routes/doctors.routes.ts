import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { freeSlots } from "../lib/booking.js";
import { HttpError, ok, route } from "../lib/http.js";
import { need } from "../lib/permissions.js";
import { prisma } from "../lib/prisma.js";
import { HHMM, istParts } from "../lib/time.js";

export const doctorsRouter = Router();

const hhmm = z.string().regex(HHMM, 'must be a time like "09:30"');
const timings = z
  .array(z.strictObject({ weekday: z.number().int().min(0).max(6), start: hhmm, end: hhmm }))
  .max(50)
  .superRefine((shifts, ctx) => {
    shifts.forEach((a, i) => {
      if (a.start >= a.end) ctx.addIssue({ code: "custom", path: [i], message: "start must be before end" });
      if (shifts.some((b, k) => k < i && a.weekday === b.weekday && a.start < b.end && b.start < a.end)) {
        ctx.addIssue({ code: "custom", path: [i], message: "overlaps another shift of the same day" });
      }
    });
  });

const fields = z.strictObject({
  name: z.string().trim().min(1).max(100),
  /** MS, MBBS… */
  designation: z.string().trim().min(1).max(100),
  speciality: z.string().trim().min(1).max(100),
  slotMinutes: z.number().int().min(5).max(240),
  active: z.boolean(),
  /** The whole week. Replaces what was there. weekday: 0 = Sunday */
  timings,
});

const include = {
  timings: { select: { id: true, weekday: true, start: true, end: true }, orderBy: [{ weekday: "asc" }, { start: "asc" }] },
} satisfies Prisma.DoctorInclude;

doctorsRouter.get(
  "/",
  need("doctors.view"),
  route(async (req, res) => {
    const { active } = z.object({ active: z.enum(["true", "false"]).optional() }).parse(req.query);
    const where = active ? { active: active === "true" } : {};
    ok(res, await prisma.doctor.findMany({ where, include, orderBy: { name: "asc" } }));
  }),
);

doctorsRouter.post(
  "/",
  need("doctors.manage"),
  route(async (req, res) => {
    const { timings: shifts, ...data } = fields
      .partial({ slotMinutes: true, active: true, timings: true })
      .parse(req.body);
    ok(res, await prisma.doctor.create({ data: { ...data, timings: { create: shifts ?? [] } }, include }), 201);
  }),
);

doctorsRouter.get(
  "/:id",
  need("doctors.view"),
  route(async (req, res) => {
    const doctor = await prisma.doctor.findUnique({ where: { id: req.params.id }, include });
    if (!doctor) throw new HttpError(404, "Doctor not found");
    ok(res, doctor);
  }),
);

doctorsRouter.patch(
  "/:id",
  need("doctors.manage"),
  route(async (req, res) => {
    const { timings: shifts, ...data } = fields.partial().parse(req.body);
    ok(
      res,
      await prisma.doctor.update({
        where: { id: req.params.id },
        data: { ...data, ...(shifts ? { timings: { deleteMany: {}, create: shifts } } : {}) },
        include,
      }),
    );
  }),
);

doctorsRouter.delete(
  "/:id",
  need("doctors.manage"),
  route(async (req, res) => {
    const patients = await prisma.patient.count({ where: { assignedDoctorId: req.params.id } });
    if (patients) throw new HttpError(409, `${patients} patients have this doctor. Set the doctor to not active instead.`);
    await prisma.doctor.delete({ where: { id: req.params.id } });
    ok(res, null);
  }),
);

// GET /:id/slots?date=YYYY-MM-DD
doctorsRouter.get(
  "/:id/slots",
  need("doctors.view"),
  route(async (req, res) => {
    const { date } = z.object({ date: z.iso.date().default(() => istParts(new Date()).date) }).parse(req.query);
    const doctor = await prisma.doctor.findUnique({ where: { id: req.params.id }, include: { timings: true } });
    if (!doctor) throw new HttpError(404, "Doctor not found");
    ok(res, { date, slots: doctor.active ? await freeSlots(doctor, date) : [] });
  }),
);
