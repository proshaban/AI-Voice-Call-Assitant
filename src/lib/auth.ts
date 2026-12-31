import { createHash, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual } from "crypto";
import type { NextFunction, Request, Response } from "express";
import { permissionsOf, SessionUser } from "./permissions.js";
import { prisma } from "./prisma.js";
import { encryptionKey } from "./secrets.js";

/** Team logins: scrypt passwords and signed bearer tokens. */

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
/** The phone app has to take calls for weeks without a new login. */
export const TOKEN_TTL_PHONE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_FAILURES = 10;
/** For one address trying many emails. Higher: a whole clinic can share one address. */
const MAX_FAILURES_PER_IP = 50;
const LOCK_MS = 15 * 60 * 1000;
export const MIN_PASSWORD = 12;

// ── Passwords ─────────────────────────────────────────────────────────────

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("base64")}.${(await derive(password, salt)).toString("base64")}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(".").map((s) => Buffer.from(s, "base64"));
  return timingSafeEqual(await derive(password, salt), hash);
}

// Compared against when the email is unknown, so both cases take equally long.
let nobody: Promise<string> | null = null;

// ── Tokens: userId.tokenVersion.expires[.phone].signature ─────────────────

const signingKey = () => Buffer.from(hkdfSync("sha256", encryptionKey(), "clinicmate", "login-token", 32));
const sign = (payload: string) => createHmac("sha256", signingKey()).update(payload).digest("base64url");

function same(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function issueToken(user: { id: string; tokenVersion: number }, phone = false) {
  const expires = Date.now() + (phone ? TOKEN_TTL_PHONE_MS : TOKEN_TTL_MS);
  const payload = `${user.id}.${user.tokenVersion}.${expires}${phone ? ".phone" : ""}`;
  return { token: `${payload}.${sign(payload)}`, expiresAt: new Date(expires).toISOString() };
}

// ── Login ─────────────────────────────────────────────────────────────────

const failures = new Map<string, { count: number; resetAt: number }>();

export type LoginResult =
  | { ok: true; token: string; expiresAt: string; userId: string }
  | { ok: false; status: 401 | 429; error: string };

export async function login(emailInput: unknown, passwordInput: unknown, ip: string, phone = false): Promise<LoginResult> {
  const email = String(emailInput ?? "").trim().toLowerCase().slice(0, 200);
  const password = String(passwordInput ?? "").slice(0, 500);
  const now = Date.now();
  for (const [key, f] of failures) if (f.resetAt <= now) failures.delete(key);
  const limits: [string, number][] = [[`${ip}|${email}`, MAX_FAILURES], [ip, MAX_FAILURES_PER_IP]];
  if (limits.some(([key, max]) => (failures.get(key)?.count ?? 0) >= max)) {
    return { ok: false, status: 429, error: "Too many failed logins. Try again in 15 minutes." };
  }
  // Counted before the slow check, so parallel guesses can't slip through.
  for (const [key] of limits) {
    const f = failures.get(key);
    failures.set(key, { count: (f?.count ?? 0) + 1, resetAt: f?.resetAt ?? now + LOCK_MS });
  }

  const user = await prisma.user.findUnique({ where: { email } });
  nobody ??= hashPassword(randomBytes(16).toString("hex"));
  const right = await checkPassword(password, user?.passwordHash ?? (await nobody));
  if (!user || !right || !user.active) {
    return { ok: false, status: 401, error: "Wrong email or password" };
  }
  failures.delete(limits[0][0]);
  const perIp = failures.get(ip);
  if (perIp) perIp.count--;
  return { ok: true, ...issueToken(user, phone), userId: user.id };
}

/** The person as they are now, or null when they can't use the app (any more). */
export async function loadUser(id: string, tokenVersion?: number): Promise<SessionUser | null> {
  const user = await prisma.user.findUnique({ where: { id }, include: { role: true } });
  if (!user?.active || (tokenVersion !== undefined && user.tokenVersion !== tokenVersion)) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: { id: user.role.id, name: user.role.name, isSystem: user.role.isSystem },
    mustChangePassword: user.mustChangePassword,
    permissions: permissionsOf(user.role),
  };
}

type Login = { user: SessionUser; tokenVersion: number; phone: boolean };

async function loginOfToken(token: string): Promise<Login | null> {
  const parts = token.split(".");
  const signature = parts.pop() ?? "";
  const [id, version, expires, kind] = parts;
  const phone = kind === "phone";
  if (parts.length !== (phone ? 4 : 3)) return null;
  if (!same(signature, sign(parts.join("."))) || !(Number(expires) > Date.now())) return null;
  const user = await loadUser(id, Number(version));
  return user && { user, tokenVersion: Number(version), phone };
}

export async function requireLogin(req: Request, res: Response, next: NextFunction) {
  try {
    const token = /^Bearer (.+)$/.exec(req.get("authorization") ?? "")?.[1];
    const login = token ? await loginOfToken(token) : null;
    if (!login) return void res.status(401).json({ success: false, error: "Login required" });
    req.user = login.user;
    req.login = { tokenVersion: login.tokenVersion, phone: login.phone };
    next();
  } catch (err) {
    next(err);
  }
}

/** After requireLogin: a first, given password must be replaced before anything else. */
export function requireOwnPassword(req: Request, res: Response, next: NextFunction) {
  if (!req.user.mustChangePassword) return next();
  res.status(403).json({ success: false, error: "Change your password first", code: "password_change_required" });
}

// ── First start ───────────────────────────────────────────────────────────

/** Creates the first Admin from the env when there is no team yet. */
export async function ensureAdmin(): Promise<void> {
  encryptionKey(); // stops the server from starting without a valid key
  if (await prisma.user.count()) return;
  const email = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD ?? "";
  if (!/^\S+@\S+$/.test(email) || password.length < MIN_PASSWORD) {
    throw new Error(`Set ADMIN_EMAIL and an ADMIN_PASSWORD of at least ${MIN_PASSWORD} characters for the first login`);
  }
  const role =
    (await prisma.role.findFirst({ where: { isSystem: true } })) ??
    (await prisma.role.create({ data: { name: "Admin", isSystem: true } }));
  await prisma.user.create({
    data: { name: "Admin", email, passwordHash: await hashPassword(password), roleId: role.id },
  });
  console.log(`> Created the first login: ${email}`);
}
