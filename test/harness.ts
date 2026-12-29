import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { AddressInfo, createServer } from "node:net";
import { after, before } from "node:test";
import pg from "pg";
import WebSocket from "ws";
import { FakePlivo, FakeSarvam } from "./fakes.js";

/**
 * Starts the real server against a database of its own and local fakes of
 * Sarvam and Plivo. Every test file gets a fresh copy of TEST_DATABASE_URL
 * (an empty, migrated database), so the files can run side by side.
 */

const template = process.env.TEST_DATABASE_URL;
if (!template) throw new Error("Set TEST_DATABASE_URL to an empty database with the migrations applied");

export const PUBLIC = "https://calls.example.test";
export const OWNER = { email: "owner@clinic.test", password: "correct horse battery" };
export const NUMBER = "918031234567";
export const sarvam = new FakeSarvam();
export const plivo = new FakePlivo();

const url = new URL(template);
const templateName = url.pathname.slice(1);
const dbName = `${templateName}_${process.pid}`;
url.pathname = `/${dbName}`;
process.env.DATABASE_URL = url.href;
process.env.SETTINGS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
const { prisma } = await import("../src/lib/prisma.js");
const { signPlivoPost } = await import("../src/lib/plivo.js");
export { prisma };

let server: ChildProcess | undefined;
let output = "";
export let base = "";
let ownerToken = "";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const quiet = () => sleep(120);

