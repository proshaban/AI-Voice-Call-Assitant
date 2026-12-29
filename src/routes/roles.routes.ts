import { Router } from "express";
import { z } from "zod";
import { HttpError, ok, route } from "../lib/http.js";
import { ALL_PERMISSIONS, need, Permission, PERMISSIONS, SessionUser } from "../lib/permissions.js";
import { prisma } from "../lib/prisma.js";

export const rolesRouter = Router();

const roleSchema = z.strictObject({
  name: z.string().trim().min(1).max(60),
  permissions: z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])).transform((p) => [...new Set(p)]),
});

/** Nobody can hand out, or take away, what they don't have themselves. */
export function assertWithinOwn(user: SessionUser, permissions: string[]) {
  const beyond = permissions.filter((p) => !user.permissions.has(p as Permission));
  if (beyond.length) throw new HttpError(403, `You don't have these permissions yourself: ${beyond.join(", ")}`);
}

const show = { include: { _count: { select: { users: true } } } } as const;

rolesRouter.get(
  "/permissions",
  need("roles.view"),
  route(async (_req, res) => ok(res, Object.entries(PERMISSIONS).map(([key, label]) => ({ key, label })))),
);

rolesRouter.get(
  "/",
  need("roles.view"),
  route(async (_req, res) => ok(res, await prisma.role.findMany({ ...show, orderBy: { createdAt: "asc" } }))),
);

rolesRouter.post(
  "/",
  need("roles.manage"),
  route(async (req, res) => {
    const data = roleSchema.parse(req.body);
    assertWithinOwn(req.user, data.permissions);
    ok(res, await prisma.role.create({ data, ...show }), 201);
  }),
);

async function editableRole(id: string, user: SessionUser) {
  const role = await prisma.role.findUnique({ where: { id }, ...show });
  if (!role) throw new HttpError(404, "Role not found");
  if (role.isSystem) throw new HttpError(409, "The Admin role can't be changed");
  assertWithinOwn(user, role.permissions);
  return role;
}

rolesRouter.patch(
  "/:id",
  need("roles.manage"),
  route(async (req, res) => {
    const data = roleSchema.partial().parse(req.body);
    await editableRole(req.params.id, req.user);
    if (data.permissions) assertWithinOwn(req.user, data.permissions);
    ok(res, await prisma.role.update({ where: { id: req.params.id }, data, ...show }));
  }),
);

rolesRouter.delete(
  "/:id",
  need("roles.manage"),
  route(async (req, res) => {
    const role = await editableRole(req.params.id, req.user);
    if (role._count.users) throw new HttpError(409, "Team members still have this role. Give them another one first.");
    await prisma.role.delete({ where: { id: role.id } });
    ok(res, null);
  }),
);
