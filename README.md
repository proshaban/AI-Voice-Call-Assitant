# ClinicMate backend

Backend of a clinic's portal with an AI receptionist on the phone. It answers
calls, calls patients itself, lets the team call from the browser, and writes a
summary after every conversation. One clinic, many team members.

**Express** and **PostgreSQL** (Prisma). Speech and AI only from **Sarvam**,
phone calls only through **Plivo**.

## Setup

Needs Node.js 20.19 or newer and PostgreSQL.

```bash
npm install
cp .env.example .env      # fill in the values
npx prisma generate
npm run prisma:deploy     # creates the tables
npm run seed              # optional: placeholder doctors, two roles
npm run dev
```

The first start creates the Admin from `ADMIN_EMAIL` and `ADMIN_PASSWORD`. Then
save the Sarvam and Plivo keys, add a phone number and set the call settings.
**Automatic AI calls are off** until someone turns on `autoDialerEnabled`.

### Upgrading a database from before the portal

Old patients become clients with one patient each, and their treatment and
doctor are kept as text in `problem`. **Rows without an Indian 10-digit number
are deleted.** Take a backup and list them before `npm run prisma:deploy`:

```sql
SELECT * FROM patients WHERE phone !~ '^\+91[1-9][0-9]{9}$';
```

In `.env`, `ADMIN_EMAIL` replaces `ADMIN_USERNAME`. `/api/admin/*` is now
`/api/settings/*`.

## How calls work

**Someone calls the clinic**
1. Plivo posts to `/api/calls/plivo/inbound`. The dialled number picks the voice
   settings and prompt, the caller's number finds or creates the client.
2. If `ringMemberFirst` is on, at any hour, the portals of team members who are
   online and not on a call ring first: those responsible for the client's
   patients, or else everyone who may take calls.
3. Otherwise, or when all decline or nobody takes it in time, the AI answers on
   the same line.

With `aiEnabled` off, the AI neither answers nor makes calls. Calls then always
ring the team, at any hour, and end as missed when nobody takes them. AI calls
already running go on, and test calls and summaries still work.

**The AI calls** patients assigned to it, at `nextCallAt`: shortly after they are
added in the portal, and `followupLeadMinutes` before their next visit. Only
within the calling hours, never clients marked `doNotCall`, and again after
`retryGapMinutes` when nobody answers. "Call now" skips the wait, not the hours.

**A team member calls** from the browser or the app; the server passes the audio on.
While a call rings or in the middle of it, they can pass it to the AI (`transfer`).

**After the call** the transcript becomes a summary with a rating. Without a
transcript (calls by the team, or a server restart) Plivo's recording is
transcribed first.

### What the AI may say

It tells a caller only a patient's status, next visit and doctor, and only for
patients of the number they call from. Problems and summaries are never given to
the model, so nobody can talk it into reading them out. Callers with a hidden or
foreign number get no patient data at all.

### Call status

| Status | Meaning |
|---|---|
| `ringing`, `in_progress` | Running now |
| `normal_hangup` | The conversation was finished |
| `hangup` | It broke off |
| `missed` | Inbound, nobody talked to them |
| `no_answer` | Outbound: not picked up, busy, or voicemail |

## API

Send `Authorization: Bearer <token>` from the login. Replies are
`{ "success": true, "data": … }` or `{ "success": false, "error": "…" }`. Lists
take `?page=` and `?pageSize=` and add the paging to the reply.

Times are ISO with a timezone (`2027-01-06T11:30:00+05:30`), phone numbers have
10 digits, weekdays count from 0 = Sunday.

