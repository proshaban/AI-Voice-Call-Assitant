import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import WebSocket from "ws";
import {
  addDoctor, api, base, booking, bye, good, info, isoSlot, nextSlot, NUMBER, patientsOf, PhoneCall, plivo, prisma, quiet, sarvam,
  sleep, spoken, toolResults, until, useServer,
} from "./harness.js";

useServer({ setup: true });
beforeEach(() => sarvam.reset());

const systemPrompt = async () => (await until("chat", () => sarvam.chats[0])).messages[0].content as string;
/** The agent uses these tools right after the caller's first sentence. */
async function callWithTools(uuid: string, from: string, tools: object[][]) {
  sarvam.replies = [{ text: "नमस्ते।" }, ...tools.map((t) => ({ tools: t as any })), { text: "जी।" }];
  const call = await PhoneCall.dial(uuid, from);
  await until("greeting", () => spoken().length > 0);
  await quiet();
  sarvam.hear("सुनिए");
  await until("tool results", () => sarvam.chats.length >= tools.length + 2);
  const results = toolResults();
  return { call, results };
}

test("call: a new caller books, the agent says goodbye, then the call ends", async () => {
  sarvam.replies = [
    { text: "नमस्ते, Sanjeevani Hospital में आपका स्वागत है। कैसे मदद कर सकता हूँ?" },
    { text: "जी, Dr. Rajesh Malhotra उपलब्ध हैं। 11:30 बजे ठीक रहेगा?" },
    { text: "एक सेकंड।", tools: [booking()] },
    { text: "आपकी appointment हो गई है। धन्यवाद, नमस्ते!", tools: [bye] },
  ];
  const call = await PhoneCall.dial("call-1", "919876543210");
  await until("greeting", () => spoken().length >= 2);
  call.say(Buffer.alloc(160));
  await until("audio at speech-to-text", () => sarvam.stt[0].audioBytes === 160);
  assert.equal(sarvam.stt[0].query.get("encoding"), "mulaw");
  assert.equal(sarvam.stt[0].query.get("sample_rate"), "8000");
  assert.equal(sarvam.stt[0].query.get("model"), "saaras:v4");
  assert.equal(sarvam.tts[0].config.output_audio_codec, "mulaw");
  assert.equal(sarvam.chats[0].reasoning_effort, null);
  assert.match(await systemPrompt(), /Dr\. Rajesh Malhotra \(MD\), Cardiology: Monday 10:00-20:00/);

  await quiet();
  sarvam.hear("सीने में दर्द है, डॉक्टर को दिखाना है");
  await until("second reply", () => spoken().some((t) => t.includes("Malhotra उपलब्ध"))); // "Dr." is not a sentence end
  await quiet();
  sarvam.hear("हाँ ठीक है");
  const row = await call.ended();
  assert.ok(plivo.hangups.includes("call-1"));
  assert.ok(spoken().at(-1)!.includes("नमस्ते"));
  assert.ok(call.events.findIndex((e) => e.event === "checkpoint") > call.events.findLastIndex((e) => e.event === "playAudio"));
  assert.equal(toolResults().at(-1).success, true);

  const [patient] = await patientsOf("9876543210");
  assert.deepEqual([patient.name, patient.problem, patient.status], ["रमेश", "chest pain", "new"]);
  assert.equal(patient.nextDate!.toISOString().slice(11, 16), "06:00"); // 11:30 IST
  assert.equal((await prisma.client.findUniqueOrThrow({ where: { phone: "9876543210" } })).name, "रमेश");

  assert.deepEqual(
    [row.type, row.status, row.handledBy, row.from, row.patientId, row.callerName],
    ["inbound_new", "normal_hangup", "ai", "9876543210", patient.id, "रमेश"],
  );
  assert.deepEqual((row.transcript as any[]).map((l) => l.role), ["agent", "caller", "agent", "caller", "agent"]);

  // The summary is written after the call
  const done = await until("summary", async () => {
    const c = await good("GET", `/api/calls/${row.id}`);
    return c.summaryState === "done" && c;
  });
  assert.deepEqual([done.quality, done.summary.title, done.summary.patientId, done.summary.source], ["good", "Visit booked", patient.id, "ai"]);
  const notes = sarvam.notes[0].messages;
  assert.match(notes[1].content, /Caller: सीने में दर्द है/);
  assert.equal(sarvam.notes[0].reasoning_effort, null);
});

