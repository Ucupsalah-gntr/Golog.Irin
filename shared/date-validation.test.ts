import { describe, expect, it } from "vitest";
import { isDateNotInFuture } from "./date-validation";

describe("date validation", () => {
  const now = new Date("2026-12-31T10:00:00.000Z");

  it("accepts past dates", () => {
    expect(isDateNotInFuture(new Date("2026-12-30T23:59:59.000Z"), now)).toBe(true);
  });

  it("accepts dates at or before the current instant", () => {
    expect(isDateNotInFuture(new Date("2026-12-31T10:00:00.000Z"), now)).toBe(true);
    expect(isDateNotInFuture(new Date("2026-12-31T09:59:59.999Z"), now)).toBe(true);
  });

  it("rejects dates after the current instant", () => {
    expect(isDateNotInFuture(new Date("2026-12-31T10:00:00.001Z"), now)).toBe(false);
    expect(isDateNotInFuture(new Date("2027-01-01T00:00:00.000Z"), now)).toBe(false);
  });

  it("rejects invalid dates", () => {
    expect(isDateNotInFuture(new Date(Number.NaN), now)).toBe(false);
  });
});
