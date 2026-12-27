import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import WebSocket from "ws";
import { FakePlivo, FakeSarvam } from "./fakes.js";

const dbUrl = process.env.TEST_DATABASE_URL;
if (!dbUrl) throw new Error("Set TEST_DATABASE_URL to a throwaway database (its data is deleted)");
process.env.DATABASE_URL = dbUrl;
process.env.SETTINGS_ENCRYPTION_KEY = randomBytes(32).toString("base64");

const { prisma } = await import("../src/lib/prisma.js");
const { signPlivoPost } = await import("../src/lib/plivo.js");

const PUBLIC = "https://calls.example.test";
const PASSWORD = "correct horse battery";
const sarvam = new FakeSarvam();
const plivo = new FakePlivo();
let server: ChildProcess;
let output = "";
let base = "";
let token = "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, check: () => T | Promise<T>, ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}\n${output.slice(-1500)}`);
    await sleep(15);
  }
}

async function api(method: string, path: string, body?: unknown, auth = token) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

function webhook(path: string, params: Record<string, string>, sign = true) {
  const nonce = "12345";
  const signature = sign ? signPlivoPost(PUBLIC + path, params, nonce, plivo.authToken) : "bad";
  return fetch(base + path, {
    method: "POST",
    headers: { "X-Plivo-Signature-V3": signature, "X-Plivo-Signature-V3-Nonce": nonce },
    body: new URLSearchParams(params),
  });
}

/** Plivo's side of one call. */
class PhoneCall {
  events: any[] = [];
  ws!: WebSocket;
  constructor(readonly uuid: string) {}
  static async dial(uuid: string, from: string, to: string) {
    const call = new PhoneCall(uuid);
    const xml = await (await webhook("/api/calls/plivo/inbound", { CallUUID: uuid, From: from, To: to })).text();
    const url = /<Stream [^>]+>(.+)<\/Stream>/.exec(xml)?.[1];
    assert.ok(url, xml);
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
  count(event: string) {
    return this.events.filter((e) => e.event === event).length;
  }
}

const spoken = () => sarvam.tts.flatMap((t) => t.texts);
const quiet = () => sleep(120);
/** A free weekday slot, as the model would write it. */
function nextSlot(time = "11:30", day = 3) {
  const d = new Date(Date.now() + 5.5 * 3600e3 + 86400e3);
  while (d.getUTCDay() !== day) d.setTime(d.getTime() + 86400e3);
  return `${d.toISOString().slice(0, 10)} ${time}`;
}
const booking = (extra = {}) => ({
  name: "book_appointment",
  args: { name: "रमेश", treatment: "cardiology", type: "regular", nextDate: nextSlot(), doctor: "Dr. Rajesh Malhotra", ...extra },
});

before(async () => {
  await prisma.patient.deleteMany();
  await prisma.phoneNumber.deleteMany();
  await prisma.secret.deleteMany();
  await prisma.sarvamConfig.deleteMany();
  await sarvam.start();
  await plivo.start();
  const probe = createServer().listen(0);
  await new Promise((r) => probe.once("listening", r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_BASE_URL: PUBLIC,
      ADMIN_USERNAME: "admin",
      ADMIN_PASSWORD: PASSWORD,
      SARVAM_API_BASE: sarvam.url,
      PLIVO_API_BASE: plivo.url,
    },
  });
  server.stdout!.on("data", (d) => (output += d));
  server.stderr!.on("data", (d) => (output += d));
  await until("server start", () => output.includes("Listening"), 15000);
});
after(async () => {
  server?.kill();
  sarvam.stop();
  plivo.stop();
  await prisma.$disconnect();
});
beforeEach(() => sarvam.reset());

test("admin: login is required everywhere", async () => {
  for (const path of ["/api/patients", "/api/admin/keys", "/api/admin/numbers", "/api/admin/sarvam-config"]) {
    assert.equal((await api("GET", path, undefined, "")).status, 401, path);
  }
  assert.equal((await api("GET", "/api/patients", undefined, "9999999999999.forged")).status, 401);
  assert.equal((await api("POST", "/api/admin/login", { username: "admin", password: "x" }, "")).status, 401);
  const good = await api("POST", "/api/admin/login", { username: "admin", password: PASSWORD }, "");
  assert.equal(good.status, 200);
  token = good.body.data.token;
  assert.equal((await api("GET", "/api/patients")).status, 200);
});

