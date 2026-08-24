/** Day vs night dream spacing. Night wraps midnight (default 22:00–07:00). */

export const DEFAULT_DREAM_TZ = "UTC";
export const DEFAULT_NIGHT_HOURS = "22-7";

export interface NightHours {
  start: number;
  end: number;
}

export interface DreamSchedule {
  ms: number;
  label: string;
  night: boolean;
}

/**
 * Hour 0–23 in `timeZone`. Uses h23 so midnight is 0, not 24.
 * @param now Instant
 * @param timeZone IANA zone (DREAM_TZ)
 */
export function hourInTimeZone(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(`could not read hour in ${timeZone}`);
  }
  return hour;
}

/**
 * Parse `22-7` or `22:00-07:00` into start (inclusive) and end (exclusive).
 * @param raw DREAM_NIGHT_HOURS
 */
export function parseNightHours(raw: string | undefined): NightHours | null {
  const text = (raw ?? DEFAULT_NIGHT_HOURS).trim();
  const match = text.match(/^(\d{1,2})(?::00)?\s*-\s*(\d{1,2})(?::00)?$/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start < 0 || start > 23 || end < 0 || end > 23) return null;
  return { start, end };
}

/**
 * True when `hour` is in the night window. `22-7` is 22,23,0…6.
 * Equal start and end means no night window.
 * @param hour 0–23
 * @param hours Window
 */
export function hourIsNight(hour: number, hours: NightHours): boolean {
  if (hours.start === hours.end) return false;
  if (hours.start < hours.end) return hour >= hours.start && hour < hours.end;
  return hour >= hours.start || hour < hours.end;
}

/**
 * Whether `now` falls in the configured night window.
 * @param now Instant
 * @param env DREAM_TZ, DREAM_NIGHT_HOURS
 */
export function isDreamNight(now: Date, env: NodeJS.ProcessEnv = process.env): boolean {
  const hours = parseNightHours(env.DREAM_NIGHT_HOURS);
  if (!hours) return false;
  const tz = env.DREAM_TZ?.trim() || DEFAULT_DREAM_TZ;
  return hourIsNight(hourInTimeZone(now, tz), hours);
}

/**
 * Interval until the next dream. Night uses DREAM_INTERVAL_NIGHT when set;
 * otherwise the day interval. Unset/invalid DREAM_INTERVAL → null (disabled).
 * @param parseDuration Core duration parser
 * @param env Process env
 * @param now Instant
 * @param minMs Floor (dreamer uses 5 minutes)
 */
export function resolveDreamSchedule(
  parseDuration: (raw: string | undefined) => number | null,
  env: NodeJS.ProcessEnv,
  now: Date,
  minMs: number
): DreamSchedule | null {
  const dayRaw = env.DREAM_INTERVAL;
  const day = parseDuration(dayRaw);
  if (!day) return null;
  const night = isDreamNight(now, env);
  const nightParsed = parseDuration(env.DREAM_INTERVAL_NIGHT);
  const chosen = night && nightParsed ? nightParsed : day;
  const ms = Math.max(chosen, minMs);
  const label =
    night && nightParsed
      ? env.DREAM_INTERVAL_NIGHT!.trim()
      : (dayRaw ?? "").trim();
  return { ms, label, night };
}
