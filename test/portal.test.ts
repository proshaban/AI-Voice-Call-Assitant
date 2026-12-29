import assert from "node:assert/strict";
import { test } from "node:test";
import WebSocket from "ws";
import { addDoctor, api, base, good, isoSlot, login, member, nextSlot, NUMBER, OWNER, plivo, prisma, sarvam, useServer, webhook } from "./harness.js";

useServer({ setup: false });
const ALL_VIEW = ["patients.view", "patients.view_all", "clients.view", "calls.view"];

test("login: required everywhere, and forged or old tokens are refused", async () => {
  for (const path of ["patients", "clients", "doctors", "team", "roles", "calls", "dashboard", "settings/keys", "settings/ai"]) {
    assert.equal((await api("GET", `/api/${path}`, undefined, "")).status, 401, path);
  }
  const user = await prisma.user.findFirstOrThrow();
  assert.equal((await api("GET", "/api/patients", undefined, `${user.id}.0.9999999999999.forged`)).status, 401);
  assert.equal((await api("POST", "/api/auth/login", { email: OWNER.email, password: "x" }, "")).status, 401);
  assert.equal((await api("POST", "/api/auth/login", { email: { a: 1 } }, "")).status, 401);
  const me = await good("GET", "/api/auth/me");
  assert.equal(me.role.name, "Admin");
  assert.ok(me.permissions.includes("settings.manage"));
  assert.ok(!JSON.stringify([me, await good("GET", "/api/team")]).toLowerCase().includes("hash"));
});

test("login: ten wrong passwords lock that email, not the others", async () => {
  const tries = await Promise.all(
    Array.from({ length: 14 }, () => api("POST", "/api/auth/login", { email: "guess@clinic.test", password: "x" }, "")),
  );
  assert.equal(tries.filter((t) => t.status === 401).length, 10);
  assert.equal(tries.filter((t) => t.status === 429).length, 4);
  await login(OWNER.email, OWNER.password);
});

test("cors: only the portal's address", async () => {
  const from = async (origin: string) =>
    (await fetch(`${base}/health`, { headers: { Origin: origin } })).headers.get("access-control-allow-origin");
  assert.equal(await from("https://portal.example.test"), "https://portal.example.test");
  assert.equal(await from("https://evil.example"), null);
});

test("team: a first password must be changed, and that ends older logins", async () => {
  const role = await good("POST", "/api/roles", { name: "Desk", permissions: ALL_VIEW });
  await good("POST", "/api/team", { name: "Asha", email: "Asha@Clinic.test", roleId: role.id, password: "first password 1" });
  const first = await login("asha@clinic.test", "first password 1");
  assert.equal((await api("GET", "/api/patients", undefined, first)).status, 403);
  const change = (currentPassword: string, newPassword: string) =>
    api("POST", "/api/auth/change-password", { currentPassword, newPassword }, first);
  assert.equal((await change("wrong", "second password 2")).status, 400);
  assert.equal((await change("first password 1", "short")).status, 400);
  const changed = await change("first password 1", "second password 2");
  assert.equal(changed.status, 200);
  assert.equal((await api("GET", "/api/auth/me", undefined, first)).status, 401);
  assert.equal((await api("GET", "/api/patients", undefined, changed.body.data.token)).status, 200);
});

