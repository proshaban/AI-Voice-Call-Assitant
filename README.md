# Hospital Call Assistant

AI voice receptionist for **Sanjeevani Multispeciality Hospital**. It answers
patient calls on any number of **Plivo** numbers, talks to callers with
**Sarvam AI**, and books or reschedules visits on a `patients` table in
**PostgreSQL**. Inbound calls only.

## How it works

1. Plivo posts an incoming call to `/api/calls/plivo/inbound`. The dialled
   number picks the prompt and settings; the caller is looked up by phone.
2. The answer XML opens a WebSocket (`/api/calls/stream`) with a one-time token.
3. Each call runs one Sarvam session: speech-to-text (Saaras) → chat model
   (Sarvam 105B) → text-to-speech (Bulbul). Phone audio stays mulaw 8 kHz all
   the way, so nothing is converted.
4. When the caller talks over the agent, playback stops at once.
5. The agent has two tools: `book_appointment` and `hangup_call`.

## Setup

Needs Node.js 20.19 or newer and PostgreSQL.

```bash
npm install
cp .env.example .env      # fill in the values
npx prisma generate
npm run prisma:deploy     # creates the tables
npm run dev
```

## Admin API

Log in, then send the token as `Authorization: Bearer <token>`. It lasts 12
hours; changing the admin password signs everyone out.

```bash
BASE=http://localhost:3000
TOKEN=$(curl -s $BASE/api/admin/login -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"..."}' | jq -r .data.token)

# API keys: encrypted in the database, only the last 4 characters are ever shown
curl -X PUT $BASE/api/admin/keys -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"sarvamApiKey":"...","plivoAuthId":"...","plivoAuthToken":"..."}'

# A phone number, with an optional prompt and settings of its own
curl $BASE/api/admin/numbers -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"number":"+918031234567","label":"Reception","settings":{"tts":{"speaker":"ritu_hi_customer"}}}'

# Shared Sarvam settings: send only what changes
curl -X PATCH $BASE/api/admin/sarvam-config -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"tts":{"pace":1.2}}'
```

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/admin/login` | Get a token |
| GET, PATCH | `/api/admin/sarvam-config` | Read or change the shared settings |
| GET | `/api/admin/sarvam-config/options` | Models, voices, languages and limits, for a form |
| GET, PUT | `/api/admin/keys` | See which keys are set, or save new ones |
| POST | `/api/admin/keys/test` | Check the saved keys with Sarvam and Plivo |
| GET, POST | `/api/admin/numbers` | List or add numbers |
| PATCH, DELETE | `/api/admin/numbers/:id` | Change or remove a number |
| POST | `/api/admin/test-call` | One-time token for a browser test call |

Changes apply from the next call, without a restart. A number's own settings
win over the shared ones; send `"settings": null` to go back to the shared ones.

Other endpoints: `/api/patients` (CRUD, admin login needed), `/health`.

## Testing without a phone

Save the Sarvam key, open **http://localhost:3000/test.html**, log in, create a
patient and start a test call. It uses the same prompt, settings and tools as a
phone call, so bookings really are saved.

## Going live on Plivo

1. Make the server public (`ngrok http 3000`) and set `PUBLIC_BASE_URL`.
2. In the Plivo console, create one application with answer URL
   `{PUBLIC_BASE_URL}/api/calls/plivo/inbound` and hangup URL
   `{PUBLIC_BASE_URL}/api/calls/plivo/hangup`, both POST.
3. Attach your numbers to that application and add each one in the admin API.
   Calls to a number that is not added, or not active, are hung up.

Webhooks without a valid Plivo signature are refused, so `PUBLIC_BASE_URL` must
match the URL in Plivo exactly.

## Tests

`TEST_DATABASE_URL` must be an empty throwaway database with the migrations
applied: the tests delete its data. Sarvam and Plivo are replaced by local fakes.

```bash
TEST_DATABASE_URL=postgresql://... npm test
```

## Good to know

- **Reasoning is off by default.** With reasoning on and a small `maxTokens`, the
  model returns empty replies, so the admin API asks for at least 1024 tokens then.
- **`stt.silenceDurationMs`** is how long a pause ends the caller's turn. Lower
  answers faster but cuts slow speakers off.
- **Calls in progress live in memory**, so run a single Node process.
- **The doctor roster is placeholder data** in `src/lib/prompt.ts`.
- A number's own `prompt` replaces the hospital prompt, but the two tools stay
  the hospital's.
