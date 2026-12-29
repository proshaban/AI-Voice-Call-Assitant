import { createHash, createHmac, hkdfSync, timingSafeEqual } from "crypto";
import type { NextFunction, Request, Response } from "express";
import { encryptionKey } from "./secrets.js";

/** Admin login: one account from the env, and signed bearer tokens. */

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_FAILURES = 10;
const LOCK_MS = 15 * 60 * 1000;

const failures = new Map<string, { count: number; resetAt: number }>();

function credentials() {
  const username = process.env.ADMIN_USERNAME ?? "";
  const password = process.env.ADMIN_PASSWORD ?? "";
  if (!username || password.length < 12) {
    throw new Error("Set ADMIN_USERNAME and an ADMIN_PASSWORD of at least 12 characters");
  }
  return { username, password };
}

/** Stops the server from starting with a missing or weak admin setup. */
export function assertAdminConfig(): void {
  credentials();
  encryptionKey();
}

// Bound to the login too, so changing the password signs everyone out.
function signingKey(): Buffer {
  const { username, password } = credentials();
  return Buffer.from(
    hkdfSync("sha256", encryptionKey(), `${username}\n${password}`, "admin-token", 32),
  );
}

function same(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}

const sign = (payload: string) =>
  createHmac("sha256", signingKey()).update(payload).digest("base64url");

export type LoginResult =
  | { ok: true; token: string; expiresAt: string }
  | { ok: false; status: 401 | 429; error: string };

export function login(username: unknown, password: unknown, ip: string): LoginResult {
  const now = Date.now();
  for (const [key, f] of failures) if (f.resetAt <= now) failures.delete(key);
  const failed = failures.get(ip);
  if (failed && failed.count >= MAX_FAILURES) {
    return { ok: false, status: 429, error: "Too many failed logins. Try again in 15 minutes." };
  }

  const admin = credentials();
  const userOk = same(String(username ?? ""), admin.username);
  const passOk = same(String(password ?? ""), admin.password);
  if (!userOk || !passOk) {
    failures.set(ip, { count: (failed?.count ?? 0) + 1, resetAt: failed?.resetAt ?? now + LOCK_MS });
    return { ok: false, status: 401, error: "Wrong username or password" };
  }

  failures.delete(ip);
  const expires = now + TOKEN_TTL_MS;
  const payload = String(expires);
  return {
    ok: true,
    token: `${payload}.${sign(payload)}`,
    expiresAt: new Date(expires).toISOString(),
  };
}

function validToken(token: string): boolean {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return false;
  return same(signature, sign(payload)) && Number(payload) > Date.now();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const token = /^Bearer (.+)$/.exec(req.get("authorization") ?? "")?.[1];
  if (token && validToken(token)) return next();
  res.status(401).json({ success: false, error: "Admin login required" });
}
