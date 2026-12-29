import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { requireLogin, requireOwnPassword } from "./lib/auth.js";
import { errorHandler } from "./lib/http.js";
import { authRouter } from "./routes/auth.routes.js";
import { callsRouter } from "./routes/calls.routes.js";
import { clientsRouter } from "./routes/clients.routes.js";
import { dashboardRouter } from "./routes/dashboard.routes.js";
import { doctorsRouter } from "./routes/doctors.routes.js";
import { patientsRouter } from "./routes/patients.routes.js";
import { rolesRouter } from "./routes/roles.routes.js";
import { settingsRouter } from "./routes/settings.routes.js";
import { teamRouter } from "./routes/team.routes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();

  // Behind a proxy (Render, ngrok) the login limit needs the visitor's own address
  if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || 1);

  const frontends = (process.env.FRONTEND_URL ?? "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
  app.use(cors({ origin: frontends }));
  app.use(express.json());
  // Plivo webhooks post form-urlencoded data (flat keys, as its signature expects)
  app.use(express.urlencoded({ extended: false }));
  // Local browser test page (test.html)
  app.use(express.static(path.join(__dirname, "..", "public")));

  app.get("/health", (_req, res) => res.json({ status: "ok" }));

  app.use("/api/auth", authRouter);
  // Has Plivo's webhooks, so it checks the login itself
  app.use("/api/calls", callsRouter);

  const login = [requireLogin, requireOwnPassword];
  app.use("/api/dashboard", login, dashboardRouter);
  app.use("/api/clients", login, clientsRouter);
  app.use("/api/patients", login, patientsRouter);
  app.use("/api/doctors", login, doctorsRouter);
  app.use("/api/team", login, teamRouter);
  app.use("/api/roles", login, rolesRouter);
  app.use("/api/settings", login, settingsRouter);

  app.use("/api", (_req, res) => void res.status(404).json({ success: false, error: "Not found" }));
  app.use(errorHandler);
  return app;
}
