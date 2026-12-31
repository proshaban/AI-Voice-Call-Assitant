import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import WebSocket from "ws";
import {
  api, base, good, member, PhoneCall, plivo, prisma, quiet, sarvam, sleep, spoken, until, useServer, webhook,
} from "./harness.js";

useServer({ setup: true });
beforeEach(() => {
  sarvam.reset();
  plivo.placed = [];
});

const PERMISSIONS = ["calls.view", "calls.make", "clients.view", "patients.view"];
const OPEN = [0, 1, 2, 3, 4, 5, 6].map(() => ({ open: true, start: "00:00", end: "23:59" }));

/** A team member's open portal. */
class Portal {
  events: any[] = [];
  pcm = 0;
  ws!: WebSocket;
  static async open(token: string) {
    const portal = new Portal();
    const ticket = await good("POST", "/api/calls/agent-ticket", {}, token);
    portal.ws = new WebSocket(`${base.replace("http", "ws")}/api/calls/agent?token=${ticket.token}`);
    portal.ws.on("message", (raw, binary) => {
      if (binary) portal.pcm += (raw as Buffer).length;
      else portal.events.push(JSON.parse(raw.toString()));
    });
    await portal.got("ready");
    return portal;
  }
  got(type: string, callId?: string) {
    return until(`portal: ${type}`, () => this.events.find((e) => e.type === type && (!callId || e.callId === callId)), 8000);
  }
  send(m: object) {
    this.ws.send(JSON.stringify(m));
  }
  async close() {
    this.ws.close();
    await new Promise((r) => this.ws.once("close", r));
    await quiet();
  }
}

/** Sound goes both ways between the phone and this portal. */
async function talk(call: PhoneCall, portal: Portal) {
  const before = portal.pcm;
  call.say(Buffer.alloc(160, 0x80));
  await until("the caller in the browser", () => portal.pcm - before === 320);
  const played = call.count("playAudio");
  portal.ws.send(Buffer.alloc(320));
  await until("the member on the phone", () => call.count("playAudio") > played);
  const audio = call.events.filter((e) => e.event === "playAudio").at(-1).media;
  assert.equal(audio.contentType, "audio/x-mulaw");
  assert.deepEqual(Buffer.from(audio.payload, "base64"), Buffer.alloc(160, 0xff)); // silence in mulaw
}

let asha: Awaited<ReturnType<typeof member>>;
let bala: Awaited<ReturnType<typeof member>>;
let mine: any;
let theirs: any;

test("member call: only with permission, and only own patients", async () => {
  asha = await member("Asha", PERMISSIONS);
  bala = await member("Bala", PERMISSIONS);
  const viewer = await member("Watcher", ["calls.view"]);
  mine = await good("POST", "/api/patients", { phone: "9822200001", name: "Lata", assignedTo: { type: "member", id: asha.id } });
  theirs = await good("POST", "/api/patients", { phone: "9822200002", name: "Mohan", assignedTo: { type: "member", id: bala.id } });
  assert.equal((await api("POST", "/api/calls/agent-ticket", {}, viewer.token)).status, 403);
  const portal = await Portal.open(asha.token);
  portal.send({ type: "dial", patientId: theirs.id });
  assert.match((await portal.got("error")).message, /not found/);
  assert.equal(plivo.placed.length, 0);
  await portal.close();
});

