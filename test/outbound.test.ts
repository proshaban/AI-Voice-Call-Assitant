import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { CallGuard, GUARD_DEFAULTS, isMachineGreeting } from "../src/lib/callGuard.js";
import {
  api, base, booking, bye, good, isoSlot, member, nextSlot, PhoneCall, plivo, prisma, quiet, sarvam, sleep, spoken, startServer,
  stopServer, until, useServer, webhook,
} from "./harness.js";

useServer({ setup: true });
beforeEach(() => {
  sarvam.reset();
  plivo.placed = [];
});

const ALWAYS = { outboundWindow: { start: "00:00", end: "23:59" }, outboundDays: [0, 1, 2, 3, 4, 5, 6] };
const settings = (patch: object) => good("PATCH", "/api/settings/calls", patch);
const patientRow = (id: string) => prisma.patient.findUniqueOrThrow({ where: { id } });
const callsOf = (patientId: string) => prisma.call.findMany({ where: { patientId }, orderBy: { startedAt: "asc" } });
const placedTo = (phone: string) => plivo.placed.filter((p) => p.to === `91${phone}`);
const add = (phone: string, name: string, extra: object = {}) => good("POST", "/api/patients", { phone, name, ...extra });
/** Longer than a few rounds of the dialer (one takes 100 ms in the tests). */
const rounds = () => sleep(500);

async function notAnswered(placed: any, uuid: string) {
  await webhook(placed.ring_url.replace(/^https:\/\/[^/]+/, ""), { CallUUID: uuid });
  await webhook(placed.hangup_url.replace(/^https:\/\/[^/]+/, ""), { CallUUID: uuid, HangupCauseName: "No Answer" });
}

let anil: any;
let firstCall: any;

test("dialer: off by default, keeps to the hours, and calls only whom it may, once", async () => {
  assert.equal((await good("GET", "/api/settings/calls")).autoDialerEnabled, false);
  await settings({ ...ALWAYS, firstCallDelayMinutes: 0, retryCount: 1, retryGapMinutes: 1 });
  const rita = await member("Rita", ["patients.view"]);
  anil = await add("9811100001", "Anil");
  const blocked = await add("9811100002", "Bina");
  await good("PATCH", `/api/clients/${blocked.client.id}`, { doNotCall: true });
  await add("9811100003", "Chetan", { assignedTo: { type: "member", id: rita.id } });
  await add("9811100004", "Divya", { status: "completed" });
  const old = await add("9811100005", "Esha");
  await prisma.patient.update({ where: { id: old.id }, data: { nextCallAt: new Date(Date.now() - 8 * 86400e3) } });
  await rounds();
  assert.equal(plivo.placed.length, 0, "the dialer is off");

  await settings({ autoDialerEnabled: true, outboundDays: [] });
  await rounds();
  assert.equal(plivo.placed.length, 0, "outside the hours");

  await settings(ALWAYS);
  await until("a call", () => plivo.placed.length);
  await rounds();
  assert.deepEqual(plivo.placed.map((p) => p.to), ["919811100001"]);
  assert.equal(plivo.placed[0].from, "918031234567");
  assert.equal((await patientRow(old.id)).nextCallAt, null);
  firstCall = plivo.placed[0];
});

test("dialer: an unanswered call is tried again, up to the limit", async () => {
  await notAnswered(firstCall, "out-1");
  let row = await until("planned retry", async () => {
    const p = await patientRow(anil.id);
    return p.nextCallAt && p;
  });
  assert.equal(row.callAttempts, 1);
  const wait = row.nextCallAt!.getTime() - Date.now();
  assert.ok(wait > 50_000 && wait <= 60_000, String(wait));

  plivo.placed = [];
  await prisma.patient.update({ where: { id: anil.id }, data: { nextCallAt: new Date() } });
  await until("second try", () => plivo.placed.length);
  await notAnswered(plivo.placed[0], "out-2");
  await until("second try closed", async () => (await callsOf(anil.id)).filter((c) => c.endedAt).length === 2);
  await rounds();
  row = await patientRow(anil.id);
  assert.deepEqual([row.nextCallAt, row.callAttempts], [null, 0]);
  assert.deepEqual(
    (await callsOf(anil.id)).map((c) => [c.type, c.status, c.retryCount, c.plivoUuid, c.summaryState]),
    [["outbound_new", "no_answer", 0, "out-1", "skipped"], ["outbound_new", "no_answer", 1, "out-2", "skipped"]],
  );
  assert.equal(plivo.placed.length, 1);
});

test("dialer: never more calls at once than allowed, nor two to one client", async () => {
  await settings({ maxConcurrentCalls: 2, autoDialerEnabled: false });
  await add("9811100011", "Farah");
  await add("9811100011", "Farah's son", { relation: "child" });
  await add("9811100012", "Gopal");
  await add("9811100013", "Hema");
  await settings({ autoDialerEnabled: true });
  await until("two calls", () => plivo.placed.length === 2);
  await rounds();
  assert.deepEqual(plivo.placed.map((p) => p.to).sort(), ["919811100011", "919811100012"]);
  await notAnswered(placedTo("9811100012")[0], "out-c1");
  await until("the next one", () => placedTo("9811100013").length);
  await rounds();
  assert.equal(plivo.placed.length, 3);
  await settings({ autoDialerEnabled: false }); // the pause switch
  await notAnswered(placedTo("9811100011")[0], "out-c2");
  await notAnswered(placedTo("9811100013")[0], "out-c3");
  await rounds();
  assert.equal(plivo.placed.length, 3);
});

