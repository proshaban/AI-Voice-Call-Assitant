import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { hashPassword, MIN_PASSWORD } from "../lib/auth.js";
import { HttpError, ok, route } from "../lib/http.js";
import { need, permissionsOf, SessionUser } from "../lib/permissions.js";
import { prisma } from "../lib/prisma.js";
import { assertWithinOwn } from "./roles.routes.js";

export const teamRouter = Router();

const select = {
  id: true,
  name: true,
  email: true,
  active: true,
  mustChangePassword: true,
  createdAt: true,
  role: { select: { id: true, name: true, isSystem: true } },
  _count: { select: { patients: true } },
} satisfies Prisma.UserSelect;

const fields = z.strictObject({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().pipe(z.email()),
  roleId: z.string(),
  /** A first password. The person must change it at the next login. */
  password: z.string().min(MIN_PASSWORD).max(500),
});
const changeSchema = fields.partial().extend({ active: z.boolean().optional() });

async function assertMayGive(user: SessionUser, roleId: string) {
  const role = await prisma.role.findUnique({ where: { id: roleId } });
  if (!role) throw new HttpError(400, "This role does not exist");
  if (role.isSystem && !user.role.isSystem) throw new HttpError(403, "Only an Admin can make someone Admin");
  assertWithinOwn(user, [...permissionsOf(role)]);
}

teamRouter.get(
  "/",
  need("team.view"),
  route(async (_req, res) => ok(res, await prisma.user.findMany({ select, orderBy: { name: "asc" } }))),
);

// Names only, for the "assign to" list
teamRouter.get(
  "/assignable",
  need("patients.assign"),
  route(async (_req, res) =>
    ok(
      res,
      await prisma.user.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ),
  ),
);

teamRouter.post(
  "/",
  need("team.manage"),
  route(async (req, res) => {
    const { password, ...data } = fields.parse(req.body);
    await assertMayGive(req.user, data.roleId);
    const passwordHash = await hashPassword(password);
    ok(res, await prisma.user.create({ data: { ...data, passwordHash, mustChangePassword: true }, select }), 201);
  }),
);

// Members are deactivated, never deleted: their calls and summaries keep their name.
teamRouter.patch(
  "/:id",
  need("team.manage"),
  route(async (req, res) => {
    const { password, ...data } = changeSchema.parse(req.body);
    const { id } = req.params;
    const target = await prisma.user.findUnique({ where: { id }, include: { role: true } });
    if (!target) throw new HttpError(404, "Team member not found");
    if (target.role.isSystem && !req.user.role.isSystem) throw new HttpError(403, "Only an Admin can change an Admin");
    assertWithinOwn(req.user, [...permissionsOf(target.role)]);
    if (data.roleId && data.roleId !== target.roleId) await assertMayGive(req.user, data.roleId);
    if (id === req.user.id && password) throw new HttpError(400, "Use change-password for your own password");
    const passwordHash = password ? await hashPassword(password) : undefined;

    const user = await prisma.$transaction(async (tx) => {
      // One team change at a time, so two Admins can't remove each other
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('team'))`;
      await tx.$queryRaw`SELECT id FROM cm_users WHERE id = ${id} FOR UPDATE`;
      const updated = await tx.user.update({
        where: { id },
        data: {
          ...data,
          ...(passwordHash ? { passwordHash, mustChangePassword: true } : {}),
          ...(passwordHash || data.active === false ? { tokenVersion: { increment: 1 } } : {}),
        },
        select,
      });
      const owners = await tx.user.count({ where: { active: true, role: { isSystem: true } } });
      if (!owners) throw new HttpError(409, "There must be at least one active Admin");
      if (data.active === false && updated._count.patients) {
        throw new HttpError(
          409,
          `${updated.name} still has ${updated._count.patients} patients. Assign them to someone else first.`,
        );
      }
      return updated;
    });
    ok(res, user);
  }),
);

/** Moves all patients of a member at once, e.g. before deactivating them. */
teamRouter.post(
  "/:id/reassign",
  need("team.manage", "patients.assign", "patients.view_all"),
  route(async (req, res) => {
    const { toUserId } = z.strictObject({ toUserId: z.string() }).parse(req.body);
    const moved = await prisma.$transaction(async (tx) => {
      const [to] = await tx.$queryRaw<{ active: boolean }[]>`SELECT active FROM cm_users WHERE id = ${toUserId} FOR SHARE`;
      if (!to?.active) throw new HttpError(400, "This team member does not exist or is not active");
      return tx.patient.updateMany({ where: { assignedUserId: req.params.id }, data: { assignedUserId: toUserId } });
    });
    ok(res, { moved: moved.count });
  }),
);
