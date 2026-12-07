/**
 * How long the balance lasts at the trailing spend rate. `runwayDays` is null
 * when nothing was spent, since no rate means no forecast.
 */
export function reserveRunway(
  balanceSats: number,
  outflow: { sats: number; windowMs: number },
  warnDays: number,
  low: boolean,
): {
  avgDailySpendSats: number;
  runwayDays: number | null;
  warning: "low_balance" | "low_runway" | null;
} {
  const avgDailySpendSats = Math.round((outflow.sats * 86_400_000) / outflow.windowMs);
  const runwayDays =
    avgDailySpendSats > 0 ? Math.floor((balanceSats / avgDailySpendSats) * 10) / 10 : null;
  const warning = low
    ? "low_balance"
    : runwayDays !== null && runwayDays < warnDays
      ? "low_runway"
      : null;
  return { avgDailySpendSats, runwayDays, warning };
}