test("dialer: a call that Plivo refuses is closed and counted", async () => {
  const p = await add("9811100021", "Indu");
  plivo.refuseCalls = true;
  const res = await api("POST", `/api/patients/${p.id}/call`);
  plivo.refuseCalls = false;
  assert.equal(res.status, 502);
  const [call] = await callsOf(p.id);
  assert.equal(call.status, "no_answer");
  assert.match(call.hangupCause!, /insufficient balance/);
  assert.equal((await patientRow(p.id)).callAttempts, 1);
});

test("Call now: refused when it must be, then a full conversation with a summary and a reminder", async () => {
  const p = await add("9811100031", "Jaya", { problem: "SECRET-PROBLEM" });
  const callNow = () => api("POST", `/api/patients/${p.id}/call`);
  await settings({ outboundDays: [] });
  assert.equal((await callNow()).status, 409);
  await settings(ALWAYS);
  await good("PATCH", `/api/clients/${p.client.id}`, { doNotCall: true });
  assert.equal((await callNow()).status, 409);
  await good("PATCH", `/api/clients/${p.client.id}`, { doNotCall: false });
  const both = await Promise.all([callNow(), callNow()]);
  assert.deepEqual(both.map((r) => r.status < 300).sort(), [false, true]);
  assert.equal(plivo.placed.length, 1);

  sarvam.replies = [
    { text: "नमस्ते, क्या मेरी बात Jaya से हो रही है?" },
    { text: "एक सेकंड।", tools: [booking({ patient: "P1", name: undefined, nextDate: nextSlot("16:30") })] },
    { text: "हो गया, नमस्ते!", tools: [bye] },
  ];
  const call = await PhoneCall.pickUp("out-j", plivo.placed[0].answer_url);
  await until("greeting", () => spoken().length > 0);
  const prompt = sarvam.chats[0].messages[0].content;
  assert.match(prompt, /P1/);
  assert.match(prompt, /क्या मेरी बात Jaya से/);
  assert.doesNotMatch(prompt, /SECRET-PROBLEM/);
  assert.equal((await callsOf(p.id))[0].status, "in_progress");
  await quiet();
  sarvam.hear("जी, मुझे डॉक्टर से मिलना है");
  const row = await call.ended();
  assert.deepEqual([row.type, row.status, row.handledBy], ["outbound_new", "normal_hangup", "ai"]);
  const after = await until("reminder", async () => {
    const x = await patientRow(p.id);
    return x.nextCallAt && x;
  });
  assert.equal(after.nextDate!.toISOString(), new Date(isoSlot("16:30")).toISOString());
  assert.equal(after.nextDate!.getTime() - after.nextCallAt!.getTime(), 86400e3);
  await until("summary", async () => (await good("GET", `/api/patients/${p.id}/summaries`)).length === 1);

  // Having talked before, the next call is a follow-up
  plivo.placed = [];
  await good("POST", `/api/patients/${p.id}/call`);
  assert.equal((await callsOf(p.id)).at(-1)!.type, "outbound_followup");
  await notAnswered(plivo.placed[0], "out-j2");
});

test("outbound: a voicemail is cut off and counts as not answered", async () => {
  const p = await add("9811100041", "Kiran");
  await good("POST", `/api/patients/${p.id}/call`);
  const call = await PhoneCall.pickUp("out-vm", plivo.placed[0].answer_url);
  await until("greeting", () => spoken().length > 0);
  await quiet();
  sarvam.hear("The number you have dialled is currently switched off");
  const row = await call.ended();
  assert.deepEqual([row.status, row.summaryState], ["no_answer", "skipped"]);
  assert.match(row.hangupCause!, /voicemail/);
  assert.ok(plivo.hangups.includes("out-vm"));
  await until("retry", async () => (await patientRow(p.id)).callAttempts === 1);
});

test("dialer: when the client calls us, the retries stop", async () => {
  const [p] = await prisma.patient.findMany({ where: { name: "Kiran" } });
  sarvam.replies = [{ text: "नमस्ते।" }, { text: "जी।" }, { text: "ठीक है।" }];
  const call = await PhoneCall.dial("in-k", "919811100041");
  await until("greeting", () => spoken().length > 0);
  await quiet();
  sarvam.hear("आपका फ़ोन आया था");
  await until("reply", () => sarvam.chats.length === 2);
  await quiet();
  sarvam.replies = [{ tools: [{ name: "save_caller_info", args: { name: "Kiran", purpose: "Called back" } }] }];
  call.ws.close();
  await call.ended();
  await until("no more retries", async () => {
    const x = await patientRow(p.id);
    return x.callAttempts === 0 && x.nextCallAt === null;
  });
});