test("admin: calls are refused until keys are set", async () => {
  assert.equal((await webhook("/api/calls/plivo/inbound", { To: "918031234567", CallUUID: "x" })).status, 503);
});

test("admin: keys are encrypted and never returned", async () => {
  const keys = { sarvamApiKey: sarvam.key, plivoAuthId: plivo.authId, plivoAuthToken: plivo.authToken };
  const saved = await api("PUT", "/api/admin/keys", keys);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.data.sarvamApiKey.last4, "1234");
  const shown = JSON.stringify([saved.body, (await api("GET", "/api/admin/keys")).body]);
  const stored = JSON.stringify(await prisma.secret.findMany());
  for (const secret of Object.values(keys)) {
    assert.ok(!shown.includes(secret));
    assert.ok(!stored.includes(secret));
  }
  const check = await api("POST", "/api/admin/keys/test");
  assert.deepEqual(check.body.data, { sarvam: { ok: true }, plivo: { ok: true } });
  assert.equal((await api("PUT", "/api/admin/keys", {})).status, 400);
});

test("admin: settings are validated and merged", async () => {
  const patch = (body: unknown) => api("PATCH", "/api/admin/sarvam-config", body);
  const good = await patch({ tts: { pace: 1.2 }, stt: { keyterms: ["Sanjeevani"] } });
  assert.equal(good.status, 200);
  assert.equal(good.body.data.tts.pace, 1.2);
  assert.equal(good.body.data.tts.speaker, "tarun_hi_sales");
  for (const bad of [
    { tts: { pace: 9 } },
    { tts: { model: "bulbul:v3" } }, // keeps a v4 voice
    { tts: { speaker: "nosuch_hi_voice" } },
    { llm: { reasoningEffort: "high" } }, // with only 512 tokens
    { tts: { sped: 1 } },
    { other: {} },
    [],
  ]) {
    assert.equal((await patch(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await patch({ tts: { speaker: "brandnew_hi_sales" } })).status, 200); // Sarvam knows it
  assert.equal((await patch({ tts: { speaker: "tarun_hi_sales" } })).status, 200);
  assert.equal((await patch({ llm: { reasoningEffort: "low", maxTokens: 2048 } })).status, 200);
  assert.equal((await patch({ llm: { reasoningEffort: "off", maxTokens: 512 } })).status, 200);
});

test("admin: numbers", async () => {
  const add = (body: unknown) => api("POST", "/api/admin/numbers", body);
  assert.equal((await add({ number: "918031234567", label: "Reception" })).body.data.number, "+918031234567");
  const second = await add({
    number: "+91 80 3123 4568",
    label: "Clinic",
    prompt: "You are Ritu from City Clinic.",
    settings: { tts: { speaker: "ritu_hi_sales" } },
  });
  assert.equal(second.status, 201);
  assert.equal((await add({ number: "+918031234567", label: "Again" })).status, 409);
  assert.equal((await add({ number: "+918031234569", label: "X", settings: { tts: { pace: 7 } } })).status, 400);
  assert.equal((await api("PATCH", "/api/admin/numbers/none", { active: false })).status, 404);
  // Shared change that would break the second number's own voice
  const clash = await api("PATCH", "/api/admin/sarvam-config", { tts: { model: "bulbul:v3", speaker: "shubh" } });
  assert.equal(clash.status, 400);
  assert.match(clash.body.error, /918031234568/);
});

test("plivo: forged webhooks, unknown numbers and streams without a token are refused", async () => {
  const params = { CallUUID: "f", From: "919876543210", To: "918031234567" };
  assert.equal((await webhook("/api/calls/plivo/inbound", params, false)).status, 403);
  assert.match(await (await webhook("/api/calls/plivo/inbound", { ...params, To: "918000000000" })).text(), /<Hangup\/>/);
  const ws = new WebSocket(`${base.replace("http", "ws")}/api/calls/stream?token=guess`);
  await assert.rejects(new Promise((r, x) => ws.once("open", r).once("error", x)), /401/);
});

test("call: a new caller books, the agent says goodbye, then the call ends", async () => {
  sarvam.replies = [
    { text: "नमस्ते, Sanjeevani Hospital में आपका स्वागत है। कैसे मदद कर सकता हूँ?" },
    { text: "जी, Dr. Rajesh Malhotra उपलब्ध हैं। 11:30 बजे ठीक रहेगा?" },
    { text: "एक सेकंड।", tools: [booking()] },
    { text: "आपकी appointment हो गई है। धन्यवाद, नमस्ते!", tools: [{ name: "hangup_call", args: {} }] },
  ];
  const call = await PhoneCall.dial("call-1", "919876543210", "918031234567");
  await until("greeting", () => spoken().length >= 2);
  call.send({ event: "media", media: { payload: Buffer.alloc(160).toString("base64") } });
  await until("audio at speech-to-text", () => sarvam.stt[0].audioBytes === 160);
  assert.equal(sarvam.stt[0].query.get("encoding"), "mulaw");
  assert.equal(sarvam.stt[0].query.get("sample_rate"), "8000");
  assert.equal(sarvam.stt[0].query.get("model"), "saaras:v4");
  assert.equal(sarvam.tts[0].config.output_audio_codec, "mulaw");
  assert.equal(sarvam.tts[0].config.pace, 1.2); // set through the admin API
  assert.equal(sarvam.chats[0].reasoning_effort, null);

  await quiet();
  sarvam.hear("सीने में दर्द है, डॉक्टर को दिखाना है");
  await until("second reply", () => spoken().some((t) => t.includes("Malhotra उपलब्ध"))); // "Dr." is not a sentence end
  await quiet();
  sarvam.hear("हाँ ठीक है");
  await until("hangup", () => plivo.hangups.includes("call-1"));

  const patient = await prisma.patient.findFirstOrThrow({ where: { phone: "+919876543210" } });
  assert.equal(patient.name, "रमेश");
  assert.equal(patient.treatment, "cardiology");
  assert.equal(patient.nextDate!.toISOString().slice(11, 16), "06:00"); // 11:30 IST
  assert.ok(spoken().at(-1)!.includes("नमस्ते"));
  assert.ok(call.events.findIndex((e) => e.event === "checkpoint") > call.events.findLastIndex((e) => e.event === "playAudio"));
  const toolResult = sarvam.chats.at(-1).messages.at(-1);
  assert.equal(toolResult.role, "tool");
  assert.equal(JSON.parse(toolResult.content).success, true);
});

test("call: a returning caller's booking is given in Indian time", async () => {
  const call = await PhoneCall.dial("call-2", "09876543210", "918031234567");
  const prompt = (await until("chat", () => sarvam.chats[0])).messages[0].content;
  assert.match(prompt, /RETURNING PATIENT — greet them by name \(रमेश\)/);
  assert.match(prompt, /nextDate=\d{4}-\d\d-\d\d 11:30 IST/);
  call.ws.close();
  await until("hangup", () => plivo.hangups.includes("call-2"));
});

test("call: two calls at once keep their own prompt and voice", async () => {
  const [a, b] = await Promise.all([
    PhoneCall.dial("call-3a", "919811111111", "918031234567"),
    PhoneCall.dial("call-3b", "919811111111", "918031234568"), // same caller, other number
  ]);
  await until("both greetings", () => sarvam.tts.length === 2 && sarvam.tts.every((t) => t.texts.length));
  assert.deepEqual(sarvam.tts.map((t) => t.config.speaker).sort(), ["ritu_hi_sales", "tarun_hi_sales"]);
  const prompts = sarvam.chats.map((c) => c.messages[0].content);
  assert.equal(prompts.filter((p) => p.includes("City Clinic") && !p.includes("Malhotra")).length, 1);
  assert.equal(prompts.filter((p) => p.includes("Malhotra")).length, 1);
  a.ws.close();
  b.ws.close();
  await until("hangups", () => ["call-3a", "call-3b"].every((c) => plivo.hangups.includes(c)));
});

test("call: talking over the agent stops it, and it only remembers what was heard", async () => {
  sarvam.bytesPerChar = 800; // 100 ms per character: a long reply
  sarvam.replies = [{ text: "नमस्ते, यह एक बहुत लंबा जवाब है जो काफ़ी देर तक चलता रहेगा और खत्म नहीं होगा।" }, { text: "जी बताइए।" }];
  const call = await PhoneCall.dial("call-4", "919822222222", "918031234567");
  await until("audio", () => call.count("playAudio") > 0);
  await sleep(1200);
  sarvam.hear("रुकिए");
  await until("playback cleared", () => call.count("clearAudio") > 0, 500);
  const messages = (await until("next chat", () => sarvam.chats[1])).messages;
  const heard = messages.find((m: any) => m.role === "assistant").content;
  assert.ok(heard.endsWith("…") && heard.length < 30, heard);
  assert.equal(messages.at(-1).content, "रुकिए");
  await until("old voice connection closed", () => sarvam.tts[0].closed);
  await until("new reply on a new connection", () => sarvam.tts[1]?.texts.includes("जी बताइए।"));
  call.ws.close();
  await until("hangup", () => plivo.hangups.includes("call-4"));
});

test("call: after a noise the agent picks up again", async () => {
  sarvam.bytesPerChar = 800;
  sarvam.replies = [{ text: "नमस्ते, यह एक लंबा जवाब है जो चलता रहेगा।" }, { text: "जी, मैं कह रहा था।" }];
  const call = await PhoneCall.dial("call-5", "919833333333", "918031234567");
  await until("audio", () => call.count("playAudio") > 0);
  sarvam.hear(null);
  await until("resumed", () => spoken().includes("जी, मैं कह रहा था।"), 4000);
  call.ws.close();
  await until("hangup", () => plivo.hangups.includes("call-5"));
});

test("call: a booking still finishes when the caller speaks during it", async () => {
  let holding: Promise<void> | undefined;
  sarvam.replies = [{ text: "नमस्ते।" }, { text: "एक सेकंड।", tools: [booking({ name: "सीता" })] }];
  const call = await PhoneCall.dial("call-6", "919844444444", "918031234567");
  await until("greeting", () => spoken().length > 0);
  await quiet();
  // Hold the patient's row, so the booking is still running when the caller speaks
  let release = () => {};
  const released = new Promise<void>((r) => (release = r));
  const locked = new Promise<void>((resolve) => {
    holding = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM patients WHERE phone = '+919844444444' FOR UPDATE`;
      resolve();
      await released;
    });
  });
  await locked;
  sarvam.hear("बुक कर दीजिए");
  await until("tool call sent", () => sarvam.chats.length === 2);
  await until("agent speaks before the tool", () => spoken().includes("एक सेकंड।"));
  sarvam.hear("और सुनिए");
  await sleep(200);
  release();
  await holding;
  const messages = (await until("next chat", () => sarvam.chats.at(-1).messages.at(-1).content.endsWith("और सुनिए") && sarvam.chats.at(-1))).messages;
  // Every tool call must be followed by its result, or the API refuses the history
  messages.forEach((m: any, i: number) => m.tool_calls?.forEach((c: any, k: number) => assert.equal(messages[i + 1 + k].tool_call_id, c.id)));
  assert.equal((await prisma.patient.findFirstOrThrow({ where: { phone: "+919844444444" } })).name, "सीता");
  messages.slice(1).forEach((m: any, i: number) => assert.ok(!(m.role === "user" && messages[i].role === "user")));
  call.ws.close();
  await until("hangup", () => plivo.hangups.includes("call-6"), 12000);
});

test("call: impossible slots are refused and the call can't end on a failed booking", async () => {
  sarvam.replies = [
    { text: "नमस्ते।" },
    { tools: [booking({ nextDate: nextSlot("11:30", 0) })] }, // Sunday
    { tools: [booking({ nextDate: nextSlot("21:00") })] },
    { tools: [booking({ nextDate: "2020-01-01 11:30" })] },
    { tools: [{ name: "hangup_call", args: {} }] },
    { tools: [{ name: "book_appointment", args: "{broken" }] },
    { text: "कौन सा दिन ठीक रहेगा?" },
  ];
  const call = await PhoneCall.dial("call-7", "919855555555", "918031234567");
  await until("greeting", () => spoken().length > 0);
  await quiet();
  sarvam.hear("बुक करो");
  await until("chats", () => sarvam.chats.length >= 7);
  const results = sarvam.chats.at(-1).messages.filter((m: any) => m.role === "tool").map((m: any) => JSON.parse(m.content));
  assert.equal(results.length, 5);
  assert.ok(results.every((r: any) => r.success === false));
  assert.match(results[0].error, /Sunday/);
  assert.ok(!plivo.hangups.includes("call-7"));
  call.ws.close();
  await until("hangup", () => plivo.hangups.includes("call-7"));
});

test("call: emergency bookings need no slot", async () => {
  sarvam.replies = [
    { text: "नमस्ते।" },
    { tools: [booking({ type: "emergency", nextDate: undefined })] },
    { text: "तुरंत hospital आ जाइए।" },
  ];
  const call = await PhoneCall.dial("call-8", "919866666666", "918031234567");
  await until("greeting", () => spoken().length > 0);
  await quiet();
  sarvam.hear("एक्सीडेंट हो गया है");
  await until("reply", () => spoken().includes("तुरंत hospital आ जाइए।"));
  const patient = await prisma.patient.findFirstOrThrow({ where: { phone: "+919866666666" } });
  assert.equal(patient.type, "emergency");
  assert.equal(patient.nextDate, null);
  call.ws.close();
  await until("hangup", () => plivo.hangups.includes("call-8"));
});

test("call: an agreed booking is saved after the caller hangs up, in silence", async () => {
  sarvam.replies = [{ text: "नमस्ते।" }, { text: "कल 11:30 बजे, ठीक है।" }, { tools: [booking({ name: "गीता" })] }, { text: "हो गया।" }];
  const call = await PhoneCall.dial("call-9", "919877777777", "918031234567");
  await until("greeting", () => spoken().length > 0);
  await quiet();
  sarvam.hear("हाँ पक्का");
  await until("reply", () => spoken().length === 2);
  await quiet();
  call.ws.close();
  await until("hangup", () => plivo.hangups.includes("call-9"));
  assert.equal((await prisma.patient.findFirstOrThrow({ where: { phone: "+919877777777" } })).name, "गीता");
  assert.ok(!spoken().includes("हो गया।"));
});

test("call: empty and failed replies are retried, dropped connections come back", async () => {
  sarvam.replies = [{ text: "" }, { text: "नमस्ते जी।" }, { status: 500 }, { text: "जी हाँ।" }, { text: "" }, { text: "" }];
  const call = await PhoneCall.dial("call-10", "919888888888", "918031234567");
  await until("greeting after an empty reply", () => spoken().includes("नमस्ते जी।"));
  await quiet();
  sarvam.stt[0].ws.terminate();
  sarvam.tts[0].ws.terminate();
  await until("both reconnected", () => sarvam.stt.length === 2 && sarvam.tts.length === 2);
  sarvam.hear("सुनाई दे रहा है?");
  await until("reply after a 500", () => sarvam.tts[1].texts.includes("जी हाँ।"));
  await quiet();
  sarvam.hear("हेलो");
  await until("fallback line", () => spoken().some((t) => t.includes("माफ़ कीजिए")));
  call.ws.close();
  await until("hangup", () => plivo.hangups.includes("call-10"));
});

test("call: a wrong Sarvam key ends the call instead of leaving silence", async () => {
  await api("PUT", "/api/admin/keys", { sarvamApiKey: "wrong-key-0000" });
  await PhoneCall.dial("call-11", "919899999999", "918031234567");
  await until("hangup", () => plivo.hangups.includes("call-11"));
  await api("PUT", "/api/admin/keys", { sarvamApiKey: sarvam.key });
});

test("browser test call: PCM audio both ways and a one-time token", async () => {
  const patient = (await api("POST", "/api/patients", { name: "Test", phone: "9812345678" })).body.data;
  const { token: callToken } = (await api("POST", "/api/admin/test-call", { patientId: patient.id })).body.data;
  const url = `${base.replace("http", "ws")}/api/calls/monitor?token=${callToken}`;
  const events: any[] = [];
  let pcm = 0;
  sarvam.bytesPerChar = 21; // odd-sized chunks
  const ws = new WebSocket(url);
  ws.on("message", (raw, binary) => {
    if (!binary) return events.push(JSON.parse(raw.toString()));
    assert.equal((raw as Buffer).length % 2, 0);
    pcm += (raw as Buffer).length;
  });
  await until("ready, transcript and audio", () => pcm > 0 && events.some((e) => e.type === "transcript"));
  assert.equal(events[0].type, "ready");
  assert.equal(events[0].scenario, "new");
  assert.equal(sarvam.stt[0].query.get("encoding"), "linear16");
  assert.equal(sarvam.tts[0].config.speech_sample_rate, 24000);
  const again = new WebSocket(url);
  await assert.rejects(new Promise((r, x) => again.once("open", r).once("error", x)), /401/);
  ws.close();
});