test("roles: missing permissions are refused, and nobody can hand out more than they have", async () => {
  const lead = await member("Lead", ["team.view", "team.manage", "roles.view", "roles.manage", "patients.view"]);
  for (const [method, path] of [["GET", "/api/clients"], ["GET", "/api/calls"], ["GET", "/api/settings/keys"], ["PATCH", "/api/settings/calls"], ["GET", "/api/dashboard"]]) {
    assert.equal((await api(method, path, method === "GET" ? undefined : {}, lead.token)).status, 403, path);
  }
  const roles = await good("GET", "/api/roles");
  const owner = roles.find((r: any) => r.isSystem);
  const desk = roles.find((r: any) => r.name === "Desk");
  const as = (method: string, path: string, body: unknown) => api(method, path, body, lead.token);
  assert.equal((await as("POST", "/api/roles", { name: "Big", permissions: ["settings.manage"] })).status, 403);
  assert.equal((await as("PATCH", `/api/roles/${desk.id}`, { permissions: [] })).status, 403);
  assert.equal((await as("PATCH", `/api/team/${lead.id}`, { roleId: owner.id })).status, 403);
  assert.equal((await as("PATCH", `/api/team/${lead.id}`, { roleId: desk.id })).status, 403);
  const boss = (await good("GET", "/api/team")).find((u: any) => u.role.isSystem);
  assert.equal((await as("PATCH", `/api/team/${boss.id}`, { password: "taken over 123" })).status, 403);
  assert.equal((await as("POST", "/api/roles", { name: "Small", permissions: ["patients.view"] })).status, 201);
  assert.equal((await api("PATCH", `/api/roles/${owner.id}`, { permissions: [] })).status, 409);
  assert.equal((await api("DELETE", `/api/roles/${desk.id}`)).status, 409);
  assert.equal((await api("PATCH", `/api/team/${boss.id}`, { active: false })).status, 409, "the last Admin");
});

test("clients: one per phone number, with several patients", async () => {
  const client = await good("POST", "/api/clients", { name: "Ramesh", phone: "+91 98765-43210" });
  assert.equal(client.phone, "9876543210");
  assert.equal((await api("POST", "/api/clients", { phone: "09876543210" })).status, 409);
  for (const phone of ["12345", "+1 415 555 0100", "98765432101234", ""]) {
    assert.equal((await api("POST", "/api/clients", { phone })).status, 400, phone);
  }
  const self = await good("POST", "/api/patients", { clientId: client.id, name: "Ramesh", age: 40, weight: 71.5 });
  assert.equal(self.relation, "self");
  assert.equal(self.phone, "9876543210");
  assert.deepEqual(self.assignedTo, { type: "ai" });
  const child = await good("POST", "/api/patients", { phone: "919876543210", name: "Gita", relation: "child" });
  assert.equal(child.client.id, client.id);
  assert.equal((await api("POST", "/api/patients", { clientId: client.id, name: "Again", relation: "self" })).status, 409);
  assert.equal((await api("POST", "/api/patients", { name: "Nobody" })).status, 400);
  assert.equal((await api("POST", "/api/patients", { phone: "9876543210", name: "X", age: 200 })).status, 400);

  const profile = await good("GET", `/api/clients/${client.id}`);
  assert.deepEqual(profile.patients.map((p: any) => p.name), ["Ramesh", "Gita"]);
  const found = await api("GET", "/api/clients?q=98765 43&pageSize=1");
  assert.deepEqual([found.body.data[0].id, found.body.pagination.total], [client.id, 1]);
  assert.equal((await api("GET", "/api/patients?q=gita")).body.data.length, 1);
  assert.equal((await api("GET", "/api/patients?pageSize=1000")).status, 400);

  // Many at once for one new number still make one client
  await Promise.all(["A", "B", "C", "D"].map((name) => good("POST", "/api/patients", { phone: "9811111111", name })));
  assert.equal(await prisma.client.count({ where: { phone: "9811111111" } }), 1);
  assert.equal(await prisma.patient.count({ where: { client: { phone: "9811111111" }, relation: "self" } }), 1);
});

test("summaries: written by the team, newest first, and can move the status", async () => {
  const { id } = await good("POST", "/api/patients", { phone: "9822222222", name: "Mohan" });
  const add = (body: object) => good("POST", `/api/patients/${id}/summaries`, body);
  await add({ title: "First visit", details: "Checked in.", dateTime: "2026-01-05T10:00:00+05:30", status: "walked_in" });
  const second = await add({ title: "Trial with new medicine", details: "Started today.", status: "followup" });
  assert.equal(second.createdBy.name, "Admin");
  const patient = await good("GET", `/api/patients/${id}`);
  assert.equal(patient.status, "followup");
  assert.deepEqual(patient.summary.map((s: any) => [s.title, s.status, s.source]), [
    ["Trial with new medicine", "followup", "manual"],
    ["First visit", "walked_in", "manual"],
  ]);
  await good("PATCH", `/api/patients/${id}/summaries/${second.id}`, { title: "New medicine", status: "completed" });
  assert.equal((await good("GET", `/api/patients/${id}`)).status, "followup", "correcting a note keeps the status");
  const other = await good("POST", "/api/patients", { phone: "9822222223", name: "Other" });
  assert.equal((await api("PATCH", `/api/patients/${other.id}/summaries/${second.id}`, { title: "x" })).status, 404);
});