export async function until<T>(what: string, check: () => T | Promise<T>, ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}\n${output.slice(-1500)}`);
    await sleep(15);
  }
}

async function admin(sql: string) {
  const db = new URL(template!);
  db.pathname = "/postgres";
  const client = new pg.Client({ connectionString: db.href });
  await client.connect();
  await client.query(sql);
  await client.end();
}

export async function startServer() {
  const probe = createServer().listen(0);
  await new Promise((r) => probe.once("listening", r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  output = "";
  server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_BASE_URL: PUBLIC,
      ADMIN_EMAIL: OWNER.email,
      ADMIN_PASSWORD: OWNER.password,
      SARVAM_API_BASE: sarvam.url,
      PLIVO_API_BASE: plivo.url,
      FRONTEND_URL: "https://portal.example.test",
      DIALER_TICK_MS: "100",
      SUMMARY_RETRY_MS: "300",
      SARVAM_BATCH_POLL_MS: "20",
    },
  });
  server.stdout!.on("data", (d) => (output += d));
  server.stderr!.on("data", (d) => (output += d));
  await until("server start", () => output.includes("Listening"), 30000);
}

/** Kills it mid-work, like a crash. */
export async function stopServer() {
  const running = server;
  server = undefined;
  if (!running || running.exitCode !== null) return;
  const gone = new Promise((r) => running.once("exit", r));
  running.kill("SIGKILL");
  await gone;
}

export const api = async (method: string, path: string, body?: unknown, token = ownerToken) => {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any, headers: res.headers };
};

/** The same, for requests that must succeed. */
export async function good(method: string, path: string, body?: unknown, token = ownerToken) {
  const res = await api(method, path, body, token);
  assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
}

export async function login(email: string, password: string): Promise<string> {
  return (await good("POST", "/api/auth/login", { email, password }, "")).token;
}

/** A team member who has already chosen their own password. */
export async function member(name: string, permissions: string[]) {
  const role = await good("POST", "/api/roles", { name: `${name} role`, permissions });
  const email = `${name.toLowerCase()}@clinic.test`;
  const user = await good("POST", "/api/team", { name, email, roleId: role.id, password: "first password 1" });
  const first = await login(email, "first password 1");
  const { token } = await good(
    "POST",
    "/api/auth/change-password",
    { currentPassword: "first password 1", newPassword: "second password 2" },
    first,
  );
  return { id: user.id as string, email, token: token as string };
}

/** Call in the hook-less top level of a test file. `setup` also saves keys, a number and a doctor. */
export function useServer({ setup }: { setup: boolean }) {
  before(async () => {
    await admin(`CREATE DATABASE "${dbName}" TEMPLATE "${templateName}"`);
    await sarvam.start();
    await plivo.start();
    await startServer();
    ownerToken = await login(OWNER.email, OWNER.password);
    if (!setup) return;
    await good("PUT", "/api/settings/keys", {
      sarvamApiKey: sarvam.key,
      plivoAuthId: plivo.authId,
      plivoAuthToken: plivo.authToken,
    });
    await good("POST", "/api/settings/numbers", { number: NUMBER, label: "Reception" });
    await addDoctor("Dr. Rajesh Malhotra", "Cardiology");
  });
  after(async () => {
    await stopServer();
    sarvam.stop();
    plivo.stop();
    await prisma.$disconnect();
    await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  });
}

/** Works Monday to Saturday, 10:00 to 20:00. */
export const addDoctor = (name: string, speciality: string) =>
  good("POST", "/api/doctors", {
    name,
    designation: "MD",
    speciality,
    timings: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start: "10:00", end: "20:00" })),
  });

/** An upcoming day of the week in India, at least a day away, as the model would write a slot. */
export function nextSlot(time = "11:30", day = 3) {
  const d = new Date(Date.now() + 5.5 * 3600e3 + 86400e3);
  while (d.getUTCDay() !== day) d.setTime(d.getTime() + 86400e3);
  return `${d.toISOString().slice(0, 10)} ${time}`;
}
export const isoSlot = (time?: string, day?: number) => `${nextSlot(time, day).replace(" ", "T")}:00+05:30`;

export const booking = (extra: object = {}) => ({
  name: "book_appointment",
  args: { patient: "new", name: "रमेश", relation: "self", problem: "chest pain", nextDate: nextSlot(), doctor: "Dr. Rajesh Malhotra", ...extra },
});
export const info = (name = "रमेश", purpose = "Wants a visit") => ({ name: "save_caller_info", args: { name, purpose } });
export const bye = { name: "hangup_call", args: {} };

export function webhook(path: string, params: Record<string, string>, sign = true) {
  const nonce = "12345";
  const signature = sign ? signPlivoPost(PUBLIC + path, params, nonce, plivo.authToken) : "bad";
  return fetch(base + path, {
    method: "POST",
    headers: { "X-Plivo-Signature-V3": signature, "X-Plivo-Signature-V3-Nonce": nonce },
    body: new URLSearchParams(params),
  });
}

/** Plivo's side of one call. */
export class PhoneCall {
  events: any[] = [];
  ws!: WebSocket;
  constructor(readonly uuid: string) {}

  /** Someone calls the clinic. */
  static async dial(uuid: string, from: string, to = NUMBER) {
    const xml = await (await webhook("/api/calls/plivo/inbound", { CallUUID: uuid, From: from, To: to })).text();
    return PhoneCall.stream(uuid, xml);
  }

  /** The person we called picks up. */
  static async pickUp(uuid: string, answerUrl: string) {
    const path = answerUrl.replace(PUBLIC, "");
    return PhoneCall.stream(uuid, await (await webhook(path, { CallUUID: uuid })).text());
  }

  private static async stream(uuid: string, xml: string) {
    const call = new PhoneCall(uuid);
    const url = /<Stream [^>]+>(.+)<\/Stream>/.exec(xml)?.[1];
    assert.ok(url, xml + output.slice(-800));
    assert.ok(url.startsWith("wss://calls.example.test/api/calls/stream?token="));
    call.ws = new WebSocket(url.replace(PUBLIC.replace("https", "wss"), base.replace("http", "ws")));
    call.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      call.events.push(m);
      if (m.event === "checkpoint") call.send({ event: "playedStream", streamId: "s", name: m.name });
    });
    await new Promise((r, x) => call.ws.once("open", r).once("error", x));
    call.send({ event: "start", start: { callId: uuid, streamId: `stream-${uuid}` } });
    return call;
  }

  send(m: object) {
    this.ws.send(JSON.stringify(m));
  }
  say(bytes: Buffer) {
    this.send({ event: "media", media: { payload: bytes.toString("base64") } });
  }
  count(event: string) {
    return this.events.filter((e) => e.event === event).length;
  }
  /** The call's record, once it is over. */
  ended() {
    return until(`end of ${this.uuid}`, () => prisma.call.findFirst({ where: { plivoUuid: this.uuid, endedAt: { not: null } } }), 15000);
  }
}

export const spoken = () => sarvam.tts.flatMap((t) => t.texts);
export const patientsOf = (phone: string) => prisma.patient.findMany({ where: { client: { phone } }, orderBy: { createdAt: "asc" } });
/** Results of the tools the agent has used, as the model saw them. */
export const toolResults = () =>
  sarvam.chats.at(-1).messages.filter((m: any) => m.role === "tool").map((m: any) => JSON.parse(m.content));
