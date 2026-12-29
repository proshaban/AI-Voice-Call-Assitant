-- Every table of the app starts with cm_, and its keys and indexes follow.

ALTER TABLE "app_settings" RENAME TO "cm_app_settings";
ALTER TABLE "cm_app_settings" RENAME CONSTRAINT "app_settings_pkey" TO "cm_app_settings_pkey";

ALTER TABLE "calls" RENAME TO "cm_calls";
ALTER TABLE "cm_calls" RENAME CONSTRAINT "calls_client_id_fkey" TO "cm_calls_client_id_fkey";
ALTER TABLE "cm_calls" RENAME CONSTRAINT "calls_patient_id_fkey" TO "cm_calls_patient_id_fkey";
ALTER TABLE "cm_calls" RENAME CONSTRAINT "calls_phone_number_id_fkey" TO "cm_calls_phone_number_id_fkey";
ALTER TABLE "cm_calls" RENAME CONSTRAINT "calls_pkey" TO "cm_calls_pkey";
ALTER TABLE "cm_calls" RENAME CONSTRAINT "calls_user_id_fkey" TO "cm_calls_user_id_fkey";
ALTER INDEX "calls_client_id_started_at_idx" RENAME TO "cm_calls_client_id_started_at_idx";
ALTER INDEX "calls_patient_id_idx" RENAME TO "cm_calls_patient_id_idx";
ALTER INDEX "calls_plivo_uuid_key" RENAME TO "cm_calls_plivo_uuid_key";
ALTER INDEX "calls_started_at_idx" RENAME TO "cm_calls_started_at_idx";
ALTER INDEX "calls_status_idx" RENAME TO "cm_calls_status_idx";
ALTER INDEX "calls_summary_state_summary_at_idx" RENAME TO "cm_calls_summary_state_summary_at_idx";
ALTER INDEX "calls_user_id_idx" RENAME TO "cm_calls_user_id_idx";

ALTER TABLE "clients" RENAME TO "cm_clients";
ALTER TABLE "cm_clients" RENAME CONSTRAINT "clients_pkey" TO "cm_clients_pkey";
ALTER INDEX "clients_phone_key" RENAME TO "cm_clients_phone_key";

ALTER TABLE "doctor_timings" RENAME TO "cm_doctor_timings";
ALTER TABLE "cm_doctor_timings" RENAME CONSTRAINT "doctor_timings_doctor_id_fkey" TO "cm_doctor_timings_doctor_id_fkey";
ALTER TABLE "cm_doctor_timings" RENAME CONSTRAINT "doctor_timings_pkey" TO "cm_doctor_timings_pkey";
ALTER INDEX "doctor_timings_doctor_id_idx" RENAME TO "cm_doctor_timings_doctor_id_idx";

ALTER TABLE "doctors" RENAME TO "cm_doctors";
ALTER TABLE "cm_doctors" RENAME CONSTRAINT "doctors_pkey" TO "cm_doctors_pkey";

ALTER TABLE "patients" RENAME TO "cm_patients";
ALTER TABLE "cm_patients" RENAME CONSTRAINT "patients_assigned_doctor_id_fkey" TO "cm_patients_assigned_doctor_id_fkey";
ALTER TABLE "cm_patients" RENAME CONSTRAINT "patients_assigned_user_id_fkey" TO "cm_patients_assigned_user_id_fkey";
ALTER TABLE "cm_patients" RENAME CONSTRAINT "patients_client_id_fkey" TO "cm_patients_client_id_fkey";
ALTER TABLE "cm_patients" RENAME CONSTRAINT "patients_pkey" TO "cm_patients_pkey";
ALTER INDEX "patients_assigned_doctor_id_next_date_idx" RENAME TO "cm_patients_assigned_doctor_id_next_date_idx";
ALTER INDEX "patients_assigned_user_id_idx" RENAME TO "cm_patients_assigned_user_id_idx";
ALTER INDEX "patients_client_id_idx" RENAME TO "cm_patients_client_id_idx";
ALTER INDEX "patients_next_call_at_idx" RENAME TO "cm_patients_next_call_at_idx";
ALTER INDEX "patients_next_date_idx" RENAME TO "cm_patients_next_date_idx";

ALTER TABLE "phone_numbers" RENAME TO "cm_phone_numbers";
ALTER TABLE "cm_phone_numbers" RENAME CONSTRAINT "phone_numbers_pkey" TO "cm_phone_numbers_pkey";
ALTER INDEX "phone_numbers_number_key" RENAME TO "cm_phone_numbers_number_key";

ALTER TABLE "roles" RENAME TO "cm_roles";
ALTER TABLE "cm_roles" RENAME CONSTRAINT "roles_pkey" TO "cm_roles_pkey";
ALTER INDEX "roles_name_key" RENAME TO "cm_roles_name_key";

ALTER TABLE "sarvam_config" RENAME TO "cm_sarvam_config";
ALTER TABLE "cm_sarvam_config" RENAME CONSTRAINT "sarvam_config_pkey" TO "cm_sarvam_config_pkey";

ALTER TABLE "secrets" RENAME TO "cm_secrets";
ALTER TABLE "cm_secrets" RENAME CONSTRAINT "secrets_pkey" TO "cm_secrets_pkey";

ALTER TABLE "summaries" RENAME TO "cm_summaries";
ALTER TABLE "cm_summaries" RENAME CONSTRAINT "summaries_call_id_fkey" TO "cm_summaries_call_id_fkey";
ALTER TABLE "cm_summaries" RENAME CONSTRAINT "summaries_client_id_fkey" TO "cm_summaries_client_id_fkey";
ALTER TABLE "cm_summaries" RENAME CONSTRAINT "summaries_created_by_id_fkey" TO "cm_summaries_created_by_id_fkey";
ALTER TABLE "cm_summaries" RENAME CONSTRAINT "summaries_patient_id_fkey" TO "cm_summaries_patient_id_fkey";
ALTER TABLE "cm_summaries" RENAME CONSTRAINT "summaries_pkey" TO "cm_summaries_pkey";
ALTER INDEX "summaries_call_id_key" RENAME TO "cm_summaries_call_id_key";
ALTER INDEX "summaries_client_id_date_time_idx" RENAME TO "cm_summaries_client_id_date_time_idx";
ALTER INDEX "summaries_patient_id_date_time_idx" RENAME TO "cm_summaries_patient_id_date_time_idx";

ALTER TABLE "users" RENAME TO "cm_users";
ALTER TABLE "cm_users" RENAME CONSTRAINT "users_pkey" TO "cm_users_pkey";
ALTER TABLE "cm_users" RENAME CONSTRAINT "users_role_id_fkey" TO "cm_users_role_id_fkey";
ALTER INDEX "users_email_key" RENAME TO "cm_users_email_key";
ALTER INDEX "users_role_id_idx" RENAME TO "cm_users_role_id_idx";