test("doctors: timings, free slots, and no double booking", async () => {
  const doctor = await addDoctor("Dr. Priya Nair", "General");
  const bad = [[{ weekday: 1, start: "12:00", end: "10:00" }], [{ weekday: 7, start: "10:00", end: "11:00" }],
    [{ weekday: 1, start: "10:00", end: "12:00" }, { weekday: 1, start: "11:00", end: "13:00" }]];
  for (const timings of bad) assert.equal((await api("PATCH", `/api/doctors/${doctor.id}`, { timings })).status, 400);
  await good("PATCH", `/api/doctors/${doctor.id}`, {
    timings: [{ weekday: 3, start: "10:00", end: "11:45" }, { weekday: 3, start: "17:00", end: "18:00" }],
  });
  const date = nextSlot().slice(0, 10);
  const slots = async () => (await good("GET", `/api/doctors/${doctor.id}/slots?date=${date}`)).slots;
  assert.deepEqual(await slots(), ["10:00", "10:30", "11:00", "17:00", "17:30"]);

  const visit = { assignedDoctorId: doctor.id, nextDate: isoSlot("10:30") };
  const tries = await Promise.all(
    [1, 2, 3, 4].map((n) => api("POST", "/api/patients", { phone: `983333333${n}`, name: `P${n}`, ...visit })),
  );
  assert.deepEqual(tries.map((t) => t.status).sort(), [201, 409, 409, 409]);
  assert.deepEqual(await slots(), ["10:00", "11:00", "17:00", "17:30"]);
  const winner = tries.find((t) => t.status === 201)!.body.data;
  await good("PATCH", `/api/patients/${winner.id}`, { problem: "Fever", ...visit }); // its own slot is no conflict
  await good("PATCH", `/api/patients/${winner.id}`, { status: "completed" });
  assert.ok((await slots()).includes("10:30"));
  assert.equal((await api("DELETE", `/api/doctors/${doctor.id}`)).status, 409);
  assert.equal((await api("GET", `/api/doctors/${doctor.id}/slots?date=soon`)).status, 400);
});