test("call: a returning caller is known, and other patients' data stays out of the prompt", async () => {
  const [patient] = await patientsOf("9876543210");
  await prisma.patient.update({ where: { id: patient.id }, data: { problem: "SECRET-PROBLEM", status: "diagnosed" } });
  await good("POST", "/api/patients", { phone: "9870000001", name: "Stranger" });
  const call = await PhoneCall.dial("call-2", "09876543210");
  const prompt = await systemPrompt();
  assert.match(prompt, /CLIENT: रमेश, phone 9876543210/);
  assert.match(prompt, /P1: रमेश \(self\)/);
  assert.ok(!/SECRET-PROBLEM|diagnosed|Stranger/.test(prompt));
  call.ws.close();
  const row = await call.ended();
  assert.deepEqual([row.type, row.status, row.summaryState], ["inbound_followup", "hangup", "skipped"]);
});

test("privacy: the status tool gives status, visit and doctor, and only for the caller's own patients", async () => {
  const [patient] = await patientsOf("9876543210");
  await good("POST", `/api/patients/${patient.id}/summaries`, { title: "SECRET-TITLE", details: "SECRET-DETAILS" });
  const { call, results } = await callWithTools("call-p1", "919876543210", [
    [{ name: "get_patient_status", args: { patient: "p1" } }],
    [{ name: "get_patient_status", args: { patient: "P2" } }],
    [{ name: "get_patient_status", args: { patient: "Stranger" } }],
    [{ name: "get_patient_status", args: {} }],
  ]);
  assert.deepEqual(Object.keys(results[0]).sort(), ["doctor", "nextVisit", "status", "success"]);
  assert.deepEqual([results[0].status, results[0].doctor], ["diagnosed", "Dr. Rajesh Malhotra"]);
  assert.match(results[0].nextVisit, /11:30 \(IST\)$/);
  assert.ok(results.slice(1).every((r: any) => r.success === false));
  assert.ok(!JSON.stringify(sarvam.chats).includes("SECRET"));
  call.ws.close();
  await call.ended();
});

test("privacy: a hidden or foreign number gets no status and can't touch a known client's patients", async () => {
  for (const [uuid, from] of [["call-h1", "anonymous"], ["call-h2", "6598765432"], ["call-h3", "14155550100"]]) {
    sarvam.reset();
    const claim = { name: "save_caller_info", args: { name: "Mallory", purpose: "status", phone: "9876543210" } };
    const { call, results } = await callWithTools(uuid, from, [
      [booking()],
      [claim],
      [{ name: "get_patient_status", args: { patient: "P1" } }],
      [booking({ nextDate: nextSlot("15:00") })],
    ]);
    assert.deepEqual(results.map((r: any) => r.success), [false, true, false, false], uuid);
    assert.match(await systemPrompt(), /hidden or foreign/);
    call.ws.close();
    await call.ended();
  }
  const client = await prisma.client.findUniqueOrThrow({ where: { phone: "9876543210" }, include: { patients: true } });
  assert.deepEqual([client.name, client.patients.length], ["रमेश", 1]);
  assert.equal(client.patients[0].nextDate!.toISOString().slice(11, 16), "06:00");
});

test("tools: doctors with free slots, a changed visit, and a booked slot is refused", async () => {
  const date = nextSlot().slice(0, 10);
  const { call, results } = await callWithTools("call-t1", "919800000001", [
    [{ name: "get_doctors", args: { date, search: "cardio" } }],
    [booking({ name: "Sita", relation: "parent" })], // 11:30 belongs to रमेश
    [booking({ name: "Sita", relation: "parent", nextDate: nextSlot("12:00"), doctor: "rajesh malhotra" })],
    [booking({ name: "sita", nextDate: nextSlot("12:30") })], // "new" once more: still the same patient
    [booking({ patient: "P1", name: undefined, nextDate: nextSlot("13:00"), doctor: undefined })],
  ]);
  const [doctor] = results[0].doctors;
  assert.ok(!doctor.freeSlots.includes("11:30") && doctor.freeSlots.includes("12:00"));
  assert.match(results[1].error, /already booked/);
  assert.deepEqual(results.slice(2).map((r: any) => [r.success, r.patient]), [[true, "P1"], [true, "P1"], [true, "P1"]]);
  const patients = await patientsOf("9800000001");
  assert.deepEqual(patients.map((p) => [p.name, p.relation, p.nextDate!.toISOString().slice(11, 16)]), [["Sita", "parent", "07:30"]]);
  call.ws.close();
  assert.equal((await call.ended()).status, "normal_hangup");
});