test("summary: a bad answer from the model is tried again", async () => {
  const busy = { summaryState: { in: ["pending", "processing"] as ("pending" | "processing")[] } };
  await until("earlier summaries", async () => !(await prisma.call.count({ where: busy })));
  sarvam.noteReplies = ["I can't do that", '{"title": "", "details": 5}'];
  sarvam.replies = [{ text: "नमस्ते।" }, { text: "जी, बताइए।" }];
  const before = sarvam.notes.length;
  const call = await PhoneCall.dial("in-r", "919811100051");
  await until("greeting", () => spoken().length > 0);
  await quiet();
  sarvam.hear("डॉक्टर कब मिलेंगे?");
  await until("reply", () => sarvam.chats.length === 2);
  call.ws.close();
  const row = await call.ended();
  await until("summary", async () => (await good("GET", `/api/calls/${row.id}`)).summaryState === "done", 10_000);
  assert.equal(sarvam.notes.length - before, 3);
  assert.equal(await prisma.summary.count({ where: { callId: row.id } }), 1);
});

test("restart: a call cut off by a crash is closed and summarised from its recording", async () => {
  const call = await PhoneCall.dial("in-crash", "919811100061");
  await until("greeting", () => spoken().length > 0);
  const live = await until("answered", () => prisma.call.findFirst({ where: { plivoUuid: "in-crash", answeredAt: { not: null } } }));
  const { callback } = await until("recording started", () => plivo.recorded.find((r) => r.uuid === "in-crash"));
  await stopServer();
  await startServer();
  const row = await call.ended();
  assert.deepEqual([row.status, row.transcript], ["hangup", null]);
  assert.ok(plivo.hangups.includes("in-crash"));

  const path = callback.replace(/^https:\/\/[^/]+/, "");
  const recording = { response: JSON.stringify({ record_url: `${plivo.url}/recordings/call.mp3` }) };
  assert.equal((await webhook(path, recording, false)).status, 403);
  await webhook(path, recording);
  const done = await until("summary", async () => {
    const c = await good("GET", `/api/calls/${live.id}`);
    return c.summaryState === "done" && c;
  }, 10_000);
  assert.equal(done.summary.title, "Visit booked");
  assert.equal(done.transcript.length, 2);
  assert.match(sarvam.notes.at(-1).messages[1].content, /दवाई से आराम है/);
  assert.equal(sarvam.uploads[0].bytes, 9);
  assert.equal(sarvam.uploads[0].headers["x-ms-blob-type"], "BlockBlob");

  // The portal plays it through us; Plivo's address never leaves the server
  assert.equal(done.hasRecording, true);
  assert.ok(!JSON.stringify(done).includes("call.mp3"));
  const url = `${base}/api/calls/${live.id}/recording`;
  assert.equal((await fetch(url)).status, 401);
  const viewer = await member("Viewer", ["calls.view", "clients.view", "patients.view", "patients.view_all"]);
  const listener = await member("Listener", ["calls.view", "calls.recording", "clients.view", "patients.view", "patients.view_all"]);
  const get = (token: string) => fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await get(viewer.token)).status, 403);
  const file = await get(listener.token);
  assert.equal(file.headers.get("content-type"), "audio/mpeg");
  assert.equal(await file.text(), "mp3-bytes");
});

test("guard: silence, nobody there and very long calls", () => {
  let now = 0;
  const run = (opts = {}) => {
    now = 1_000_000;
    const notes: string[] = [];
    const cuts: string[] = [];
    const guard = new CallGuard(
      { lastAgentAudioAt: () => 0, nudge: (n) => notes.push(n), hangup: (r) => cuts.push(r), now: () => now },
      { ...GUARD_DEFAULTS, ...opts },
    );
    return { guard, notes, cuts, pass: (ms: number) => ((now += ms), guard.check()) };
  };
  const empty = run();
  empty.pass(29_000);
  assert.equal(empty.cuts.length, 0);
  empty.pass(2_000);
  empty.pass(2_000);
  assert.deepEqual(empty.cuts, ["the caller never said anything"]);

  const quietCall = run();
  quietCall.guard.onCallerText("हाँ");
  quietCall.pass(16_000);
  quietCall.pass(1_000);
  assert.deepEqual([quietCall.notes.length, quietCall.cuts.length], [1, 0]);
  quietCall.pass(20_000);
  assert.deepEqual(quietCall.cuts, ["silence on the line"]);

  const long = run({ maxCallMs: 60_000, wrapUpGraceMs: 10_000 });
  for (let i = 0; i < 13; i++) {
    long.guard.onCallerText("और");
    long.pass(5_000);
  }
  assert.deepEqual([long.notes.length, long.cuts.length], [1, 0]);
  long.pass(10_000);
  assert.deepEqual(long.cuts, ["maximum call length reached"]);

  assert.ok(isMachineGreeting("Please leave a message after the beep"));
  assert.ok(!isMachineGreeting("हाँ जी, मैं Ramesh बोल रहा हूँ"));
});