test("member call: talks to a patient in the browser, survives a lost connection, and is summarised", async () => {
  let portal = await Portal.open(asha.token);
  portal.send({ type: "dial", patientId: mine.id });
  const { callId } = await portal.got("dialling");
  const placed = await until("the call", () => plivo.placed[0]);
  assert.equal(placed.to, "919822200001");
  const call = await PhoneCall.pickUp("mem-1", placed.answer_url);
  await portal.got("connected", callId);
  await talk(call, portal);

  portal.send({ type: "dial", patientId: mine.id });
  assert.match((await portal.got("error")).message, /already on a call/);

  await portal.close();
  portal = await Portal.open(asha.token);
  assert.equal((await portal.got("connected", callId)).resumed, true);
  await talk(call, portal);

  portal.send({ type: "hangup", callId });
  const row = await call.ended();
  await portal.got("ended", callId);
  assert.deepEqual(
    [row.type, row.status, row.handledBy, row.userId, row.patientId],
    ["outbound_new", "normal_hangup", "member", asha.id, mine.id],
  );
  assert.ok(plivo.hangups.includes("mem-1"));
  assert.equal(sarvam.stt.length, 0, "the AI is not on this call");

  const { callback } = plivo.recorded.find((r) => r.uuid === "mem-1")!;
  await webhook(callback.replace(/^https:\/\/[^/]+/, ""), { record_url: `${plivo.url}/recordings/call.mp3` });
  await until("summary", async () => (await good("GET", `/api/calls/${callId}`, undefined, asha.token)).summary, 10_000);
  assert.equal((await api("GET", `/api/calls/${callId}`, undefined, bala.token)).status, 404);
  await portal.close();
});

test("member call: given up before the phone is answered", async () => {
  const portal = await Portal.open(asha.token);
  portal.send({ type: "dial", patientId: mine.id });
  const { callId } = await portal.got("dialling");
  await until("the call", () => plivo.placed[0]);
  await quiet();
  portal.send({ type: "hangup", callId });
  const row = await until("closed", () => prisma.call.findFirst({ where: { id: callId, endedAt: { not: null } } }));
  assert.deepEqual([row.status, row.summaryState], ["no_answer", "skipped"]);
  assert.ok(plivo.hangups.some((h) => h.startsWith("req-")));
  const late = await webhook(plivo.placed[0].answer_url.replace(/^https:\/\/[^/]+/, ""), { CallUUID: "mem-late" });
  assert.match(await late.text(), /<Hangup\/>/);

  // And the other way round: nobody picks up
  portal.events = [];
  portal.send({ type: "dial", patientId: mine.id });
  const second = (await portal.got("dialling")).callId;
  await until("the call", () => plivo.placed[1]);
  await webhook(plivo.placed[1].ring_url.replace(/^https:\/\/[^/]+/, ""), { CallUUID: "mem-na" });
  await until("the other phone ringing", () => portal.events.find((e) => e.type === "dialling" && e.callId === second && e.phoneRings));
  await webhook(plivo.placed[1].hangup_url.replace(/^https:\/\/[^/]+/, ""), { CallUUID: "mem-na", HangupCauseName: "Busy" });
  assert.equal((await portal.got("ended", second)).reason, "busy");
  await portal.close();
});

test("member call: calls a client back who has no patient, only when they may see them", async () => {
  const boss = await member("Chitra", [...PERMISSIONS, "patients.view_all"]);
  const client = await good("POST", "/api/clients", { phone: "9822200055", name: "New caller" });
  const [portal, other] = [await Portal.open(boss.token), await Portal.open(asha.token)];
  other.send({ type: "dial", clientId: client.id });
  assert.match((await other.got("error")).message, /not found/);
  portal.send({ type: "dial", clientId: client.id, patientId: mine.id }); // of another client
  assert.match((await portal.got("error")).message, /not found/);
  assert.equal(plivo.placed.length, 0);

  portal.send({ type: "dial", clientId: client.id });
  const { callId, patient } = await portal.got("dialling");
  assert.equal(patient, null);
  assert.equal((await until("the call", () => plivo.placed[0])).to, "919822200055");
  await quiet();
  portal.send({ type: "hangup", callId });
  const row = await until("closed", () => prisma.call.findFirst({ where: { id: callId, endedAt: { not: null } } }));
  assert.deepEqual([row.clientId, row.patientId, row.userId], [client.id, null, boss.id]);
  await Promise.all([portal.close(), other.close()]);
});

