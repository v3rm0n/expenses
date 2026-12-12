import { describe, expect, it } from "vitest";
import {
  shortDate,
  dateTime,
  monthLabel,
  dateInTimeZone,
  monthInTimeZone,
  DEFAULT_TIME_ZONE,
} from "../../src/lib/dates";

describe("named month date displays", () => {
  it("preserves calendar dates without browser timezone conversion", () => {
    expect(shortDate("2026-10-05")).toBe("5 Oct 2026");
    expect(shortDate("2026-10-05T00:00:00.000Z")).toBe("5 Oct 2026");
    expect(shortDate(null)).toBe("Date not provided");
  });
  it("uses named months and 24-hour Tallinn time across midnight and seasons", () => {
    expect(dateTime("2026-01-31T22:15:00Z", DEFAULT_TIME_ZONE)).toBe(
      "1 Feb 2026 00:15",
    );
    expect(dateTime("2026-07-31T21:15:00Z", DEFAULT_TIME_ZONE)).toBe(
      "1 Aug 2026 00:15",
    );
    expect(dateTime("2026-10-05T13:05:00Z", DEFAULT_TIME_ZONE)).toBe(
      "5 Oct 2026 16:05",
    );
    expect(dateTime(null, DEFAULT_TIME_ZONE)).toBe("Not yet");
    expect(dateTime(undefined, DEFAULT_TIME_ZONE)).toBe("Not yet");
  });
  it("uses the configured zone for the date, month and clock across midnight and DST", () => {
    const zone = "America/New_York";
    const before = new Date("2026-04-01T03:59:00Z");
    const midnight = new Date("2026-04-01T04:00:00Z");
    expect(dateInTimeZone(zone, before)).toBe("2026-03-31");
    expect(monthInTimeZone(zone, before)).toBe("2026-03");
    expect(dateInTimeZone(zone, midnight)).toBe("2026-04-01");
    expect(monthInTimeZone(zone, midnight)).toBe("2026-04");
    expect(dateTime("2026-03-08T06:59:00Z", zone)).toBe("8 Mar 2026 01:59");
    expect(dateTime("2026-03-08T07:00:00Z", zone)).toBe("8 Mar 2026 03:00");
  });
  it("formats reporting months with a year, including compact chart labels", () => {
    expect(monthLabel("2026-10")).toBe("October 2026");
    expect(monthLabel("2027-01")).toBe("January 2027");
    expect(monthLabel("2026-10", true)).toBe("Oct 26");
  });
});
