import type { SarvamConfig } from "@prisma/client";
import { prisma } from "../prisma.js";
import { applyPatch, DEFAULT_SETTINGS, SarvamSettings } from "./settings.js";

/** Reads the settings from the database. Called at the start of every call. */

export const sarvamHttpBase = () =>
  (process.env.SARVAM_API_BASE || "https://api.sarvam.ai").replace(/\/$/, "");
export const sarvamWsBase = () => sarvamHttpBase().replace(/^http/, "ws");

/** The table has one column per setting: stt.model is sttModel. */
const column = (section: string, key: string) => section + key[0].toUpperCase() + key.slice(1);
const sections = Object.entries(DEFAULT_SETTINGS) as [string, object][];

const fromRow = (row: SarvamConfig) =>
  Object.fromEntries(
    sections.map(([section, fields]) => [
      section,
      Object.fromEntries(Object.keys(fields).map((key) => [key, row[column(section, key) as keyof SarvamConfig]])),
    ]),
  );

const toRow = (settings: SarvamSettings) =>
  Object.fromEntries(
    (Object.entries(settings) as [string, object][]).flatMap(([section, fields]) =>
      Object.entries(fields).map(([key, value]) => [column(section, key), value]),
    ),
  );

export async function getSharedSettings(): Promise<SarvamSettings> {
  const row = await prisma.sarvamConfig.findUnique({ where: { id: 1 } });
  if (!row) return DEFAULT_SETTINGS;
  try {
    return applyPatch(DEFAULT_SETTINGS, fromRow(row));
  } catch (err) {
    console.error("[config] Saved Sarvam settings are invalid, using defaults:", (err as Error).message);
    return DEFAULT_SETTINGS;
  }
}

export async function saveSharedSettings(settings: SarvamSettings): Promise<void> {
  await prisma.sarvamConfig.upsert({
    where: { id: 1 },
    create: { id: 1, ...toRow(settings) },
    update: toRow(settings),
  });
}

/** Shared settings with a number's own changes on top. */
export async function getSettingsForNumber(override: unknown): Promise<SarvamSettings> {
  const shared = await getSharedSettings();
  if (override === null || override === undefined) return shared;
  try {
    return applyPatch(shared, override);
  } catch (err) {
    console.error("[config] Number's own settings are invalid, using shared ones:", (err as Error).message);
    return shared;
  }
}
