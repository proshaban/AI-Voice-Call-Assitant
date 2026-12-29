import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { callsRouter } from "./routes/calls.routes.js";
import { patientsRouter } from "./routes/patients.routes.js";
import { adminRouter } from "./routes/admin.routes.js";
import { requireAdmin } from "./lib/adminAuth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();

  app.use(cors());
  app.use(express.json());
  // Plivo webhooks post form-urlencoded data (flat keys, as its signature expects)
  app.use(express.urlencoded({ extended: false }));
  // Local browser test page (test.html)
  app.use(express.static(path.join(__dirname, "..", "public")));

  app.get("/health", (_req, res) => res.json({ status: "ok" }));

  app.use("/api/calls", callsRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/patients", requireAdmin, patientsRouter);

  return app;
}
