import { describe, expect, it } from "vitest";
import { parseDuration } from "@understory/core";
import {
  hourIsNight,
  hourInTimeZone,
  isDreamNight,
  parseNightHours,
  resolveDreamSchedule,
} from "../src/dream-schedule.js";

const MIN = 5 * 60_000;

describe("parseNightHours", () => {
  it("parses 22-7 wrapping midnight", () => {
    expect(parseNightHours("22-7")).toEqual({ start: 22, end: 7 });
  });

  it("accepts 22:00-07:00", () => {
    expect(parseNightHours("22:00-07:00")).toEqual({ start: 22, end: 7 });
  });

  it("rejects junk", () => {
    expect(parseNightHours("evening")).toBeNull();
  });
});

describe("hourIsNight", () => {
  const window = { start: 22, end: 7 };

  it("is night at 23 and 2, day at 12", () => {
    expect(hourIsNight(23, window)).toBe(true);
    expect(hourIsNight(2, window)).toBe(true);
    expect(hourIsNight(12, window)).toBe(false);
    expect(hourIsNight(7, window)).toBe(false);
    expect(hourIsNight(22, window)).toBe(true);
  });

  it("treats equal bounds as no night window", () => {
    expect(hourIsNight(3, { start: 5, end: 5 })).toBe(false);
  });
});

describe("hourInTimeZone", () => {
  it("reads 23:30 America/Toronto as hour 23", () => {
    // 2026-08-24 03:30 UTC = 23:30 EDT
    const now = new Date("2026-08-24T03:30:00Z");
    expect(hourInTimeZone(now, "America/Toronto")).toBe(23);
  });
});

describe("resolveDreamSchedule", () => {
  const nightEnv = {
    DREAM_INTERVAL: "6h",
    DREAM_INTERVAL_NIGHT: "45m",
    DREAM_NIGHT_HOURS: "22-7",
    DREAM_TZ: "America/Toronto",
  };

  it("uses the night interval inside the window", () => {
    const now = new Date("2026-08-24T03:30:00Z"); // 23:30 EDT
    expect(isDreamNight(now, nightEnv)).toBe(true);
    const sched = resolveDreamSchedule(parseDuration, nightEnv, now, MIN);
    expect(sched).toEqual({ ms: 45 * 60_000, label: "45m", night: true });
  });

  it("uses the day interval outside the window", () => {
    const now = new Date("2026-08-24T16:00:00Z"); // 12:00 EDT
    expect(isDreamNight(now, nightEnv)).toBe(false);
    const sched = resolveDreamSchedule(parseDuration, nightEnv, now, MIN);
    expect(sched).toEqual({ ms: 6 * 3_600_000, label: "6h", night: false });
  });

  it("keeps the day interval at night when DREAM_INTERVAL_NIGHT is unset", () => {
    const now = new Date("2026-08-24T03:30:00Z");
    const sched = resolveDreamSchedule(
      parseDuration,
      { DREAM_INTERVAL: "6h", DREAM_TZ: "America/Toronto" },
      now,
      MIN
    );
    expect(sched).toEqual({ ms: 6 * 3_600_000, label: "6h", night: true });
  });

  it("returns null when dreaming is disabled", () => {
    expect(resolveDreamSchedule(parseDuration, {}, new Date(), MIN)).toBeNull();
  });
});
