import { prisma } from "../prisma.js";
import { applyPatch, DEFAULT_SETTINGS, SarvamSettings } from "./settings.js";

/** Reads the settings from the database. Called at the start of every call. */

export const sarvamHttpBase = () =>
  (process.env.SARVAM_API_BASE || "https://api.sarvam.ai").replace(/\/$/, "");
export const sarvamWsBase = () => sarvamHttpBase().replace(/^http/, "ws");

export async function getSharedSettings(): Promise<SarvamSettings> {
  const row = await prisma.sarvamConfig.findUnique({ where: { id: 1 } });
  if (!row) return DEFAULT_SETTINGS;
  try {
    // On top of the defaults, so rows saved before a new setting existed still load.
    return applyPatch(DEFAULT_SETTINGS, row.settings);
  } catch (err) {
    console.error("[config] Saved Sarvam settings are invalid, using defaults:", (err as Error).message);
    return DEFAULT_SETTINGS;
  }
}

export async function saveSharedSettings(settings: SarvamSettings): Promise<void> {
  await prisma.sarvamConfig.upsert({
    where: { id: 1 },
    create: { id: 1, settings },
    update: { settings },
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
