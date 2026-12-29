import { Router, Request, Response, NextFunction, RequestHandler } from "express";
import { prisma } from "../lib/prisma.js";
import { normalizePhone } from "../lib/phone.js";

export const patientsRouter = Router();

/** Sends a failed query to Express: an unhandled one would stop the server and its calls. */
const route =
  (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req: Request, res: Response, next: NextFunction) =>
    handler(req, res).catch(next);

const TREATMENTS = ["cardiology", "general_physician", "orthopedics", "gynecology", "child_birth"];
const TYPES = ["regular", "emergency"];

// =========================================================
// POST /api/patients
// Body: { name, phone, treatment?, type?, nextDate?, doctor? }
// =========================================================
patientsRouter.post("/", async (req: Request, res: Response) => {
  try {
    const { name, phone, treatment, type, nextDate, doctor } = req.body ?? {};
    if (!name || !phone) {
      return res.status(400).json({ success: false, error: "`name` and `phone` are required" });
    }

    const patient = await prisma.patient.create({
      data: {
        name,
        phone: normalizePhone(String(phone)),
        treatment: treatment && TREATMENTS.includes(treatment) ? treatment : undefined,
        type: type && TYPES.includes(type) ? type : undefined,
        nextDate: nextDate ? new Date(nextDate) : null,
        doctor: doctor ?? null,
      },
    });

    return res.status(201).json({ success: true, data: patient });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("[POST /api/patients]", message);
    return res.status(500).json({ success: false, error: message });
  }
});

// =========================================================
// GET /api/patients?treatment=&type=&phone=
// =========================================================
patientsRouter.get("/", route(async (req, res) => {
  const { treatment, type, phone } = req.query as Record<string, string | undefined>;

  const patients = await prisma.patient.findMany({
    where: {
      ...(treatment && TREATMENTS.includes(treatment) ? { treatment: treatment as any } : {}),
      ...(type && TYPES.includes(type) ? { type: type as any } : {}),
      ...(phone ? { phone: { contains: phone.replace(/\D/g, "").slice(-10) } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  res.status(200).json({ success: true, data: patients });
}));

// =========================================================
// GET /api/patients/:id
// =========================================================
patientsRouter.get("/:id", route(async (req, res) => {
  const patient = await prisma.patient.findUnique({ where: { id: req.params.id } });
  if (!patient) return res.status(404).json({ success: false, error: "Patient not found" });
  res.status(200).json({ success: true, data: patient });
}));

// =========================================================
// PATCH /api/patients/:id
// =========================================================
patientsRouter.patch("/:id", async (req: Request, res: Response) => {
  try {
    const { name, phone, treatment, type, nextDate, doctor } = req.body ?? {};

    const patient = await prisma.patient.update({
      where: { id: req.params.id },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(phone !== undefined ? { phone: normalizePhone(String(phone)) } : {}),
        ...(treatment && TREATMENTS.includes(treatment) ? { treatment: treatment as any } : {}),
        ...(type && TYPES.includes(type) ? { type: type as any } : {}),
        ...(nextDate !== undefined ? { nextDate: nextDate ? new Date(nextDate) : null } : {}),
        ...(doctor !== undefined ? { doctor } : {}),
      },
    });

    res.status(200).json({ success: true, data: patient });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    res.status(500).json({ success: false, error: message });
  }
});

// =========================================================
// DELETE /api/patients/:id
// =========================================================
patientsRouter.delete("/:id", async (req: Request, res: Response) => {
  try {
    await prisma.patient.delete({ where: { id: req.params.id } });
    res.status(200).json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    res.status(500).json({ success: false, error: message });
  }
});
