import type { ErrorRequestHandler, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { SettingsError } from "./sarvam/settings.js";

/** Shared by every route: replies, errors, paging. */

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Passes a failed handler to Express: an unhandled one would stop the server and its calls. */
export const route =
  (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) =>
    void handler(req, res).catch(next);

export const ok = (res: Response, data: unknown, status = 200) =>
  res.status(status).json({ success: true, data });

const pageSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

/** ?page=&pageSize= as Prisma's skip and take. */
export function paging(req: Request) {
  const { page, pageSize } = pageSchema.parse(req.query);
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

export const okPage = (
  res: Response,
  data: unknown[],
  total: number,
  { page, pageSize }: { page: number; pageSize: number },
) =>
  res.json({
    success: true,
    data,
    pagination: { page, pageSize, total, pages: Math.ceil(total / pageSize) },
  });

export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const fail = (status: number, error: string) => res.status(status).json({ success: false, error });
  if (err instanceof z.ZodError) {
    return void fail(
      400,
      err.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; "),
    );
  }
  if (err instanceof SettingsError) return void fail(400, err.message);
  if (err instanceof HttpError) return void fail(err.status, err.message);
  if (err?.code === "P2002") return void fail(409, "This already exists");
  if (err?.code === "P2025") return void fail(404, "Not found");
  if (err?.code === "P2003") return void fail(409, "This is still in use, or refers to something that does not exist");
  // Errors of the body parser carry their own 4xx status
  if (err?.status >= 400 && err?.status < 500) return void fail(err.status, "The request could not be read");
  console.error("[api]", err);
  fail(500, "Something went wrong. See the server log.");
};