test("member call: any number from the dialer, which becomes a client", async () => {
  const portal = await Portal.open(asha.token);
  portal.send({ type: "dial", phone: "112" });
  assert.match((await portal.got("error")).message, /not complete/);
  portal.send({ type: "dial", phone: "+91 98222 00066" });
  const { callId, client } = await portal.got("dialling");
  assert.equal(client.phone, "9822200066");
  assert.equal((await until("the call", () => plivo.placed[0])).to, "919822200066");
  await quiet();
  portal.send({ type: "hangup", callId });
  const row = await until("closed", () => prisma.call.findFirst({ where: { id: callId, endedAt: { not: null } } }));
  assert.deepEqual([row.clientId, row.patientId, row.userId], [client.id, null, asha.id]);

  // Another country, which the Plivo account may not call
  portal.events = [];
  portal.send({ type: "dial", phone: "00971 50 123 4567" });
  const abroad = await portal.got("dialling");
  assert.equal(abroad.client.phone, "+971501234567");
  const placed = await until("the call", () => plivo.placed[1]);
  assert.equal(placed.to, "971501234567");
  await webhook(placed.hangup_url.replace(/^https:\/\/[^/]+/, ""), { CallUUID: "mem-abroad", HangupCauseName: "Destination Country Barred" });
  assert.equal((await portal.got("ended", abroad.callId)).detail, "Destination Country Barred");
  await portal.close();
});

test("inbound: with the switch off the AI answers at once, even with the member online", async () => {
  const portal = await Portal.open(asha.token);
  const call = await PhoneCall.dial("ring-0", "919822200001");
  await until("the AI", () => spoken().length > 0);
  assert.ok(!portal.events.some((e) => e.type === "ringing"));
  call.ws.close();
  await call.ended();
  await portal.close();
});

test("inbound: rings the responsible members, the first to accept gets the call", async () => {
  await good("PATCH", "/api/settings/calls", { ringMemberFirst: true, memberRingSeconds: 5, businessHours: OPEN });
  await good("POST", "/api/patients", { phone: "9822200001", name: "Lata's father", relation: "parent", assignedTo: { type: "member", id: bala.id } });
  const [a, b] = [await Portal.open(asha.token), await Portal.open(bala.token)];
  const call = await PhoneCall.dial("ring-1", "919822200001");
  const ringing = await a.got("ringing");
  await b.got("ringing", ringing.callId);
  assert.equal(ringing.client.phone, "9822200001");
  await until("ring tone", () => call.count("playAudio") > 0);
  b.send({ type: "accept", callId: ringing.callId });
  await b.got("connected", ringing.callId);
  await a.got("taken", ringing.callId);
  await talk(call, b);
  a.send({ type: "accept", callId: ringing.callId });
  assert.equal((await a.got("ended", ringing.callId)).reason, "taken");
  a.send({ type: "hangup", callId: ringing.callId }); // not theirs
  await quiet();
  assert.ok(!plivo.hangups.includes("ring-1"));
  call.ws.close();
  const row = await call.ended();
  assert.deepEqual([row.status, row.handledBy, row.userId], ["normal_hangup", "member", bala.id]);
  assert.equal(sarvam.stt.length, 0);
  await b.got("ended", ringing.callId);
  await Promise.all([a.close(), b.close()]);
});

test("inbound: declined or not answered, the AI takes over on the same line", async () => {
  const portal = await Portal.open(asha.token);
  const declined = await PhoneCall.dial("ring-2", "919822200001");
  const first = await portal.got("ringing");
  portal.send({ type: "decline", callId: first.callId });
  await until("the AI after a decline", () => spoken().length > 0);
  assert.ok(declined.count("clearAudio") > 0, "the ring tone stops");
  declined.ws.close();
  assert.equal((await declined.ended()).handledBy, "ai");

  sarvam.reset();
  portal.events = [];
  const ignored = await PhoneCall.dial("ring-3", "919822200001");
  const second = await portal.got("ringing");
  await sleep(1000);
  assert.equal(sarvam.chats.length, 0, "still ringing");
  await until("the AI after the time is up", () => spoken().length > 0, 8000);
  assert.equal((await portal.got("ended", second.callId)).reason, "missed");
  ignored.ws.close();
  assert.equal((await ignored.ended()).handledBy, "ai");
  await portal.close();
});

