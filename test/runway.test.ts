import { describe, expect, it } from "vitest";
import { reserveRunway } from "../src/runway";

const DAY = 86_400_000;
const opts = (low: boolean, warnBelowSats = 0) => ({ warnDays: 7, low, warnBelowSats });

describe("reserve runway", () => {
  it("divides the balance by the trailing daily rate", () => {
    expect(reserveRunway(1_000, { sats: 700, windowMs: 7 * DAY }, opts(false))).toEqual({
      avgDailySpendSats: 100,
      runwayDays: 10,
      warning: null,
    });
  });

  it("warns below the configured runway, and low balance wins", () => {
    expect(reserveRunway(600, { sats: 700, windowMs: 7 * DAY }, opts(false)).warning).toBe("low_runway");
    expect(reserveRunway(600, { sats: 700, windowMs: 7 * DAY }, opts(true)).warning).toBe("low_balance");
  });

  it("warns below RESERVE_WARN_SATS before the runway, while low balance still wins", () => {
    // Plenty of days left, but too little for another couple of masternodes.
    expect(reserveRunway(2_000, { sats: 70, windowMs: 7 * DAY }, opts(false, 2_500)).warning).toBe("low_reserve");
    expect(reserveRunway(2_000, { sats: 70, windowMs: 7 * DAY }, opts(true, 2_500)).warning).toBe("low_balance");
    expect(reserveRunway(2_500, { sats: 70, windowMs: 7 * DAY }, opts(false, 2_500)).warning).toBeNull();
  });

  it("measures a young log over its own age, not a whole week", () => {
    // One day of history at 500/day must not read as 71/day.
    expect(reserveRunway(2_000, { sats: 500, windowMs: DAY }, opts(false))).toMatchObject({
      avgDailySpendSats: 500,
      runwayDays: 4,
      warning: "low_runway",
    });
  });

  it("has no forecast, and no runway warning, when nothing was spent", () => {
    expect(reserveRunway(5, { sats: 0, windowMs: DAY }, opts(false))).toEqual({
      avgDailySpendSats: 0,
      runwayDays: null,
      warning: null,
    });
  });

  it("rounds the runway down, never up", () => {
    expect(reserveRunway(699, { sats: 700, windowMs: 7 * DAY }, opts(false)).runwayDays).toBe(6.9);
  });
});