test("tools: two callers can't get the same slot", async () => {
  await addDoctor("Dr. Kavita Joshi", "Gynecology");
  sarvam.replies = [{ text: "नमस्ते।" }, { text: "नमस्ते।" }];
  const calls = [await PhoneCall.dial("call-s1", "919800000011"), await PhoneCall.dial("call-s2", "919800000012")];
  await until("greetings", () => sarvam.chats.length === 2 && spoken().length === 2);
  await quiet();
  const tools = [booking({ doctor: "Dr. Kavita Joshi" })];
  sarvam.replies = [{ tools }, { tools }, { text: "जी।" }, { text: "जी।" }];
  for (const { ws } of sarvam.stt) {
    ws.send(JSON.stringify({ event: "transcript.final", utterance_idx: 1, text: "बुक करो" }));
  }
  await until("both answered", () => sarvam.chats.length === 6);
  const booked = await prisma.patient.count({ where: { assignedDoctor: { name: "Dr. Kavita Joshi" } } });
  assert.equal(booked, 1);
  for (const call of calls) call.ws.close();
  await Promise.all(calls.map((c) => c.ended()));
});

test("call: the agent asks for name and purpose before hanging up, but not forever", async () => {
  const { call, results } = await callWithTools("call-n1", "919800000002", [[bye], [bye], [info()]]);
  assert.deepEqual(results.map((r: any) => r.success), [false, false, true]);
  assert.match(results[0].error, /name and the purpose/);
  await quiet();
  sarvam.replies = [{ tools: [bye] }]; // allowed now, so the call ends without another reply
  sarvam.hear("बस, धन्यवाद");
  const row = await call.ended();
  assert.deepEqual([row.status, row.callerName, row.purpose], ["normal_hangup", "रमेश", "Wants a visit"]);

  sarvam.reset();
  sarvam.replies = [{ text: "नमस्ते।" }, { tools: [bye] }, { tools: [bye] }, { tools: [bye] }];
  const second = await PhoneCall.dial("call-n2", "919800000003");
  await until("greeting", () => spoken().length > 0);
  await quiet();
  sarvam.hear("कुछ नहीं");
  assert.equal((await second.ended()).status, "normal_hangup");
});

test("call: two calls at once keep their own prompt and voice", async () => {
  const added = await good("POST", "/api/settings/numbers", {
    number: "+918031234568", label: "Clinic", prompt: "Speak like Ritu from City Clinic.", settings: { tts: { speaker: "ritu_hi_sales" } },
  });
  const [a, b] = await Promise.all([
    PhoneCall.dial("call-3a", "919811111111"),
    PhoneCall.dial("call-3b", "919811111111", "918031234568"), // same caller, other number
  ]);
  await until("both greetings", () => sarvam.tts.length === 2 && sarvam.tts.every((t) => t.texts.length));
  assert.deepEqual(sarvam.tts.map((t) => t.config.speaker).sort(), ["ritu_hi_sales", "tarun_hi_sales"]);
  const prompts = sarvam.chats.map((c) => c.messages[0].content);
  assert.equal(prompts.filter((p) => p.includes("City Clinic") && !p.includes("Warm, calm")).length, 1);
  assert.equal(prompts.filter((p) => p.includes("Warm, calm")).length, 1);
  a.ws.close();
  b.ws.close();
  await Promise.all([a.ended(), b.ended()]);
  await good("PATCH", `/api/settings/numbers/${added.id}`, { active: false });
});

