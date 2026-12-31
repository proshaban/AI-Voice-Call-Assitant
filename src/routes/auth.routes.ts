import { Router } from "express";
import { z } from "zod";
import { getAppSettings } from "../lib/appSettings.js";
import { checkPassword, hashPassword, issueToken, loadUser, login, MIN_PASSWORD, requireLogin } from "../lib/auth.js";
import { HttpError, ok, route } from "../lib/http.js";
import type { SessionUser } from "../lib/permissions.js";
import { prisma } from "../lib/prisma.js";

export const authRouter = Router();

const showMe = (user: SessionUser) => ({ ...user, permissions: [...user.permissions] });

authRouter.post(
  "/login",
  route(async (req, res) => {
    const result = await login(req.body?.email, req.body?.password, req.ip ?? "", req.body?.device === "phone");
    if (!result.ok) throw new HttpError(result.status, result.error);
    const user = await loadUser(result.userId);
    if (!user) throw new HttpError(401, "Wrong email or password");
    ok(res, { token: result.token, expiresAt: result.expiresAt, user: showMe(user) });
  }),
);

authRouter.get(
  "/me",
  requireLogin,
  route(async (req, res) => {
    // Everyone may know whether the AI takes and makes calls, also without seeing the settings
    const { aiEnabled } = await getAppSettings("calls");
    ok(res, { ...showMe(req.user), aiEnabled });
  }),
);

/** A new 90 days for the phone app, asked for while it is in use. */
authRouter.post(
  "/renew",
  requireLogin,
  route(async (req, res) => {
    if (!req.login.phone) throw new HttpError(400, "Only the phone app's login can be renewed");
    ok(res, issueToken({ id: req.user.id, tokenVersion: req.login.tokenVersion }, true));
  }),
);

const passwordSchema = z.strictObject({
  currentPassword: z.string().max(500),
  newPassword: z.string().min(MIN_PASSWORD).max(500),
});

// Signs out every other device; the reply has a new token for this one.
authRouter.post(
  "/change-password",
  requireLogin,
  route(async (req, res) => {
    const { currentPassword, newPassword } = passwordSchema.parse(req.body);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user.id } });
    if (!(await checkPassword(currentPassword, user.passwordHash))) {
      throw new HttpError(400, "The current password is wrong");
    }
    if (newPassword === currentPassword) throw new HttpError(400, "Choose a different password");
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await hashPassword(newPassword),
        mustChangePassword: false,
        tokenVersion: { increment: 1 },
      },
    });
    ok(res, issueToken(updated, req.login.phone));
  }),
);
