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
 * Any number a person may type to call it, as it is kept in the database: 10
 * digits for India (a toll-free one has 11), otherwise "+" and the country code.
 */
export function toDialable(raw: string): string | null {
  const kept = raw.trim().replace(/[^\d+]/g, "").replace(/^00/, "+");
  if (/^\+(?!91)/.test(kept)) return /^\+[1-9]\d{7,14}$/.test(kept) ? kept : null;
  const digits = kept.replace(/^\+?0*/, "");
  return /^18[06]0\d{7}$/.test(digits) ? digits : toLocal10(kept);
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
export const toPlivoNumber = (phone: string) => (phone.startsWith("+") ? phone.slice(1) : `91${phone}`);
