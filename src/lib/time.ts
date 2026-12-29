/** Clinic time. Everything a person reads or says is Indian time; the database is UTC. */

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Shifts a time so that its UTC fields read as Indian time. */
export const toIST = (d: Date) => new Date(d.getTime() + 5.5 * 60 * 60 * 1000);

/** "YYYY-MM-DD", "HH:mm" and weekday (0 = Sunday) in India. */
export function istParts(d: Date) {
  const iso = toIST(d);
  const text = iso.toISOString();
  return { date: text.slice(0, 10), time: text.slice(11, 16), weekday: iso.getUTCDay() };
}

export function describeIST(d: Date): string {
  const { date, time, weekday } = istParts(d);
  return `${WEEKDAYS[weekday]}, ${date} ${time} (IST)`;
}

/** "YYYY-MM-DD HH:mm" in Indian time → Date. Invalid input → null. */
export function istToDate(s: string): Date | null {
  const m = s.trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?$/);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}:00+05:30`);
  return isNaN(d.getTime()) ? null : d;
}

/** Start of an Indian calendar day, `offsetDays` from the one `d` is in. */
export function istDayStart(d: Date, offsetDays = 0): Date {
  const start = new Date(`${istParts(d).date}T00:00:00+05:30`);
  return new Date(start.getTime() + offsetDays * 86400e3);
}

export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
export const toHHMM = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