test("scope: without patients.view_all a member sees only their own patients", async () => {
  const seema = await member("Seema", ["patients.view", "patients.create", "patients.update", "patients.delete", "clients.view", "clients.update", "calls.view", "calls.recording", "calls.make", "dashboard.view"]);
  const mine = await good("POST", "/api/patients", { phone: "9844444441", name: "Mine", assignedTo: { type: "member", id: seema.id } });
  const sibling = await good("POST", "/api/patients", { phone: "9844444441", name: "Sibling" });
  const other = await good("POST", "/api/patients", { phone: "9844444442", name: "Other", emergencyCase: true });
  const call = (extra: object) =>
    prisma.call.create({ data: { type: "inbound_followup", status: "missed", from: "x", to: "y", endedAt: new Date(), recordingUrl: "https://x.plivo.com/a.mp3", ...extra } });
  const ownCall = await call({ clientId: mine.client.id, patientId: mine.id });
  const siblingCall = await call({ clientId: mine.client.id, patientId: sibling.id });
  const familyCall = await call({ clientId: mine.client.id });
  const otherCall = await call({ clientId: other.client.id, patientId: other.id });
  const as = (method: string, path: string, body?: unknown) => api(method, path, body, seema.token);

  assert.deepEqual((await as("GET", "/api/patients")).body.data.map((p: any) => p.name), ["Mine"]);
  assert.deepEqual((await as("GET", "/api/calls")).body.data.map((c: any) => c.id), [ownCall.id]);
  for (const c of [siblingCall, familyCall, otherCall]) {
    assert.equal((await as("GET", `/api/calls/${c.id}`)).status, 404);
    assert.equal((await as("GET", `/api/calls/${c.id}/recording`)).status, 404);
  }
  const profile = (await as("GET", `/api/clients/${mine.client.id}`)).body.data;
  assert.deepEqual([profile.patients.length, profile.calls.length], [1, 1]);
  assert.equal((await as("GET", `/api/clients/${other.client.id}`)).status, 404);
  assert.equal((await as("PATCH", `/api/clients/${other.client.id}`, { name: "x" })).status, 404);
  for (const [method, path, body] of [["GET", "", undefined], ["PATCH", "", { name: "x" }], ["DELETE", "", undefined], ["GET", "/summaries", undefined], ["POST", "/summaries", { title: "x", details: "x" }], ["POST", "/call", {}]] as const) {
    assert.equal((await as(method, `/api/patients/${other.id}${path}`, body)).status, 404, `${method} ${path}`);
  }
  const board = (await as("GET", "/api/dashboard")).body.data;
  assert.deepEqual([board.clients, board.patientsByStatus, board.emergencies.length, board.missedToday.length], [1, { new: 1 }, 0, 1]);
  assert.ok((await good("GET", "/api/dashboard")).emergencies.some((p: any) => p.id === other.id));

  // They keep what they add, and can't pass patients around
  const added = (await as("POST", "/api/patients", { phone: "9844444443", name: "Added" })).body.data;
  assert.equal(added.assignedTo.id, seema.id);
  assert.equal((await as("PATCH", `/api/patients/${mine.id}`, { assignedTo: { type: "ai" } })).status, 403);
  assert.equal((await as("POST", `/api/patients/${mine.id}/assign`, { type: "ai" })).status, 403);
  // Plivo's public address of a recording is never shown
  assert.ok(!JSON.stringify([(await as("GET", "/api/calls")).body, profile, await good("GET", `/api/calls/${ownCall.id}`)]).includes("a.mp3"));

  // Deactivating needs their patients moved first, and signs them out
  assert.equal((await api("PATCH", `/api/team/${seema.id}`, { active: false })).status, 409);
  const { id: ownerId } = await good("GET", "/api/auth/me");
  assert.deepEqual(await good("POST", `/api/team/${seema.id}/reassign`, { toUserId: ownerId }), { moved: 2 });
  await good("PATCH", `/api/team/${seema.id}`, { active: false });
  assert.equal((await as("GET", "/api/patients")).status, 401);
  assert.equal((await api("POST", `/api/patients/${other.id}/assign`, { type: "member", id: seema.id })).status, 400);
});

test("next call: follows from the assignee, the status and the visit", async () => {
  const minutes = (iso: string | null) => iso && Math.round((Date.parse(iso) - Date.now()) / 60e3);
  const nextDate = new Date(Date.now() + 5 * 86400e3).toISOString();
  const p = await good("POST", "/api/patients", { phone: "9855555551", name: "Due" });
  assert.equal(minutes(p.nextCallAt), 5); // first call
  const patch = (body: object) => good("PATCH", `/api/patients/${p.id}`, body);
  assert.equal(minutes((await patch({ nextDate })).nextCallAt), 4 * 1440); // a day before the visit
  await good("PATCH", "/api/settings/calls", { followupLeadMinutes: 120 });
  assert.equal(minutes((await good("GET", `/api/patients/${p.id}`)).nextCallAt), 5 * 1440 - 120);
  await good("PATCH", "/api/settings/calls", { followupLeadMinutes: 1440 });
  assert.equal((await patch({ status: "completed" })).nextCallAt, null);
  assert.equal(minutes((await patch({ status: "followup" })).nextCallAt), 4 * 1440);
  const { id } = await good("GET", "/api/auth/me");
  assert.equal((await patch({ assignedTo: { type: "member", id } })).nextCallAt, null);
  assert.equal(minutes((await good("POST", `/api/patients/${p.id}/assign`, { type: "ai" })).nextCallAt), 4 * 1440);
  assert.equal((await patch({ nextDate: null })).nextCallAt, null);
});

