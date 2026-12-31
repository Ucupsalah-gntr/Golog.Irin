import { describe, expect, it } from "vitest";
import { canReuseRequesterDayRoomLock, isRequestDateWithinWindow, isValidDateKey } from "./request-day-lock";

describe("one room per operator per request date", () => {
  it("allows the first room selection", () => {
    expect(canReuseRequesterDayRoomLock(null, 10)).toBe(true);
  });

  it("allows follow-up requests for the same room", () => {
    expect(canReuseRequesterDayRoomLock(10, 10)).toBe(true);
  });

  it("rejects switching to another room on the same date", () => {
    expect(canReuseRequesterDayRoomLock(10, 11)).toBe(false);
  });
});

describe("Jakarta request date validation", () => {
  it("accepts real calendar dates and rejects impossible dates", () => {
    expect(isValidDateKey("2026-12-30")).toBe(true);
    expect(isValidDateKey("2026-02-30")).toBe(false);
    expect(isValidDateKey("2026-2-03")).toBe(false);
  });

  it("accepts dates inside the allowed window only", () => {
    expect(isRequestDateWithinWindow("2026-12-30", "2026-12-30", 7)).toBe(true);
    expect(isRequestDateWithinWindow("2027-01-06", "2026-12-30", 7)).toBe(true);
    expect(isRequestDateWithinWindow("2027-01-07", "2026-12-30", 7)).toBe(false);
    expect(isRequestDateWithinWindow("2026-02-30", "2026-12-30", 7)).toBe(false);
  });
});
