/**
 * Returns true when a date is valid and does not lie in the future.
 * The optional clock makes the rule deterministic in unit tests.
 */
export function isDateNotInFuture(value: Date, now: Date = new Date()): boolean {
  const valueTime = value instanceof Date ? value.getTime() : Number.NaN;
  const nowTime = now instanceof Date ? now.getTime() : Number.NaN;

  return Number.isFinite(valueTime) && Number.isFinite(nowTime) && valueTime <= nowTime;
}