test("settings: the agent and the calls are validated and merged", async () => {
  const ai = await good("PATCH", "/api/settings/ai", { agentName: "Asha", agentGender: "female", scenarios: { inbound_new: { opening: "नमस्ते, {clinic}!" } } });
  assert.equal(ai.agentName, "Asha");
  assert.equal(ai.scenarios.inbound_new.opening, "नमस्ते, {clinic}!");
  assert.ok(ai.scenarios.inbound_new.instructions && ai.scenarios.outbound_new.opening);
  for (const bad of [{ agentName: "" }, { other: 1 }, { scenarios: { cold_call: {} } }, []]) {
    assert.equal((await api("PATCH", "/api/settings/ai", bad)).status, 400, JSON.stringify(bad));
  }
  const calls = await good("GET", "/api/settings/calls");
  assert.equal(calls.autoDialerEnabled, false, "nobody is called until an admin turns it on");
  for (const bad of [{ retryCount: 99 }, { outboundWindow: { start: "18:00", end: "10:00" } }, { businessHours: [] }, { outboundDays: [7] }]) {
    assert.equal((await api("PATCH", "/api/settings/calls", bad)).status, 400, JSON.stringify(bad));
  }
});

test("settings: calls are refused until keys are set", async () => {
  assert.equal((await webhook("/api/calls/plivo/inbound", { To: NUMBER, CallUUID: "x" })).status, 503);
});

test("settings: keys are encrypted and never returned", async () => {
  const keys = { sarvamApiKey: sarvam.key, plivoAuthId: plivo.authId, plivoAuthToken: plivo.authToken };
  const saved = await good("PUT", "/api/settings/keys", keys);
  assert.equal(saved.sarvamApiKey.last4, "1234");
  const shown = JSON.stringify([saved, await good("GET", "/api/settings/keys")]);
  const stored = JSON.stringify(await prisma.secret.findMany());
  for (const secret of Object.values(keys)) {
    assert.ok(!shown.includes(secret));
    assert.ok(!stored.includes(secret));
  }
  assert.deepEqual(await good("POST", "/api/settings/keys/test"), { sarvam: { ok: true }, plivo: { ok: true } });
  assert.equal((await api("PUT", "/api/settings/keys", {})).status, 400);
});

test("settings: the voice is validated and merged", async () => {
  const patch = (body: unknown) => api("PATCH", "/api/settings/voice", body);
  const saved = await patch({ tts: { pace: 1.2 }, stt: { keyterms: ["Sanjeevani"] } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.data.tts.pace, 1.2);
  assert.equal(saved.body.data.tts.speaker, "tarun_hi_sales");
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

test("settings: numbers", async () => {
  const add = (body: unknown) => api("POST", "/api/settings/numbers", body);
  assert.equal((await add({ number: NUMBER, label: "Reception" })).body.data.number, `+${NUMBER}`);
  const second = await add({ number: "+91 80 3123 4568", label: "Clinic", prompt: "You are Ritu.", settings: { tts: { speaker: "ritu_hi_sales" } } });
  assert.equal(second.status, 201);
  assert.equal((await add({ number: `+${NUMBER}`, label: "Again" })).status, 409);
  assert.equal((await add({ number: "+918031234569", label: "X", settings: { tts: { pace: 7 } } })).status, 400);
  assert.equal((await api("PATCH", "/api/settings/numbers/none", { active: false })).status, 404);
  // Shared change that would break the second number's own voice
  const clash = await api("PATCH", "/api/settings/voice", { tts: { model: "bulbul:v3", speaker: "shubh" } });
  assert.equal(clash.status, 400);
  assert.match(clash.body.error, /918031234568/);
});

test("plivo: forged webhooks, unknown numbers and streams without a token are refused", async () => {
  const params = { CallUUID: "f", From: "919876543210", To: NUMBER };
  for (const path of ["inbound", "answer?call=x", "ring?call=x", "hangup", "recording?call=x"]) {
    assert.equal((await webhook(`/api/calls/plivo/${path}`, params, false)).status, 403, path);
  }
  assert.match(await (await webhook("/api/calls/plivo/inbound", { ...params, To: "918000000000" })).text(), /<Hangup\/>/);
  assert.match(await (await webhook("/api/calls/plivo/answer?call=none", params)).text(), /<Hangup\/>/);
  for (const path of ["stream", "monitor", "agent"]) {
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/calls/${path}?token=guess`);
    await assert.rejects(new Promise((r, x) => ws.once("open", r).once("error", x)), /401/);
  }
});
