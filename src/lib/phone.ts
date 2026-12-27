/**
 * Normalizes any phone input into E.164 format.
 *
 * - Starts with "+"                               -> digits kept
 * - Longer than a national number, as Plivo sends
 *   them (e.g. "919876543210")                    -> "+" added
 * - National number ("9876543210", "09876543210") -> DEFAULT_COUNTRY_CODE added
 */
export function normalizePhone(raw: string): string {
  if (!raw) throw new Error("Phone number is required");

  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+")) return `+${digits}`;

  const national = digits.replace(/^0+/, "");
  if (national.length > 10) return `+${national}`;
  return `${process.env.DEFAULT_COUNTRY_CODE || "+91"}${national}`;
}