| Path | What it does |
|---|---|
| `POST /api/auth/login`, `GET /me`, `POST /renew`, `POST /change-password` | Email and password. New members must change theirs first. A login lasts 12 hours; with `"device": "phone"` 90 days, and `renew` starts them again |
| `GET /api/dashboard` | Today's calls, missed calls, visits, emergencies, patients by status |
| `/api/clients`, `/:id` | List (`q`), add, profile with patients and calls, change, delete |
| `/api/patients`, `/:id` | List (`q`, `status`, `assignedTo`, `doctorId`, …), add, change, delete |
| `POST /api/patients/:id/assign` | `{ "type": "ai" }` or `{ "type": "member", "id": "…" }` |
| `POST /api/patients/:id/call` | The AI calls now |
| `/api/patients/:id/summaries` | List, write, change, delete |
| `/api/doctors`, `/:id`, `GET /:id/slots` | Doctors, weekly timings, free slots |
| `GET /api/calls`, `/:id`, `/:id/recording` | List with filters, one call, its audio |
| `/api/team`, `POST /:id/reassign`, `GET /assignable` | Members. They are deactivated, not deleted |
| `/api/roles`, `GET /permissions` | Roles |
| `/api/settings/ai` | Clinic, agent name, personality, opening and instructions per call type |
| `/api/settings/calls` | Hours, retries, AI calls on or off, ringing members, recording |
| `/api/settings/voice` | Sarvam's models, voice, speed |
| `/api/settings/numbers` | Phone numbers, each with its own prompt and voice settings if wanted |
| `/api/settings/keys`, `POST /keys/test` | API keys, stored encrypted |
| `POST /api/settings/test-call` | One-time token for a browser test call |

`GET /ai/defaults`, `/calls/options` and `/voice/options` under `/api/settings`
give a form its defaults, limits and choices. For settings, send only what
changes. Changes apply from the next call.

Without `patients.view_all`, a member sees only the patients assigned to them
and what belongs to those.

### Calls in the browser

`POST /api/calls/agent-ticket` gives a token that works once, for 2 minutes. Open
`/api/calls/agent?token=…` as a WebSocket and keep it open.

| Portal sends | |
|---|---|
| `{ "type": "dial", "patientId" }` | Call a patient |
| `{ "type": "dial", "clientId" }` | Call a client back, also one without patients |
| `{ "type": "dial", "phone" }` | Call any number, with `+` and the country code outside India. A new one is added to the clients |
| `{ "type": "accept" \| "decline" \| "transfer" \| "hangup", "callId" }` | |
| `{ "type": "ping" }` | Answered with `pong` |
| binary | Microphone, PCM16 mono 8 kHz |

| Portal receives | |
|---|---|
| `ready`, `ringing`, `dialling`, `connected` | `dialling` comes again with `phoneRings: true` when the other phone rings, if the network says so |
| `taken` | A colleague was faster |
| `ended` with `reason` (and `detail` when the phone never rang), `error` with `message` | |
| binary | The caller, PCM16 mono 8 kHz |

After a lost connection, open a new socket within 15 seconds and the call goes on.

### Calls on phones

The app saves its Firebase address with `PUT /api/calls/device` (`{ "pushToken" }`)
and removes it with `DELETE`. Its owner then counts as online while the app is
closed: a call sends a push message, the app opens the same WebSocket, and the
call that is ringing is sent to it. The message itself says nothing about the caller.

This needs `FIREBASE_SERVICE_ACCOUNT`. A changed password or a deactivated member
ends it at once.

## Trying it without a phone

Save the Sarvam key, open **http://localhost:3000/test.html**, log in, pick a
patient and one of the four kinds of call. Bookings really are saved; the call
leaves no record and no summary.

## Going live on Plivo

1. Make the server public over https and set `PUBLIC_BASE_URL` to exactly that
   address: webhooks whose Plivo signature doesn't match it are refused.
2. In the Plivo console, create one application with answer URL
   `{PUBLIC_BASE_URL}/api/calls/plivo/inbound` and hangup URL
   `{PUBLIC_BASE_URL}/api/calls/plivo/hangup`, both POST.
3. Attach your numbers to it and add each one under `/api/settings/numbers`.
   Calls to other numbers are hung up.
4. **Turn on "HTTP auth" for recordings** in the console. Without it, anyone who
   has a recording's address can listen. The portal never shows that address.

Outbound calls need no setup in the console.

## Good to know

- **Run a single Node process.** Running calls and online members live in memory.
- **A restart ends running calls.** They are closed and summarised from the
  recording.
- **Reasoning is off by default.** With it on and a small `maxTokens` the model
  returns empty replies, so at least 1024 tokens are required then.
- **Doctors from the seed are placeholders.**
- **Keep `SETTINGS_ENCRYPTION_KEY`.** Without it the API keys have to be entered
  again, and everyone has to log in again.
- A number's own `prompt` replaces the personality; the tools and the privacy
  rules stay.

## Tests

`TEST_DATABASE_URL` must be an empty database with the migrations applied, with a
user who may create databases: every test file works in a copy of its own.
Sarvam and Plivo are replaced by local fakes.

```bash
TEST_DATABASE_URL=postgresql://... npm test
```
