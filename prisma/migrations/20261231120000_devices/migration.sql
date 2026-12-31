-- Phones on which team members take calls, woken by a push message.
CREATE TABLE "cm_devices" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "push_token" TEXT NOT NULL,
    "token_version" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cm_devices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cm_devices_push_token_key" ON "cm_devices"("push_token");
CREATE INDEX "cm_devices_user_id_idx" ON "cm_devices"("user_id");

ALTER TABLE "cm_devices" ADD CONSTRAINT "cm_devices_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "cm_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Supabase also offers tables over its own API. This one is only for the backend.
ALTER TABLE "cm_devices" ENABLE ROW LEVEL SECURITY;