test("call: the portal's prompts reach the agent", async () => {
  await good("PATCH", "/api/settings/ai", {
    clinicName: "City Care", agentName: "Asha", agentGender: "female", scenarios: { inbound_new: { opening: "{clinic} से {agent}।", instructions: "ASK-ABOUT-INSURANCE" } },
  });
  const call = await PhoneCall.dial("call-ai", "919811111112");
  const prompt = await systemPrompt();
  assert.match(prompt, /Open with: "City Care से Asha।"/);
  assert.match(prompt, /ASK-ABOUT-INSURANCE/);
  assert.match(prompt, /feminine/);
  assert.match(prompt, /the call is recorded/);
  call.ws.close();
  await call.ended();
  await good("PATCH", "/api/settings/calls", { recordingEnabled: false });
  sarvam.reset();
  const silent = await PhoneCall.dial("call-ai2", "919811111112");
  assert.doesNotMatch(await systemPrompt(), /the call is recorded/);
  await quiet();
  silent.ws.close();
  await silent.ended();
  assert.ok(!plivo.recorded.some((r) => r.uuid === "call-ai2") && plivo.recorded.some((r) => r.uuid === "call-ai"));
  await good("PATCH", "/api/settings/calls", { recordingEnabled: true });
});

test("call: talking over the agent stops it, and it only remembers what was heard", async () => {
  sarvam.bytesPerChar = 800; // 100 ms per character: a long reply
  sarvam.replies = [{ text: "नमस्ते, यह एक बहुत लंबा जवाब है जो काफ़ी देर तक चलता रहेगा और खत्म नहीं होगा।" }, { text: "जी बताइए।" }];
  const call = await PhoneCall.dial("call-4", "919822222222");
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
  await call.ended();
});

test("call: after a noise the agent picks up again", async () => {
  sarvam.bytesPerChar = 800;
  sarvam.replies = [{ text: "नमस्ते, यह एक लंबा जवाब है जो चलता रहेगा।" }, { text: "जी, मैं कह रहा था।" }];
  const call = await PhoneCall.dial("call-5", "919833333333");
  await until("audio", () => call.count("playAudio") > 0);
  sarvam.hear(null);
  await until("resumed", () => spoken().includes("जी, मैं कह रहा था।"), 4000);
  call.ws.close();
  await call.ended();
});

