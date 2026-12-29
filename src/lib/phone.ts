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

/** The 10 digits of an Indian number as typed by a person, or null when it is not one. */
export function toLocal10(raw: string): string | null {
  const trimmed = raw.trim();
  let digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+") && !digits.startsWith("91")) return null;
  digits = digits.replace(/^0+/, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  return /^[1-9]\d{9}$/.test(digits) ? digits : null;
}

/**
 * The same for a caller ID from Plivo, which always has a country code or a
 * leading 0. A bare 10-digit one may be foreign (65 + 8 digits), so it is refused.
 */
export function callerLocal10(raw: string | undefined): string | null {
  const digits = (raw ?? "").replace(/\D/g, "");
  const national = /^(?:91|0)([1-9]\d{9})$/.exec(digits)?.[1];
  return national ?? null;
}

/** How Plivo wants a number: digits with country code, no "+". */
export const toPlivoNumber = (local10: string) => `91${local10}`;
