-- CreateEnum
CREATE TYPE "Relation" AS ENUM ('self', 'spouse', 'child', 'parent', 'other');

-- CreateEnum
CREATE TYPE "PatientStatus" AS ENUM ('new', 'walked_in', 'followup', 'operating', 'diagnosed', 'referred', 'completed');

-- CreateEnum
CREATE TYPE "SummarySource" AS ENUM ('ai', 'manual');

-- CreateEnum
CREATE TYPE "CallType" AS ENUM ('inbound_new', 'inbound_followup', 'outbound_new', 'outbound_followup');

-- CreateEnum
CREATE TYPE "CallStatus" AS ENUM ('ringing', 'in_progress', 'hangup', 'normal_hangup', 'missed', 'no_answer');

-- CreateEnum
CREATE TYPE "CallHandler" AS ENUM ('ai', 'member');

-- CreateEnum
CREATE TYPE "CallQuality" AS ENUM ('good', 'average', 'poor');

-- CreateEnum
CREATE TYPE "SummaryState" AS ENUM ('pending', 'processing', 'done', 'failed', 'skipped');

-- CreateTable
CREATE TABLE "roles" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "is_system" BOOLEAN NOT NULL DEFAULT false,
    "permissions" TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "must_change_password" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "token_version" INTEGER NOT NULL DEFAULT 0,
    "role_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clients" (
    "id" TEXT NOT NULL,
    "name" TEXT,
    "phone" TEXT NOT NULL,
    "do_not_call" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "summaries" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "patient_id" TEXT,
    "call_id" TEXT,
    "date_time" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" "PatientStatus",
    "title" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "source" "SummarySource" NOT NULL,
    "created_by_id" TEXT,

    CONSTRAINT "summaries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctors" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "designation" TEXT NOT NULL,
    "speciality" TEXT NOT NULL,
    "slot_minutes" INTEGER NOT NULL DEFAULT 30,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "doctors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_timings" (
    "id" TEXT NOT NULL,
    "doctor_id" TEXT NOT NULL,
    "weekday" INTEGER NOT NULL,
    "start" TEXT NOT NULL,
    "end" TEXT NOT NULL,

    CONSTRAINT "doctor_timings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "calls" (
    "id" TEXT NOT NULL,
    "type" "CallType" NOT NULL,
    "status" "CallStatus" NOT NULL DEFAULT 'ringing',
    "handled_by" "CallHandler" NOT NULL DEFAULT 'ai',
    "user_id" TEXT,
    "client_id" TEXT,
    "patient_id" TEXT,
    "phone_number_id" TEXT,
    "from" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "quality" "CallQuality",
    "quality_reason" TEXT,
    "caller_name" TEXT,
    "purpose" TEXT,
    "transcript" JSONB,
    "recording_url" TEXT,
    "plivo_uuid" TEXT,
    "hangup_cause" TEXT,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answered_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "duration_seconds" INTEGER,
    "summary_state" "SummaryState",
    "summary_attempts" INTEGER NOT NULL DEFAULT 0,
    "summary_at" TIMESTAMP(3),

    CONSTRAINT "calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "app_settings_pkey" PRIMARY KEY ("key")
);

-- ── Existing patients: one client per phone number ──────────────────────────

-- AlterTable
ALTER TABLE "patients" ADD COLUMN "age" INTEGER,
ADD COLUMN "assigned_doctor_id" TEXT,
ADD COLUMN "assigned_user_id" TEXT,
ADD COLUMN "call_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "client_id" TEXT,
ADD COLUMN "emergency_case" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "next_call_at" TIMESTAMP(3),
ADD COLUMN "problem" TEXT,
ADD COLUMN "relation" "Relation" NOT NULL DEFAULT 'self',
ADD COLUMN "status" "PatientStatus" NOT NULL DEFAULT 'new',
ADD COLUMN "weight" DOUBLE PRECISION;

-- A client needs a 10-digit Indian number. Rows without one (hidden numbers)
-- have nobody to belong to. See the README for a query that lists them first.
DELETE FROM "patients" WHERE "phone" !~ '^\+91[1-9][0-9]{9}$';

INSERT INTO "clients" ("id", "name", "phone", "created_at", "updated_at")
SELECT gen_random_uuid()::text,
       (array_agg("name" ORDER BY "updated_at" DESC) FILTER (WHERE "name" <> 'Unknown Caller'))[1],
       right("phone", 10), min("created_at"), max("updated_at")
FROM "patients" GROUP BY right("phone", 10);

UPDATE "patients" p SET
  "client_id" = c."id",
  "emergency_case" = (p."type" = 'emergency'),
  "problem" = nullif(concat_ws(', ',
    'Treatment: ' || replace(p."treatment"::text, '_', ' '), 'Doctor: ' || p."doctor"), ''),
  "relation" = CASE WHEN (SELECT count(*) FROM "patients" o WHERE o."phone" = p."phone") > 1
    THEN 'other'::"Relation" ELSE 'self'::"Relation" END
FROM "clients" c WHERE c."phone" = right(p."phone", 10);

DROP INDEX "patients_phone_idx";
ALTER TABLE "patients" ALTER COLUMN "client_id" SET NOT NULL,
DROP COLUMN "doctor",
DROP COLUMN "phone",
DROP COLUMN "treatment",
DROP COLUMN "type";
DROP TYPE "BookingType";
DROP TYPE "Treatment";

-- CreateIndex
CREATE UNIQUE INDEX "roles_name_key" ON "roles"("name");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "users_role_id_idx" ON "users"("role_id");

-- CreateIndex
CREATE UNIQUE INDEX "clients_phone_key" ON "clients"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "summaries_call_id_key" ON "summaries"("call_id");

-- CreateIndex
CREATE INDEX "summaries_patient_id_date_time_idx" ON "summaries"("patient_id", "date_time");

-- CreateIndex
CREATE INDEX "summaries_client_id_date_time_idx" ON "summaries"("client_id", "date_time");

-- CreateIndex
CREATE INDEX "doctor_timings_doctor_id_idx" ON "doctor_timings"("doctor_id");

-- CreateIndex
CREATE UNIQUE INDEX "calls_plivo_uuid_key" ON "calls"("plivo_uuid");

-- CreateIndex
CREATE INDEX "calls_client_id_started_at_idx" ON "calls"("client_id", "started_at");

-- CreateIndex
CREATE INDEX "calls_patient_id_idx" ON "calls"("patient_id");

-- CreateIndex
CREATE INDEX "calls_user_id_idx" ON "calls"("user_id");

-- CreateIndex
CREATE INDEX "calls_started_at_idx" ON "calls"("started_at");

-- CreateIndex
CREATE INDEX "calls_status_idx" ON "calls"("status");

-- CreateIndex
CREATE INDEX "calls_summary_state_summary_at_idx" ON "calls"("summary_state", "summary_at");

-- CreateIndex
CREATE INDEX "patients_client_id_idx" ON "patients"("client_id");

-- CreateIndex
CREATE INDEX "patients_assigned_user_id_idx" ON "patients"("assigned_user_id");

-- CreateIndex
CREATE INDEX "patients_assigned_doctor_id_next_date_idx" ON "patients"("assigned_doctor_id", "next_date");

-- CreateIndex
CREATE INDEX "patients_next_call_at_idx" ON "patients"("next_call_at");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patients" ADD CONSTRAINT "patients_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patients" ADD CONSTRAINT "patients_assigned_doctor_id_fkey" FOREIGN KEY ("assigned_doctor_id") REFERENCES "doctors"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patients" ADD CONSTRAINT "patients_assigned_user_id_fkey" FOREIGN KEY ("assigned_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "summaries" ADD CONSTRAINT "summaries_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "summaries" ADD CONSTRAINT "summaries_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "summaries" ADD CONSTRAINT "summaries_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "summaries" ADD CONSTRAINT "summaries_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_timings" ADD CONSTRAINT "doctor_timings_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "doctors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calls" ADD CONSTRAINT "calls_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calls" ADD CONSTRAINT "calls_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calls" ADD CONSTRAINT "calls_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calls" ADD CONSTRAINT "calls_phone_number_id_fkey" FOREIGN KEY ("phone_number_id") REFERENCES "phone_numbers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

