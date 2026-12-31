import type { Prisma } from "@prisma/client";
import type { NextFunction, Request, Response } from "express";

/** Everything a role can allow, with the label the portal shows. */
export const PERMISSIONS = {
  "dashboard.view": "See the dashboard",
  "clients.view": "See clients",
  "clients.create": "Add clients",
  "clients.update": "Change clients",
  "clients.delete": "Delete clients with all their patients and calls",
  "patients.view": "See the patients assigned to them",
  "patients.view_all": "See every patient, not only their own",
  "patients.create": "Add patients",
  "patients.update": "Change patients and write summaries",
  "patients.delete": "Delete patients",
  "patients.assign": "Assign patients to the AI or a team member",
  "doctors.view": "See doctors and their timings",
  "doctors.manage": "Add and change doctors",
  "calls.view": "See calls and transcripts",
  "calls.make": "Call any number, let the AI call patients, and take calls",
  "calls.recording": "Listen to recordings",
  "team.view": "See the team",
  "team.manage": "Add and change team members",
  "roles.view": "See roles",
  "roles.manage": "Add and change roles",
  "settings.view": "See settings",
  "settings.manage": "Change settings, numbers and API keys",
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

export type SessionUser = {
  id: string;
  name: string;
  email: string;
  role: { id: string; name: string; isSystem: boolean };
  mustChangePassword: boolean;
  permissions: Set<Permission>;
};

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user: SessionUser;
      /** What the login token says. */
      login: { tokenVersion: number; phone: boolean };
    }
  }
}

export const permissionsOf = (role: { isSystem: boolean; permissions: string[] }) =>
  new Set(role.isSystem ? ALL_PERMISSIONS : ALL_PERMISSIONS.filter((p) => role.permissions.includes(p)));

/** Lets a request through when the person has every permission named. */
export const need =
  (...wanted: Permission[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const missing = wanted.filter((p) => !req.user.permissions.has(p));
    if (!missing.length) return next();
    res.status(403).json({ success: false, error: `You don't have permission: ${missing.join(", ")}` });
  };

// ── What a person may see ─────────────────────────────────────────────────
// Without patients.view_all: only patients assigned to them, and what belongs to those.

const seesAll = (user: SessionUser) => user.permissions.has("patients.view_all");

export const patientScope = (user: SessionUser): Prisma.PatientWhereInput =>
  seesAll(user) ? {} : { assignedUserId: user.id };

export const clientScope = (user: SessionUser): Prisma.ClientWhereInput =>
  seesAll(user) ? {} : { patients: { some: { assignedUserId: user.id } } };

/** A call or summary without a patient counts when every patient of that client is theirs. */
const wholeClientIsTheirs = (user: SessionUser): Prisma.ClientWhereInput => ({
  patients: {
    some: {},
    // Not `every`: SQL skips the AI's patients there, whose assignee is NULL.
    none: { OR: [{ assignedUserId: null }, { assignedUserId: { not: user.id } }] },
  },
});

export const callScope = (user: SessionUser): Prisma.CallWhereInput =>
  seesAll(user)
    ? {}
    : {
        OR: [
          { userId: user.id },
          { patient: { assignedUserId: user.id } },
          { patientId: null, client: wholeClientIsTheirs(user) },
        ],
      };

export const summaryScope = (user: SessionUser): Prisma.SummaryWhereInput =>
  seesAll(user)
    ? {}
    : {
        OR: [
          { patient: { assignedUserId: user.id } },
          { patientId: null, client: wholeClientIsTheirs(user) },
        ],
      };
