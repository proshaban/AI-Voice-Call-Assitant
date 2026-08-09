-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Treatment" AS ENUM ('cardiology', 'general_physician', 'orthopedics', 'gynecology', 'child_birth');

-- CreateEnum
CREATE TYPE "BookingType" AS ENUM ('regular', 'emergency');

-- CreateTable
CREATE TABLE "patients" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "treatment" "Treatment",
    "type" "BookingType" NOT NULL DEFAULT 'regular',
    "next_date" TIMESTAMP(3),
    "doctor" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "patients_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "patients_phone_idx" ON "patients"("phone");

-- CreateIndex
CREATE INDEX "patients_next_date_idx" ON "patients"("next_date");

