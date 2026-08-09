# Hospital Call Assistant

AI voice receptionist for **Sanjeevani Multispeciality Hospital**. It answers
inbound patient calls over **Vobiz** (default; Twilio kept for future use),
talks to them with **Gemini Live**, and books/reschedules checkup and
emergency visits on a single `patients` table in **PostgreSQL**. This app is
**inbound-only** — there is no outbound dialer; patients call the hospital.

## How it works

1. A patient calls the hospital's number. Vobiz/Twilio hits the inbound
   webhook (`/api/calls/vobiz/inbound` or `/api/calls/twilio/inbound`), which
   looks the caller up by phone (or creates a placeholder `Patient` row for a
   first-time caller).
2. The call audio streams over WebSocket (`/api/calls/stream`) and is
   bridged to **Gemini Live** in real time, using the "Asha" receptionist
   persona defined in `src/lib/prompt.ts`.
3. The doctor duty roster (5 specialties × 2 senior doctors on a fixed
   Mon/Wed/Fri vs. Tue/Thu/Sat checkup/emergency rotation, plus 2 junior
   doctors covering nights and Sundays) is baked into the system prompt as
   plain knowledge text — the model works out who's on duty from the current
   IST weekday, there's no scheduling code.
4. The agent uses two minimal tools:
   - `book_appointment` — saves the agreed treatment/type/slot/doctor onto
     the patient record (a new booking or a reschedule of the existing one)
   - `hangup_call` — ends the call (after booking)
5. Known callers get their existing booking (if any) in the prompt, so
   "I want to reschedule" or "any updates on my appointment" are handled
   naturally without asking them to repeat themselves.

## Patient model

| Field | Notes |
|---|---|
| `name`, `phone` | required |
| `treatment` | `cardiology` \| `general_physician` \| `orthopedics` \| `gynecology` \| `child_birth` |
| `type` | `regular` (30-min checkup slot, 10:00-20:00 IST, not Sunday) \| `emergency` (no fixed slot) |
| `next_date` | the scheduled checkup slot; null for emergency bookings or before anything is booked |
| `doctor` | name of the doctor assigned, picked by the agent from the roster in `src/lib/prompt.ts` |

## Setup

```bash
npm install
cp .env.example .env   # fill in real values
npx prisma migrate dev --name init
npm run dev
```

## Testing locally (no Vobiz, no ngrok, no phone)

The built-in test page bridges your **browser mic ↔ Gemini Live** using the
same prompt and tools as a real call — `book_appointment` really writes to
the patient in Postgres, so the whole loop is testable end-to-end. Only
`DATABASE_URL` and `GEMINI_API_KEY` need to be set.

```bash
npm run dev
```

Then open **http://localhost:3000/test.html**:

1. Create a test patient (optionally pick a treatment) or pick an existing one.
2. Click **Start test call** and allow mic access — the agent greets you.
3. Talk; end the call naturally ("bye"), and the agent saves the booking and
   hangs up. Refresh the patient list to see the booking updated. Start
   another session with the same patient to test the **reschedule** flow
   (it now has a booking on file).

## Going live

Expose your local server publicly (Vobiz must reach it):

```bash
ngrok http 3000
```

Set `PUBLIC_BASE_URL` in `.env` to that URL. On the Vobiz number used for
inbound, set the answer URL to `POST {PUBLIC_BASE_URL}/api/calls/vobiz/inbound`.

## Creating a patient manually

```bash
curl -X POST http://localhost:3000/api/patients \
  -H "Content-Type: application/json" \
  -d '{"name": "Ramesh", "phone": "+919876543210", "treatment": "cardiology"}'
```

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Liveness check |
| POST | `/api/patients` | Create a patient |
| GET | `/api/patients` | List patients (`?treatment=&type=&phone=`) |
| GET | `/api/patients/:id` | Fetch one patient |
| PATCH | `/api/patients/:id` | Update a patient |
| DELETE | `/api/patients/:id` | Delete a patient |
| POST | `/api/calls/vobiz/inbound` | Vobiz inbound answer webhook |
| POST | `/api/calls/vobiz/hangup` | Vobiz hangup callback |
| POST | `/api/calls/twilio/inbound` | Twilio inbound webhook (future use) |
| POST | `/api/calls/twilio/status` | Twilio status callback (future use) |
| WS | `/api/calls/stream` | Media stream ↔ Gemini Live bridge (both providers) |

## Project structure

```
src/
├── server.ts             ← entry point: http server + WS upgrade
├── app.ts                ← Express app (middleware + route mounting)
├── routes/
│   ├── calls.routes.ts   ← Vobiz/Twilio inbound webhooks
│   └── patients.routes.ts ← patients CRUD
└── lib/
    ├── prisma.ts         ← Prisma client (Postgres)
    ├── phone.ts          ← phone normalization
    ├── callRegistry.ts   ← bridges inbound-prep prompt → media-stream handler
    ├── prompt.ts         ← hospital receptionist prompt + doctor duty roster
    ├── patient-tools.ts  ← book_appointment + hangup_call tools
    ├── vobiz.ts           ← Vobiz answer/hangup XML + REST hangup
    ├── twilio.ts          ← Twilio (lazy, future use)
    ├── provider.ts        ← hangup routing (Vobiz/Twilio)
    ├── gemini.ts          ← Gemini Live session wrapper
    ├── audio.ts            ← mulaw↔PCM conversion
    └── callSession.ts      ← media stream ↔ Gemini bridge + finalize logic
```

## Notes before going live

- **Vobiz `keepCallAlive="true"`** means closing the WebSocket does NOT end
  the call — the agent's `hangup_call` tool triggers the REST hangup.
- **In-memory call registry** only works with a single Node process. Swap for
  Redis if you scale out.
- **Doctor roster is fictional/placeholder data** hardcoded in
  `src/lib/prompt.ts` — edit the names/hospital name there directly.
- **Gemini Live SDK surface** (`ai.live.connect`) shifts across `@google/genai`
  versions — verify against the installed version.