test("inbound: hanging up while it rings is a missed call", async () => {
  const portal = await Portal.open(asha.token);
  const call = await PhoneCall.dial("ring-4", "919822200001");
  const { callId } = await portal.got("ringing");
  call.ws.close();
  assert.equal((await call.ended()).status, "missed");
  await portal.got("ended", callId);
  assert.equal(sarvam.stt.length, 0);
  await portal.close();
});

test("inbound: nobody online, the AI answers at once; closed hours do not keep the team from being rung", async () => {
  const offline = await PhoneCall.dial("ring-5", "919822200001");
  await until("the AI", () => spoken().length > 0);
  offline.ws.close();
  await offline.ended();
  sarvam.reset();
  await good("PATCH", "/api/settings/calls", { businessHours: OPEN.map((d) => ({ ...d, open: false })) });
  const portal = await Portal.open(asha.token);
  const closed = await PhoneCall.dial("ring-6", "919822200001");
  const { callId } = await portal.got("ringing");
  assert.equal(sarvam.chats.length, 0);
  portal.send({ type: "decline", callId });
  await until("the AI after a decline", () => spoken().length > 0);
  closed.ws.close();
  await closed.ended();
  await portal.close();
});

test("inbound: everyone online is rung for a new caller, and the AI answers when all decline", async () => {
  await good("PATCH", "/api/settings/calls", { businessHours: OPEN, ringMemberFirst: true });
  const [a, b] = [await Portal.open(asha.token), await Portal.open(bala.token)];
  const call = await PhoneCall.dial("ring-7", "919822200077");
  const ringing = await a.got("ringing");
  await b.got("ringing", ringing.callId);
  assert.equal(ringing.aiAnswers, true);
  a.send({ type: "decline", callId: ringing.callId });
  await a.got("ended", ringing.callId);
  assert.equal(sarvam.chats.length, 0, "still ringing for the other one");
  b.send({ type: "decline", callId: ringing.callId });
  await until("the AI", () => spoken().length > 0);
  call.ws.close();
  assert.equal((await call.ended()).handledBy, "ai");
  await Promise.all([a.close(), b.close()]);
});

test("inbound: with the AI off only the team is rung, also while the clinic is closed", async () => {
  await good("PATCH", "/api/settings/calls", {
    aiEnabled: false,
    ringMemberFirst: false,
    businessHours: OPEN.map((d) => ({ ...d, open: false })),
  });
  assert.equal((await good("GET", "/api/auth/me", undefined, asha.token)).aiEnabled, false);
  const refused = await webhook("/api/calls/plivo/inbound", { CallUUID: "off-1", From: "919822200077", To: "918031234567" });
  assert.match(await refused.text(), /<Hangup\/>/);
  assert.equal((await prisma.call.findUniqueOrThrow({ where: { plivoUuid: "off-1" } })).status, "missed");

  const portal = await Portal.open(asha.token);
  const call = await PhoneCall.dial("off-2", "919822200077");
  const { callId, aiAnswers } = await portal.got("ringing");
  assert.equal(aiAnswers, false);
  portal.send({ type: "decline", callId });
  assert.equal((await call.ended()).status, "missed");
  assert.ok(plivo.hangups.includes("off-2"));
  assert.equal(sarvam.stt.length, 0);
  assert.equal((await api("POST", `/api/patients/${mine.id}/call`)).status, 409);
  await good("PATCH", "/api/settings/calls", { aiEnabled: true });
  await portal.close();
});