test("call: a booking still finishes when the caller speaks during it", async () => {
  let holding: Promise<void> | undefined;
  sarvam.replies = [{ text: "नमस्ते।" }, { text: "एक सेकंड।", tools: [booking({ name: "सीता", nextDate: nextSlot("16:00") })] }];
  const call = await PhoneCall.dial("call-6", "919844444444");
  await until("greeting", () => spoken().length > 0);
  await quiet();
  // Hold the client's row, so the booking is still running when the caller speaks
  let release = () => {};
  const released = new Promise<void>((r) => (release = r));
  await new Promise<void>((locked) => {
    holding = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM cm_clients WHERE phone = '9844444444' FOR UPDATE`;
      locked();
      await released;
    });
  });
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
  assert.equal((await patientsOf("9844444444"))[0].name, "सीता");
  messages.slice(1).forEach((m: any, i: number) => assert.ok(!(m.role === "user" && messages[i].role === "user")));
  call.ws.close();
  await call.ended();
});

test("call: impossible slots are refused and the call can't end on a failed booking", async () => {
  const { call, results } = await callWithTools("call-7", "919855555555", [
    [booking({ nextDate: nextSlot("11:30", 0) })], // Sunday
    [booking({ nextDate: nextSlot("21:00") })],
    [booking({ nextDate: nextSlot("14:10") })], // between two slots
    [booking({ nextDate: "2020-01-01 11:30" })],
    [booking({ doctor: "Dr. Nobody" })],
    [bye],
    [{ name: "book_appointment", args: "{broken" }],
  ].slice(0, 5));
  assert.ok(results.every((r: any) => r.success === false));
  assert.match(results[0].error, /not available on Sunday/);
  assert.match(results[4].error, /Dr\. Rajesh Malhotra/);
  sarvam.replies = [{ tools: [bye] }, { tools: [{ name: "book_appointment", args: "{broken" }] }, { text: "कौन सा दिन ठीक रहेगा?" }];
  await quiet();
  sarvam.hear("रहने दो");
  await until("asked again", () => spoken().includes("कौन सा दिन ठीक रहेगा?"));
  assert.ok(toolResults().every((r: any) => r.success === false));
  assert.ok(!plivo.hangups.includes("call-7"));
  assert.equal((await patientsOf("9855555555")).length, 0);
  call.ws.close();
  await call.ended();
});

test("call: emergency bookings need no slot and keep an existing visit", async () => {
  const known = await good("POST", "/api/patients", { phone: "9866666666", name: "Anil", nextDate: isoSlot("18:00"), status: "followup", problem: "Written by the team" });
  const { call, results } = await callWithTools("call-8", "919866666666", [
    [booking({ patient: "P1", emergency: true, nextDate: undefined, doctor: undefined })],
    [booking({ name: "Child", relation: "child", emergency: true, nextDate: undefined })],
  ]);
  assert.ok(results.every((r: any) => r.success));
  const [anil, child] = await patientsOf("9866666666");
  assert.deepEqual([anil.emergencyCase, anil.status, anil.problem, anil.nextDate?.toISOString()], [true, "followup", "Written by the team", known.nextDate]);
  assert.deepEqual([child.emergencyCase, child.nextDate, child.relation], [true, null, "child"]);
  call.ws.close();
  await call.ended();
});

test("call: an agreed booking is saved after the caller hangs up, in silence", async () => {
  sarvam.replies = [{ text: "नमस्ते।" }, { text: "कल 17:00 बजे, ठीक है।" }, { tools: [booking({ name: "गीता", nextDate: nextSlot("17:00") })] }, { text: "हो गया।" }];
  const call = await PhoneCall.dial("call-9", "919877777777");
  await until("greeting", () => spoken().length > 0);
  await quiet();
  sarvam.hear("हाँ पक्का");
  await until("reply", () => spoken().length === 2);
  await quiet();
  call.ws.close();
  assert.equal((await call.ended()).status, "normal_hangup");
  assert.equal((await patientsOf("9877777777"))[0].name, "गीता");
  assert.ok(!spoken().includes("हो गया।"));
});

test("call: empty and failed replies are retried, dropped connections come back", async () => {
  sarvam.replies = [{ text: "" }, { text: "नमस्ते जी।" }, { status: 500 }, { text: "जी हाँ।" }, { text: "" }, { text: "" }];
  const call = await PhoneCall.dial("call-10", "919888888888");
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
  await call.ended();
});

test("call: a wrong Sarvam key ends the call instead of leaving silence", async () => {
  await good("PUT", "/api/settings/keys", { sarvamApiKey: "wrong-key-0000" });
  const call = await PhoneCall.dial("call-11", "919899999999");
  const row = await call.ended();
  assert.ok(plivo.hangups.includes("call-11"));
  assert.match(row.hangupCause!, /The AI failed/);
  await good("PUT", "/api/settings/keys", { sarvamApiKey: sarvam.key });
});

test("call: hanging up before the conversation is a missed call", async () => {
  const { webhook } = await import("./harness.js");
  const params = { CallUUID: "call-m", From: "919800000009", To: NUMBER };
  await webhook("/api/calls/plivo/inbound", params);
  await webhook("/api/calls/plivo/inbound", params); // repeated by Plivo: still one call
  await webhook("/api/calls/plivo/hangup", { ...params, HangupCause: "ORIGINATOR_CANCEL" });
  const rows = await prisma.call.findMany({ where: { from: "9800000009" } });
  assert.deepEqual(rows.map((r) => [r.status, r.hangupCause, r.summaryState]), [["missed", "ORIGINATOR_CANCEL", "skipped"]]);
  assert.match(await (await webhook("/api/calls/plivo/inbound", params)).text(), /<Hangup\/>/);
  assert.ok((await good("GET", "/api/dashboard")).missedToday.some((c: any) => c.from === "9800000009"));
});

test("browser test call: PCM audio both ways, a one-time token and no record", async () => {
  const patient = await good("POST", "/api/patients", { name: "Test", phone: "9812345678" });
  const before = await prisma.call.count();
  const { token } = await good("POST", "/api/settings/test-call", { patientId: patient.id, type: "outbound_followup" });
  const url = `${base.replace("http", "ws")}/api/calls/monitor?token=${token}`;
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
  assert.deepEqual([events[0].type, events[0].callType], ["ready", "outbound_followup"]);
  assert.match(await systemPrompt(), /THE CALL IS ABOUT: P1 Test/);
  assert.equal(sarvam.stt[0].query.get("encoding"), "linear16");
  assert.equal(sarvam.tts[0].config.speech_sample_rate, 24000);
  const again = new WebSocket(url);
  await assert.rejects(new Promise((r, x) => again.once("open", r).once("error", x)), /401/);
  ws.close();
  assert.equal(await prisma.call.count(), before);
  assert.equal((await api("POST", "/api/settings/test-call", { patientId: "none" })).status, 404);
});
